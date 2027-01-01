import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { resolveAgentRuntime, buildSpawnCommand, isWindowsBatchCommand } from "./runtime.mjs";
import { createLfLineSplitter, createAgentTracker } from "./parsers.mjs";
import {
  SessionStore,
  validateSessionName,
  normalizeCwdForCompare,
  derivePiSessionId,
  buildCliCommands,
} from "./session-store.mjs";
import { syncCodexSessionName, findPiSessionFile } from "./native-sessions.mjs";
import { createTerminalStreamBuilder, DiskTerminalStreamCache } from "./terminal-stream.mjs";
import { launchExternalShell } from "./shell-launcher.mjs";
import { isSupportedAgent, listAgentIds, listAgentCatalog } from "./adapters/registry.mjs";

const TERMINAL_STATUSES = new Set(["completed", "failed", "stopped", "timed_out"]);
const MAX_STORED_RUN_FILES = 30;
const MAX_FINISHED_WORKERS_IN_MEMORY = 200;
const MAX_STDERR_LINES = 40;
const PROMPT_FILE_THRESHOLD = 14000;
const STATE_PERSIST_DEBOUNCE_MS = 400;
const MANAGED_LOG_PREFIX_RE = /^((?:codex|pi)-\d{14}-[0-9a-f]{4})\.jsonl$/;
const MANAGED_ARTIFACT_RE = /^((?:codex|pi)-\d{14}-[0-9a-f]{4})\.(jsonl|stderr\.log|prompt\.md)$/;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function isDir(p) {
  try {
    return Boolean(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function clamp(val, min, max, fallback) {
  if (typeof val !== "number" || Number.isNaN(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

function previewText(text, max = 260) {
  const compact = String(text || "").replace(/\s+/g, " ").trim();
  if (compact.length <= max) return compact;
  return `${compact.slice(0, max - 1)}…`;
}

const CMD_METACHAR_RE = /[\r\n"%&|<>()^!]/;

function killProcessTree(pid) {
  if (!pid) return null;
  if (process.platform === "win32") {
    let killed = false;
    try {
      const res = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 5000,
      });
      killed = !res.error && res.status === 0;
    } catch {
      killed = false;
    }
    if (!killed) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // process already exited
      }
    }
    return null;
  }

  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return null;
    }
  }

  const killTimer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already dead
      }
    }
  }, 3000);
  killTimer.unref?.();
  return killTimer;
}

function safeUnlink(filePath) {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore cleanup failures
  }
}

export class WorkerManager {
  constructor(runsDir) {
    this.runsDir = runsDir;
    ensureDir(this.runsDir);
    this.instanceId = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    this.workers = new Map();
    this.waitListeners = new Set();
    this.sessionStore = new SessionStore(this.runsDir, { instanceId: this.instanceId });
    this._workerPersistTimers = new Map();
    this._finalizingWorkerIds = new Set();
    this._stopWatchTimer = null;
    this.diskStreams = new DiskTerminalStreamCache(16);
    this.sessionStore.reconcileStaleRunning(this._getRunningIds());
  }

  _notifyStateChange(worker) {
    for (const listener of [...this.waitListeners]) {
      listener(worker);
    }
  }

  _makeWorkerId(agent) {
    const ts = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
    const rand = crypto.randomBytes(2).toString("hex");
    return `${agent}-${ts}-${rand}`;
  }

  _getRunningIds() {
    const active = new Set();
    for (const w of this.workers.values()) {
      if (w.status === "running") active.add(w.id);
    }
    return active;
  }

  _getAllRunningIds() {
    const localIds = this._getRunningIds();
    const combined = new Set(localIds);
    for (const id of this._finalizingWorkerIds) combined.add(id);
    for (const id of this.sessionStore.getActiveRunningWorkerIds(localIds)) {
      combined.add(id);
    }
    return combined;
  }

  _ensureCrossInstanceStopWatcher() {
    if (this._stopWatchTimer) return;
    this._stopWatchTimer = setInterval(() => {
      const localRunningPersistent = [];
      for (const w of this.workers.values()) {
        if (w.status === "running" && !w.ephemeral && !w.stopRequested) {
          localRunningPersistent.push(w.id);
        }
      }
      if (localRunningPersistent.length === 0) {
        this._stopCrossInstanceStopWatcher();
        return;
      }
      const requested = this.sessionStore.getStopRequestedIds(localRunningPersistent);
      for (const wid of requested) {
        try {
          this.stopWorker(wid);
        } catch {
          // ignore
        }
      }
    }, 250);
    this._stopWatchTimer.unref?.();
  }

  _stopCrossInstanceStopWatcher() {
    if (this._stopWatchTimer) {
      clearInterval(this._stopWatchTimer);
      this._stopWatchTimer = null;
    }
  }

  _findRunningWorkerForSession(agent, sessionName, sessionId) {
    for (const w of this.workers.values()) {
      if (w.status !== "running") continue;
      if (agent && w.agent !== agent) continue;
      if (sessionName && w.sessionName && w.sessionName === sessionName) return w;
      if (sessionId && w.tracker.state.sessionId && w.tracker.state.sessionId === sessionId) return w;
    }
    return null;
  }

  _buildWorkerStoreRecord(w) {
    const now = Date.now();
    const st = w.tracker.state;
    const endOrNow = w.endedAt || now;
    const activeTools = [...st.activeTools.values()].map((t) => ({
      name: t.name,
      summary: t.summary,
      running_sec: Math.round((now - t.startedAt) / 100) / 10,
    }));
    return {
      worker_id: w.id,
      agent: w.agent,
      mode: w.mode,
      session_name: w.sessionName,
      reused_session: w.reusedSession,
      label: w.label,
      status: w.status,
      pid: w.pid,
      cwd: w.cwd,
      model: w.model || null,
      effort: w.effort || null,
      sandbox: w.sandbox || null,
      permission_mode: w.permissionMode || null,
      tools: w.tools || null,
      session_id: st.sessionId,
      elapsed_sec: Math.round((endOrNow - w.startedAt) / 100) / 10,
      idle_sec: w.status === "running" ? Math.round((now - st.lastActivityAt) / 100) / 10 : 0,
      turns: st.turns,
      event_count: st.eventCount,
      active_tools: activeTools,
      recent_tools: st.recentTools.slice(-10),
      recent_events: st.recentEvents.slice(-20),
      last_message_preview: previewText(w.tracker.getLiveMessage(), 400),
      usage: st.usage,
      error: w.spawnError || st.errorMessage || (w.timedOut ? `Timed out after ${w.timeoutSec}s` : null),
      started_at: new Date(w.startedAt).toISOString(),
      ended_at: w.endedAt ? new Date(w.endedAt).toISOString() : null,
      logs: {
        jsonl: w.jsonlLogPath,
        stderr: w.stderrLogPath,
      },
      cli_commands: buildCliCommands(w.agent, {
        sessionId: st.sessionId,
        sessionName: w.sessionName,
        sessionFile: w.sessionFile,
        cwd: w.cwd,
      }),
    };
  }

  _scheduleWorkerPersist(worker, immediate = false) {
    // Ephemeral workers must stay strictly in-memory for the current process only (never written to state.sqlite).
    if (worker.ephemeral) return;
    const existingTimer = this._workerPersistTimers.get(worker.id);
    if (immediate) {
      if (existingTimer) {
        clearTimeout(existingTimer);
        this._workerPersistTimers.delete(worker.id);
      }
      try {
        this.sessionStore.upsertWorker(this._buildWorkerStoreRecord(worker));
      } catch {
        // non-fatal
      }
      return;
    }
    if (existingTimer) return;
    const timer = setTimeout(() => {
      this._workerPersistTimers.delete(worker.id);
      try {
        this.sessionStore.upsertWorker(this._buildWorkerStoreRecord(worker));
      } catch {
        // non-fatal
      }
    }, STATE_PERSIST_DEBOUNCE_MS);
    timer.unref?.();
    this._workerPersistTimers.set(worker.id, timer);
  }

  _syncSessionRecord(worker) {
    if (!worker.sessionName || worker.ephemeral) return;
    const st = worker.tracker.state;
    const existing = this.sessionStore.get(worker.agent, worker.sessionName);

    // For a fresh new_session run, NEVER inherit stale session_id or config from an earlier session.
    const isFreshReset = Boolean(worker.resetSession);
    const sessionId = isFreshReset ? st.sessionId || null : st.sessionId || existing?.session_id || null;

    if (worker.agent === "pi" && sessionId && !worker.sessionFile) {
      worker.sessionFile =
        findPiSessionFile({ sessionId, cwd: worker.cwd }) || (isFreshReset ? null : existing?.session_file || null);
    }

    const sessionFile = isFreshReset ? worker.sessionFile || null : worker.sessionFile || existing?.session_file || null;
    const liveMsg = worker.tracker.getLiveMessage();
    const errorMsg =
      worker.spawnError || st.errorMessage || (worker.timedOut ? `Timed out after ${worker.timeoutSec}s` : null);
    const isRunning = worker.status === "running";

    const prevIds = !isFreshReset && Array.isArray(existing?.recent_worker_ids) ? existing.recent_worker_ids : [];
    const recentWorkerIds = prevIds.includes(worker.id) ? prevIds : [...prevIds.slice(-19), worker.id];

    this.sessionStore.upsert({
      session_name: worker.sessionName,
      agent: worker.agent,
      session_id: sessionId,
      session_file: sessionFile,
      cwd: worker.cwd,
      label: isFreshReset ? worker.label : worker.label ?? existing?.label ?? null,
      model: isFreshReset ? worker.model : worker.model ?? existing?.model ?? null,
      effort: isFreshReset ? worker.effort : worker.effort ?? existing?.effort ?? null,
      sandbox: isFreshReset ? worker.sandbox : worker.sandbox ?? existing?.sandbox ?? null,
      permission_mode: isFreshReset ? worker.permissionMode : worker.permissionMode ?? existing?.permission_mode ?? null,
      tools: isFreshReset ? worker.tools : worker.tools ?? existing?.tools ?? null,
      no_mcp: worker.noMcp,
      no_extensions: worker.noExtensions,
      skip_git_repo_check: worker.skipGitRepoCheck,
      status: worker.status,
      run_count: isFreshReset ? 1 : existing?.run_count || 1,
      last_worker_id: worker.id,
      recent_worker_ids: recentWorkerIds,
      last_message_preview: liveMsg ? previewText(liveMsg, 320) : isFreshReset ? "" : existing?.last_message_preview || "",
      last_error: errorMsg,
      native_synced: worker.nativeSynced || (!isFreshReset && Boolean(existing?.native_synced)),
      native_sync_detail: worker.nativeSyncDetail || (isFreshReset ? null : existing?.native_sync_detail || null),
      owner_instance_id: isRunning ? this.instanceId : null,
      owner_pid: isRunning ? process.pid : null,
      active_worker_id: isRunning ? worker.id : null,
      created_at: isFreshReset ? new Date(worker.startedAt).toISOString() : existing?.created_at,
      cli_commands: buildCliCommands(worker.agent, {
        sessionId,
        sessionName: worker.sessionName,
        sessionFile,
        cwd: worker.cwd,
      }),
    });
  }

  _triggerNativeSync(worker) {
    if (!worker.sessionName || worker.ephemeral) return;
    const sessionId = worker.tracker.state.sessionId;
    if (!sessionId) return;

    if (worker.agent === "pi") {
      worker.nativeSynced = true;
      worker.nativeSyncDetail = "pi --name / session_info";
      worker.sessionFile = findPiSessionFile({ sessionId, cwd: worker.cwd }) || worker.sessionFile;
      this._syncSessionRecord(worker);
      return;
    }

    if (worker.agent === "codex") {
      syncCodexSessionName({ sessionId, sessionName: worker.sessionName })
        .then((res) => {
          if (res.synced) {
            worker.nativeSynced = true;
            worker.nativeSyncDetail = res.detail;
          } else if (!worker.nativeSynced) {
            worker.nativeSyncDetail = res.detail;
          }
          this._syncSessionRecord(worker);
          this._scheduleWorkerPersist(worker);
        })
        .catch(() => {
          // best-effort only
        });
    }
  }

  _pruneOldLogs(reserveSlots = 1) {
    const keepCount = Math.max(0, MAX_STORED_RUN_FILES - reserveSlots);
    const activeIds = this._getAllRunningIds();
    try {
      const entries = fs.readdirSync(this.runsDir);
      const managedLogs = [];
      for (const name of entries) {
        const match = name.match(MANAGED_LOG_PREFIX_RE);
        if (!match) continue;
        const prefix = match[1];
        const full = path.join(this.runsDir, name);
        try {
          const st = fs.statSync(full);
          managedLogs.push({ prefix, mtimeMs: st.mtimeMs, isActive: activeIds.has(prefix) });
        } catch {
          // ignore
        }
      }

      managedLogs.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const keptPrefixes = new Set();
      let keptTotal = 0;

      for (const item of managedLogs) {
        if (item.isActive) {
          keptPrefixes.add(item.prefix);
          keptTotal += 1;
        }
      }

      for (const item of managedLogs) {
        if (keptPrefixes.has(item.prefix)) continue;
        if (keptTotal < keepCount) {
          keptPrefixes.add(item.prefix);
          keptTotal += 1;
        } else {
          for (const suffix of [".jsonl", ".stderr.log", ".prompt.md"]) {
            safeUnlink(path.join(this.runsDir, `${item.prefix}${suffix}`));
          }
        }
      }

      for (const name of entries) {
        const match = name.match(MANAGED_ARTIFACT_RE);
        if (!match) continue;
        const [, prefix, ext] = match;
        if (ext === "jsonl") continue;
        if (!keptPrefixes.has(prefix) && !activeIds.has(prefix)) {
          safeUnlink(path.join(this.runsDir, name));
        }
      }
    } catch {
      // ignore cleanup failures
    }
  }

  _pruneFinishedWorkersInMemory() {
    const finished = [...this.workers.values()]
      .filter((w) => TERMINAL_STATUSES.has(w.status))
      .sort((a, b) => (a.endedAt || a.startedAt) - (b.endedAt || b.startedAt));
    const excess = finished.length - MAX_FINISHED_WORKERS_IN_MEMORY;
    if (excess <= 0) return;
    for (let i = 0; i < excess; i += 1) {
      this.workers.delete(finished[i].id);
    }
  }

  _buildCodexArgs({ mode, prompt, cwd, model, effort, sandbox, reviewUncommitted, reviewBase, skipGitRepoCheck, sessionId, ephemeral }) {
    const args = ["exec"];
    if (mode === "resume") {
      args.push("resume", sessionId, "--json");
      if (skipGitRepoCheck !== false) args.push("--skip-git-repo-check");
      if (sandbox) args.push("-c", `sandbox_mode="${sandbox}"`);
      if (model) args.push("-m", model);
      if (effort) args.push("--effort", effort);
      args.push("-");
      return { args, stdinText: prompt, promptFilePath: null };
    }

    if (mode === "review") {
      args.push("review", "--json");
      if (ephemeral) args.push("--ephemeral");
      if (reviewUncommitted) args.push("--uncommitted");
      if (reviewBase) args.push("--base", reviewBase);
      if (sandbox) args.push("-c", `sandbox_mode="${sandbox}"`);
      if (model) args.push("-m", model);
      if (effort) args.push("--effort", effort);
      if (prompt && prompt.trim()) {
        args.push("-");
        return { args, stdinText: prompt, promptFilePath: null };
      }
      return { args, stdinText: null, promptFilePath: null };
    }

    args.push("--json");
    if (skipGitRepoCheck !== false) args.push("--skip-git-repo-check");
    if (ephemeral) args.push("--ephemeral");
    if (sandbox) args.push("-s", sandbox);
    if (model) args.push("-m", model);
    if (effort) args.push("--effort", effort);
    if (cwd) args.push("-C", cwd);
    args.push("-");
    return { args, stdinText: prompt, promptFilePath: null };
  }

  _buildPiArgs({
    workerId,
    mode,
    prompt,
    model,
    effort,
    tools,
    sessionId,
    sessionName,
    piCreateSessionId,
    ephemeral,
    noMcp,
    noExtensions,
    viaWindowsBatch,
  }) {
    const args = [];
    if (mode === "resume" && sessionId) {
      args.push("--session", sessionId);
    } else if (ephemeral) {
      args.push("--no-session");
    } else {
      if (piCreateSessionId) args.push("--session-id", piCreateSessionId);
      if (sessionName) args.push("--name", sessionName);
    }
    args.push("--mode", "json", "-p");
    if (model) args.push("--model", model);
    if (effort) args.push("--thinking", effort);
    if (tools) args.push("--tools", tools);
    if (noMcp) args.push("--no-mcp");
    if (noExtensions) args.push("--no-extensions");

    let promptFilePath = null;
    const mustUsePromptFile =
      prompt.length > PROMPT_FILE_THRESHOLD || (viaWindowsBatch && CMD_METACHAR_RE.test(prompt));
    if (mustUsePromptFile) {
      promptFilePath = path.join(this.runsDir, `${workerId}.prompt.md`);
      fs.writeFileSync(promptFilePath, prompt, "utf8");
      args.push("--", `@${promptFilePath}`, `Follow all instructions in the attached prompt file: ${promptFilePath}`);
    } else {
      args.push("--", prompt);
    }
    return { args, stdinText: null, promptFilePath };
  }

  _buildAgyArgs({
    workerId,
    mode,
    prompt,
    model,
    effort,
    sandbox,
    permissionMode,
    sessionId,
    timeoutSec,
    viaWindowsBatch,
  }) {
    const args = ["--output-format", "stream-json"];
    if (mode === "resume" && sessionId) {
      args.push("--conversation", sessionId);
    }
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    if (permissionMode) args.push("--mode", permissionMode);
    if (sandbox === "read-only") args.push("--sandbox");
    const effectiveTimeout = clamp(timeoutSec, 10, 3600, 900);
    args.push("--print-timeout", `${effectiveTimeout}s`);

    let promptFilePath = null;
    const mustUsePromptFile =
      prompt.length > PROMPT_FILE_THRESHOLD || (viaWindowsBatch && CMD_METACHAR_RE.test(prompt));
    if (mustUsePromptFile) {
      promptFilePath = path.join(this.runsDir, `${workerId}.prompt.md`);
      fs.writeFileSync(promptFilePath, prompt, "utf8");
      args.push("-p", `Read and follow all instructions in ${promptFilePath}`);
    } else {
      args.push("-p", prompt);
    }
    return { args, stdinText: null, promptFilePath };
  }

  _createSafeWriteStream(filePath, onError) {
    if (!filePath) {
      return {
        write() {},
        end(cb) {
          cb?.();
        },
      };
    }
    const stream = fs.createWriteStream(filePath, { flags: "a" });
    let closedOrErrored = false;
    stream.on("error", (err) => {
      closedOrErrored = true;
      onError?.(err);
    });
    return {
      write(data) {
        if (closedOrErrored || stream.destroyed || stream.writableEnded) return;
        try {
          stream.write(data);
        } catch (err) {
          closedOrErrored = true;
          onError?.(err);
        }
      },
      end(cb) {
        if (stream.destroyed || stream.writableEnded) {
          cb?.();
          return;
        }
        try {
          if (cb) stream.once("close", cb);
          stream.end();
        } catch {
          cb?.();
        }
      },
    };
  }

  async _launch({
    agent,
    mode,
    prompt,
    cwd,
    sessionName,
    reusedSession,
    resetSession,
    piCreateSessionId,
    label,
    model,
    effort,
    sandbox,
    permissionMode,
    tools,
    reviewUncommitted,
    reviewBase,
    skipGitRepoCheck,
    sessionId,
    ephemeral,
    noMcp,
    noExtensions,
    timeoutSec,
    waitSec,
    parentWorkerId,
  }) {
    if (!isSupportedAgent(agent)) {
      throw new Error(`Invalid agent "${agent}". Must be one of: ${listAgentIds().join(", ")}.`);
    }
    if (!cwd || typeof cwd !== "string" || !path.isAbsolute(cwd) || !isDir(cwd)) {
      throw new Error(`Invalid cwd "${cwd || ""}". Provide an existing absolute directory path.`);
    }
    const isReviewNoPrompt = agent === "codex" && mode === "review";
    if (!isReviewNoPrompt && (!prompt || typeof prompt !== "string" || !prompt.trim())) {
      throw new Error("prompt must be a non-empty string.");
    }
    if (mode === "resume" && !sessionId) {
      throw new Error("Cannot resume: session_id is missing (worker may not have emitted a session/thread ID yet).");
    }

    const localBusy = this._findRunningWorkerForSession(agent, sessionName, sessionId);
    if (localBusy) {
      throw new Error(
        `Session "${sessionName || sessionId}" (${agent}) already has a running worker (${localBusy.id}). Wait for it or stop it before starting another turn.`
      );
    }

    const runtime = resolveAgentRuntime(agent);
    if (!runtime.available) {
      throw new Error(runtime.error || `Runtime for ${agent} is not available.`);
    }

    ensureDir(this.runsDir);
    if (!ephemeral) {
      this._pruneOldLogs(1);
    }

    const workerId = this._makeWorkerId(agent);
    // Ephemeral workers never write persistent .jsonl/.stderr.log files to disk.
    const jsonlLogPath = ephemeral ? null : path.join(this.runsDir, `${workerId}.jsonl`);
    const stderrLogPath = ephemeral ? null : path.join(this.runsDir, `${workerId}.stderr.log`);

    const viaWindowsBatch = isWindowsBatchCommand(runtime.command);
    const cmdSpec =
      agent === "codex"
        ? this._buildCodexArgs({
            mode,
            prompt,
            cwd,
            model,
            effort,
            sandbox,
            reviewUncommitted,
            reviewBase,
            skipGitRepoCheck,
            sessionId,
            ephemeral,
          })
        : agent === "agy"
          ? this._buildAgyArgs({
              workerId,
              mode,
              prompt,
              model,
              effort,
              sandbox,
              permissionMode,
              sessionId,
              timeoutSec,
              viaWindowsBatch,
            })
          : this._buildPiArgs({
              workerId,
              mode,
              prompt,
              model,
              effort,
              tools,
              sessionId,
              sessionName,
              piCreateSessionId,
              ephemeral,
              noMcp,
              noExtensions,
              viaWindowsBatch,
            });

    const allArgs = [...runtime.baseArgs, ...cmdSpec.args];
    if (viaWindowsBatch) {
      for (const candidate of [runtime.command, ...allArgs]) {
        if (CMD_METACHAR_RE.test(String(candidate))) {
          if (cmdSpec.promptFilePath) safeUnlink(cmdSpec.promptFilePath);
          throw new Error(
            `Refusing to pass Windows cmd.exe metacharacters through .cmd/.bat runtime (${runtime.command}). Use a native .exe/node launcher or safe parameter values.`
          );
        }
      }
    }

    // Atomically acquire cross-process session lock in SQLite before spawning child.
    let acquiredSession = false;
    let acquiredBindingId = null;
    if (!ephemeral && (sessionName || sessionId)) {
      try {
        const acquiredRec = this.sessionStore.acquireSessionRun({
          agent,
          sessionName,
          sessionId,
          workerId,
          cwd,
          label: label || null,
          model: model || null,
          effort: effort || null,
          sandbox: sandbox || null,
          permissionMode: permissionMode || null,
          tools: tools || null,
          noMcp: Boolean(noMcp),
          noExtensions: Boolean(noExtensions),
          skipGitRepoCheck: skipGitRepoCheck !== false,
          resetSession: Boolean(resetSession),
          activeLocalWorkerIds: this._getRunningIds(),
        });
        acquiredSession = Boolean(sessionName);
        acquiredBindingId = acquiredRec?.binding_id || null;
      } catch (err) {
        if (cmdSpec.promptFilePath) safeUnlink(cmdSpec.promptFilePath);
        throw err;
      }
    }

    const spawnSpec = buildSpawnCommand(runtime.command, allArgs);
    const childEnv = { ...process.env };
    if (agent === "agy") {
      // Prevent nested agy workers from inheriting caller conversation context variables.
      delete childEnv.ANTIGRAVITY_CONVERSATION_ID;
      delete childEnv.ANTIGRAVITY_PROJECT_ID;
    }

    let child;
    try {
      child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: Boolean(spawnSpec.windowsVerbatimArguments),
        detached: process.platform !== "win32",
      });
    } catch (err) {
      if (cmdSpec.promptFilePath) safeUnlink(cmdSpec.promptFilePath);
      if (acquiredSession && sessionName) {
        this.sessionStore.upsert({
          agent,
          session_name: sessionName,
          status: "failed",
          last_error: `Failed to spawn ${agent}: ${err.message}`,
          active_worker_id: null,
          owner_instance_id: null,
          owner_pid: null,
        });
      }
      throw new Error(`Failed to spawn ${agent} (${runtime.command}): ${err.message}`);
    }

    const tracker = createAgentTracker(agent);
    if (sessionId) tracker.state.sessionId = sessionId;
    const terminalStream = createTerminalStreamBuilder(agent);

    const effectiveTimeoutSec = clamp(timeoutSec, 10, 3600, 900);
    const worker = {
      id: workerId,
      agent,
      mode,
      sessionName: sessionName || null,
      sessionBindingId: acquiredBindingId,
      reusedSession: Boolean(reusedSession),
      resetSession: Boolean(resetSession),
      sessionFile: null,
      nativeSynced: false,
      nativeSyncDetail: null,
      label: label || null,
      cwd,
      model: model || null,
      effort: effort || null,
      sandbox: sandbox || null,
      permissionMode: permissionMode || null,
      tools: tools || null,
      noMcp: Boolean(noMcp),
      noExtensions: Boolean(noExtensions),
      skipGitRepoCheck: skipGitRepoCheck !== false,
      ephemeral: Boolean(ephemeral),
      parentWorkerId: parentWorkerId || null,
      command: runtime.command,
      pid: child.pid || null,
      status: "running",
      exitCode: null,
      signal: null,
      startedAt: Date.now(),
      endedAt: null,
      timeoutSec: effectiveTimeoutSec,
      jsonlLogPath,
      stderrLogPath,
      stderrLines: [],
      logWarnings: [],
      tracker,
      terminalStream,
      child,
      timer: null,
      killTimer: null,
      finalizeFn: null,
      stopRequested: false,
      timedOut: false,
      spawnError: null,
    };

    const recordLogWarning = (kind, err) => {
      const msg = `[${kind} log error] ${err?.message || String(err)}`;
      if (worker.logWarnings.length < 5) worker.logWarnings.push(msg);
      process.stderr.write(`[cli-agent-mcp] ${workerId} ${msg}\n`);
    };

    const jsonlStream = this._createSafeWriteStream(jsonlLogPath, (err) => recordLogWarning("jsonl", err));
    const stderrStream = this._createSafeWriteStream(stderrLogPath, (err) => recordLogWarning("stderr", err));

    this.workers.set(workerId, worker);
    this._scheduleWorkerPersist(worker, true);
    if (!worker.ephemeral) {
      this._ensureCrossInstanceStopWatcher();
    }

    let sessionIdBound = Boolean(sessionId);
    const stdoutSplitter = createLfLineSplitter((line) => {
      jsonlStream.write(`${line}\n`);
      const prevSessionId = tracker.state.sessionId;
      const prevActiveSize = tracker.state.activeTools.size;
      tracker.feedLine(line);
      terminalStream.feedJsonLine(line);
      if (tracker.state.sessionId && (!sessionIdBound || tracker.state.sessionId !== prevSessionId)) {
        sessionIdBound = true;
        this._syncSessionRecord(worker);
        this._triggerNativeSync(worker);
      }
      const toolTransition = tracker.state.activeTools.size !== prevActiveSize;
      this._scheduleWorkerPersist(worker, toolTransition);
    });

    const stderrSplitter = createLfLineSplitter((line) => {
      stderrStream.write(`${line}\n`);
      terminalStream.feedStderrLine(line);
      worker.stderrLines.push(line);
      if (worker.stderrLines.length > MAX_STDERR_LINES) {
        worker.stderrLines.shift();
      }
    });

    const finalize = (terminalStatus, reason) => {
      if (TERMINAL_STATUSES.has(worker.status)) return;
      worker.status = terminalStatus;
      worker.endedAt = Date.now();
      if (worker.timer) {
        clearTimeout(worker.timer);
        worker.timer = null;
      }
      if (worker.killTimer) {
        clearTimeout(worker.killTimer);
        worker.killTimer = null;
      }
      tracker.finalizeActiveTools(reason || terminalStatus);
      terminalStream.finalize(terminalStatus, reason);
      if (worker.ephemeral && cmdSpec.promptFilePath) {
        safeUnlink(cmdSpec.promptFilePath);
      }
      if (!worker.ephemeral) {
        this._finalizingWorkerIds.add(worker.id);
      }
      let pendingCloses = 2;
      const onStreamClosed = () => {
        pendingCloses -= 1;
        if (pendingCloses <= 0) {
          this._finalizingWorkerIds.delete(worker.id);
        }
      };
      jsonlStream.end(onStreamClosed);
      stderrStream.end(onStreamClosed);
      this._syncSessionRecord(worker);
      this._triggerNativeSync(worker);
      this._scheduleWorkerPersist(worker, true);
      if (!worker.ephemeral) {
        this._pruneOldLogs(0);
      }
      this._pruneFinishedWorkersInMemory();
      if (this._getRunningIds().size === 0) {
        this._stopCrossInstanceStopWatcher();
      }
      this._notifyStateChange(worker);
    };
    worker.finalizeFn = finalize;

    child.stdout.on("data", (chunk) => stdoutSplitter.push(chunk));
    child.stderr.on("data", (chunk) => stderrSplitter.push(chunk));

    child.stdin.on("error", () => {
      // Ignore EPIPE when a fast-exiting child closes stdin before write completes.
    });

    child.on("error", (err) => {
      worker.spawnError = err.message;
      finalize("failed", "spawn_error");
    });

    child.on("close", (code, signal) => {
      stdoutSplitter.end();
      stderrSplitter.end();
      worker.exitCode = code;
      worker.signal = signal;

      let terminalStatus = "completed";
      let reason = "completed";
      if (worker.stopRequested) {
        terminalStatus = "stopped";
        reason = "stopped";
      } else if (worker.timedOut) {
        terminalStatus = "timed_out";
        reason = "timed_out";
      } else if (worker.spawnError) {
        terminalStatus = "failed";
        reason = "spawn_error";
      } else if (code !== 0) {
        terminalStatus = "failed";
        reason = `exit_${code}`;
      } else if (tracker.state.aborted || tracker.state.errorMessage || tracker.state.stopReason === "error") {
        terminalStatus = "failed";
        reason = "agent_error";
      } else if (tracker.state.eventCount === 0 || !tracker.state.settled) {
        tracker.state.errorMessage =
          tracker.state.eventCount === 0
            ? "Worker exited with code 0 without emitting any events or output."
            : "Worker exited with code 0 before completing its response (incomplete stream).";
        terminalStatus = "failed";
        reason = tracker.state.eventCount === 0 ? "empty_output" : "incomplete_stream";
      }

      finalize(terminalStatus, reason);
    });

    worker.timer = setTimeout(() => {
      if (worker.status === "running") {
        worker.timedOut = true;
        worker.killTimer = killProcessTree(worker.pid);
      }
    }, effectiveTimeoutSec * 1000);
    worker.timer.unref?.();

    if (cmdSpec.stdinText) {
      child.stdin.write(cmdSpec.stdinText);
    }
    child.stdin.end();

    const clampedWait = clamp(waitSec, 0, 120, 0);
    if (clampedWait > 0) {
      await this.waitWorkers({ worker_ids: [workerId], mode: "all", wait_sec: clampedWait });
    }

    return this.getWorker({ worker_id: workerId, include_events: 15, max_message_chars: 4000 });
  }

  async startWorker(params) {
    const ephemeral = Boolean(params.ephemeral);
    const isCodexReview = params.agent === "codex" && Boolean(params.review);
    const forceNewSession = Boolean(params.new_session);

    let sessionName = null;
    if (params.session_name !== undefined && params.session_name !== null && String(params.session_name).trim() !== "") {
      sessionName = validateSessionName(params.session_name);
    } else if (!ephemeral) {
      throw new Error(
        'Missing required parameter "session_name". Assign an independent requirement-based session_name (e.g. "deckterm-ssh-core") so follow-up runs continue the same session and remain identifiable in Codex/Pi CLI (or set ephemeral=true for throwaway runs).'
      );
    }

    this.sessionStore.reconcileStaleRunning(this._getRunningIds());

    let mode = isCodexReview ? "review" : "exec";
    let sessionId = null;
    let reusedSession = false;
    let resetSession = forceNewSession;
    let piCreateSessionId = null;
    let parentWorkerId = null;

    let label = params.label ?? null;
    let model = params.model ?? null;
    let effort = (params.effort || params.thinking) ?? null;
    let sandbox = params.sandbox ?? null;
    let permissionMode = params.permission_mode ?? null;
    let tools = params.tools ?? null;
    let noMcp = Boolean(params.no_mcp);
    let noExtensions = Boolean(params.no_extensions);
    let skipGitRepoCheck = params.skip_git_repo_check !== undefined ? params.skip_git_repo_check : true;

    if (!ephemeral && sessionName && !isCodexReview) {
      const existing = this.sessionStore.get(params.agent, sessionName);
      if (existing && existing.session_id && !forceNewSession) {
        if (existing.cwd && normalizeCwdForCompare(existing.cwd) !== normalizeCwdForCompare(params.cwd)) {
          throw new Error(
            `Named session "${sessionName}" (${params.agent}) is bound to cwd "${existing.cwd}", cannot reuse in "${params.cwd}". Use the original cwd, choose a new session_name, or pass new_session=true to start a fresh session.`
          );
        }
        mode = "resume";
        sessionId = existing.session_id;
        reusedSession = true;
        resetSession = false;
        parentWorkerId = existing.last_worker_id || null;
        label = params.label !== undefined ? params.label : existing.label;
        model = params.model !== undefined ? params.model : existing.model;
        effort = (params.effort || params.thinking) !== undefined ? (params.effort || params.thinking) : existing.effort;
        sandbox = params.sandbox !== undefined ? params.sandbox : existing.sandbox;
        permissionMode = params.permission_mode !== undefined ? params.permission_mode : existing.permission_mode;
        tools = params.tools !== undefined ? params.tools : existing.tools;
        noMcp = params.no_mcp !== undefined ? Boolean(params.no_mcp) : existing.no_mcp;
        noExtensions = params.no_extensions !== undefined ? Boolean(params.no_extensions) : existing.no_extensions;
        skipGitRepoCheck =
          params.skip_git_repo_check !== undefined ? params.skip_git_repo_check : existing.skip_git_repo_check;
      } else {
        // Creating a fresh session (either first time, previous creation failed with no session_id, or new_session=true).
        // Always append a unique random suffix for Pi so deleting and recreating the same session_name
        // never collides with an earlier session_id.
        resetSession = true;
        if (params.agent === "pi") {
          const suffix = crypto.randomBytes(3).toString("hex");
          piCreateSessionId = derivePiSessionId(sessionName, suffix);
        }
      }
    }

    return this._launch({
      agent: params.agent,
      mode,
      prompt: params.prompt || "",
      cwd: params.cwd,
      sessionName,
      reusedSession,
      resetSession,
      piCreateSessionId,
      label,
      model,
      effort,
      sandbox,
      permissionMode,
      tools,
      reviewUncommitted: Boolean(params.review_uncommitted),
      reviewBase: params.review_base,
      skipGitRepoCheck,
      sessionId,
      ephemeral,
      noMcp: Boolean(noMcp),
      noExtensions: Boolean(noExtensions),
      timeoutSec: params.timeout_sec,
      waitSec: params.wait_sec,
      parentWorkerId,
    });
  }

  async resumeWorker(params) {
    this.sessionStore.reconcileStaleRunning(this._getRunningIds());

    const explicitSessionName = params.session_name ? validateSessionName(params.session_name) : null;
    const explicitSessionId = params.session_id || null;
    const explicitCwd = params.cwd || null;
    let agent = params.agent;
    let sessionId = explicitSessionId;
    let sessionName = explicitSessionName;
    let cwd = explicitCwd;
    let label = params.label;
    let model = params.model;
    let effort = params.effort || params.thinking;
    let sandbox = params.sandbox;
    let permissionMode = params.permission_mode;
    let tools = params.tools;
    let noMcp = params.no_mcp;
    let noExtensions = params.no_extensions;
    let skipGitRepoCheck = params.skip_git_repo_check;
    let parentWorkerId = null;
    let detachedFromSessionName = null;

    if (params.worker_id) {
      const prev = this.workers.get(params.worker_id);
      if (!prev) {
        throw new Error(
          `Worker "${params.worker_id}" not found in memory. Use session_name to resume persisted sessions across restarts.`
        );
      }
      if (prev.status === "running") {
        throw new Error(`Worker "${params.worker_id}" is still running. Wait for it or stop it before resuming.`);
      }
      if (prev.ephemeral) {
        throw new Error(`Worker "${params.worker_id}" was started with ephemeral=true and cannot be resumed.`);
      }
      if (agent && agent !== prev.agent) {
        throw new Error(
          `Conflicting parameters: worker "${params.worker_id}" belongs to agent "${prev.agent}", not "${agent}".`
        );
      }
      agent = prev.agent;

      const prevSessionId = prev.tracker.state.sessionId || null;
      if (explicitSessionId && prevSessionId && explicitSessionId !== prevSessionId) {
        throw new Error(
          `Conflicting parameters: worker "${params.worker_id}" belongs to session_id "${prevSessionId}", not "${explicitSessionId}".`
        );
      }
      sessionId = explicitSessionId || prevSessionId;

      if (explicitCwd && normalizeCwdForCompare(explicitCwd) !== normalizeCwdForCompare(prev.cwd)) {
        throw new Error(
          `Worker "${params.worker_id}" is bound to cwd "${prev.cwd}", cannot resume in mismatched cwd "${explicitCwd}".`
        );
      }
      cwd = prev.cwd;

      const matchesBinding = (currentBinding) => {
        if (!currentBinding || !sessionId) return false;
        if (currentBinding.session_id !== sessionId) return false;
        if (prev.sessionBindingId && currentBinding.binding_id && currentBinding.binding_id !== prev.sessionBindingId) {
          return false;
        }
        return true;
      };

      if (explicitSessionName) {
        // Explicit worker_id + session_name MUST agree on the currently bound session (never silently rebind or resurrect).
        if (prev.sessionName && prev.sessionName !== explicitSessionName) {
          throw new Error(
            `Conflicting parameters: worker "${params.worker_id}" belonged to session_name "${prev.sessionName}", not "${explicitSessionName}".`
          );
        }
        const currentBinding = this.sessionStore.get(agent, explicitSessionName);
        if (!currentBinding) {
          throw new Error(
            `Named session "${explicitSessionName}" (${agent}) is not currently bound (it may have been deleted). Omit session_name to resume worker "${params.worker_id}" detached, or start a new session with start_worker.`
          );
        }
        if (!matchesBinding(currentBinding)) {
          throw new Error(
            `Conflicting parameters: worker "${params.worker_id}" (session_id=${sessionId || "none"}) does not match current binding of "${explicitSessionName}" (session_id=${currentBinding.session_id || "none"}). Omit session_name to resume the historical worker detached, or omit worker_id to continue "${explicitSessionName}".`
          );
        }
        sessionName = explicitSessionName;
      } else if (prev.sessionName) {
        // Keep binding ONLY when the named session still exists and matches both session_id and binding_id.
        // If deleted & recreated, rebound (new_session succeeded or failed with null session_id), or deleted,
        // resume this historical worker detached so it never overwrites, restores, or resurrects the named session.
        const currentBinding = this.sessionStore.get(agent, prev.sessionName);
        if (matchesBinding(currentBinding)) {
          sessionName = prev.sessionName;
        } else {
          sessionName = null;
          detachedFromSessionName = prev.sessionName;
        }
      }

      label = label ?? prev.label;
      model = model ?? prev.model;
      effort = effort ?? prev.effort;
      sandbox = sandbox ?? prev.sandbox;
      permissionMode = permissionMode ?? prev.permissionMode;
      tools = tools ?? prev.tools;
      noMcp = noMcp ?? prev.noMcp;
      noExtensions = noExtensions ?? prev.noExtensions;
      skipGitRepoCheck = skipGitRepoCheck ?? prev.skipGitRepoCheck;
      parentWorkerId = prev.id;
    } else if (sessionName) {
      let record = agent ? this.sessionStore.get(agent, sessionName) : null;
      if (!record && !agent) {
        const matches = this.sessionStore.findByName(sessionName);
        if (matches.length === 1) {
          record = matches[0];
        } else if (matches.length > 1) {
          throw new Error(
            `Multiple agents have a session named "${sessionName}" (${matches.map((m) => m.agent).join(", ")}). Specify "agent".`
          );
        }
      }
      if (!record) {
        throw new Error(`Named session "${sessionName}"${agent ? ` (${agent})` : ""} not found. Start it first with start_worker.`);
      }
      if (!record.session_id) {
        const extra = record.last_error ? ` (last error: ${record.last_error})` : "";
        throw new Error(
          `Named session "${sessionName}" (${record.agent}) has no recorded session_id yet${extra}. Start it again with start_worker.`
        );
      }
      if (explicitSessionId && explicitSessionId !== record.session_id) {
        throw new Error(
          `Conflicting parameters: named session "${sessionName}" (${record.agent}) is bound to session_id "${record.session_id}", not "${explicitSessionId}".`
        );
      }
      if (explicitCwd && normalizeCwdForCompare(explicitCwd) !== normalizeCwdForCompare(record.cwd)) {
        throw new Error(
          `Named session "${sessionName}" (${record.agent}) is bound to cwd "${record.cwd}", cannot resume in mismatched cwd "${explicitCwd}".`
        );
      }
      agent = agent || record.agent;
      sessionId = record.session_id;
      cwd = record.cwd;
      label = label ?? record.label;
      model = model ?? record.model;
      effort = effort ?? record.effort;
      sandbox = sandbox ?? record.sandbox;
      permissionMode = permissionMode ?? record.permission_mode;
      tools = tools ?? record.tools;
      noMcp = noMcp ?? record.no_mcp;
      noExtensions = noExtensions ?? record.no_extensions;
      skipGitRepoCheck = skipGitRepoCheck ?? record.skip_git_repo_check;
      parentWorkerId = record.last_worker_id || null;
    }

    const result = await this._launch({
      agent,
      mode: "resume",
      prompt: params.prompt,
      cwd,
      sessionName,
      reusedSession: true,
      resetSession: false,
      label,
      model,
      effort,
      sandbox,
      permissionMode,
      tools,
      skipGitRepoCheck,
      sessionId,
      ephemeral: false,
      noMcp: Boolean(noMcp),
      noExtensions: Boolean(noExtensions),
      timeoutSec: params.timeout_sec,
      waitSec: params.wait_sec,
      parentWorkerId,
    });
    if (detachedFromSessionName) {
      return {
        ...result,
        detached_from_session_name: detachedFromSessionName,
      };
    }
    return result;
  }

  getWorker({ worker_id, include_events = 15, max_message_chars = 4000 }) {
    const w = this.workers.get(worker_id);
    if (w) {
      const now = Date.now();
      const endOrNow = w.endedAt || now;
      const st = w.tracker.state;
      const liveMsg = w.tracker.getLiveMessage();
      const maxChars = clamp(max_message_chars, 200, 30000, 4000);
      const evLimit = clamp(include_events, 0, 100, 15);

      const truncatedMessage =
        liveMsg.length > maxChars
          ? `${liveMsg.slice(0, maxChars)}\n... [truncated ${liveMsg.length - maxChars} chars; see ${w.jsonlLogPath}]`
          : liveMsg;

      const activeTools = [...st.activeTools.values()].map((t) => ({
        name: t.name,
        summary: t.summary,
        running_sec: Math.round((now - t.startedAt) / 100) / 10,
      }));

      return {
        worker_id: w.id,
        agent: w.agent,
        mode: w.mode,
        session_name: w.sessionName,
        reused_session: w.reusedSession,
        label: w.label,
        status: w.status,
        pid: w.pid,
        cwd: w.cwd,
        model: w.model || null,
        effort: w.effort || null,
        sandbox: w.sandbox || null,
        permission_mode: w.permissionMode || null,
        tools: w.tools || null,
        session_id: st.sessionId,
        session_file: w.sessionFile,
        native_synced: w.nativeSynced,
        native_sync_detail: w.nativeSyncDetail,
        ephemeral: w.ephemeral,
        parent_worker_id: w.parentWorkerId,
        exit_code: w.exitCode,
        elapsed_sec: Math.round((endOrNow - w.startedAt) / 100) / 10,
        idle_sec: w.status === "running" ? Math.round((now - st.lastActivityAt) / 100) / 10 : 0,
        turns: st.turns,
        event_count: st.eventCount,
        active_tools: activeTools,
        recent_tools: st.recentTools.slice(-15),
        last_message: truncatedMessage,
        usage: st.usage,
        error: w.spawnError || st.errorMessage || (w.timedOut ? `Timed out after ${w.timeoutSec}s` : null),
        stderr_tail: w.stderrLines.slice(-12),
        recent_events: evLimit > 0 ? st.recentEvents.slice(-evLimit) : [],
        cli_commands: buildCliCommands(w.agent, {
          sessionId: st.sessionId,
          sessionName: w.sessionName,
          sessionFile: w.sessionFile,
          cwd: w.cwd,
        }),
        logs: {
          jsonl: w.jsonlLogPath,
          stderr: w.stderrLogPath,
          ...(w.ephemeral ? { ephemeral: true } : {}),
          ...(w.logWarnings.length > 0 ? { warnings: w.logWarnings } : {}),
        },
      };
    }

    // Fallback to SQLite record for cross-instance or post-restart inspection.
    this.sessionStore.reconcileStaleRunning(this._getRunningIds());
    const stored = this.sessionStore.getWorker(worker_id);
    if (!stored) throw new Error(`Worker "${worker_id}" not found.`);
    const evLimit = clamp(include_events, 0, 100, 15);
    return {
      ...stored,
      last_message: stored.last_message_preview || "",
      stderr_tail: [],
      recent_events: evLimit > 0 ? (stored.recent_events || []).slice(-evLimit) : [],
    };
  }

  _collectUnifiedWorkers({ status, agent, session_name, limit = 40 } = {}) {
    this.sessionStore.reconcileStaleRunning(this._getRunningIds());
    const now = Date.now();
    const byId = new Map();

    // Persisted records from all instances (reconciled).
    for (const row of this.sessionStore.listWorkers({ limit: 200 })) {
      const firstActive = Array.isArray(row.active_tools) ? row.active_tools[0] : null;
      byId.set(row.worker_id, {
        worker_id: row.worker_id,
        agent: row.agent,
        mode: row.mode,
        session_name: row.session_name,
        reused_session: row.reused_session,
        label: row.label,
        status: row.status,
        session_id: row.session_id,
        cwd: row.cwd,
        elapsed_sec: row.elapsed_sec,
        turns: row.turns,
        active_tool: firstActive ? `${firstActive.name}: ${firstActive.summary}` : null,
        error: row.error,
        started_at: row.started_at,
        cli_commands: row.cli_commands,
      });
    }

    // Overlay freshest in-memory live data for workers owned by this instance.
    for (const w of this.workers.values()) {
      const st = w.tracker.state;
      const endOrNow = w.endedAt || now;
      const active = [...st.activeTools.values()][0];
      byId.set(w.id, {
        worker_id: w.id,
        agent: w.agent,
        mode: w.mode,
        session_name: w.sessionName,
        reused_session: w.reusedSession,
        label: w.label,
        status: w.status,
        session_id: st.sessionId,
        cwd: w.cwd,
        elapsed_sec: Math.round((endOrNow - w.startedAt) / 100) / 10,
        turns: st.turns,
        active_tool: active ? `${active.name}: ${active.summary}` : null,
        error: w.spawnError || st.errorMessage || (w.timedOut ? "timed_out" : null),
        started_at: new Date(w.startedAt).toISOString(),
        cli_commands: buildCliCommands(w.agent, {
          sessionId: st.sessionId,
          sessionName: w.sessionName,
          sessionFile: w.sessionFile,
          cwd: w.cwd,
        }),
      });
    }

    let list = [...byId.values()].sort((a, b) => String(b.started_at || "").localeCompare(String(a.started_at || "")));
    if (status) list = list.filter((w) => w.status === status);
    if (agent) list = list.filter((w) => w.agent === agent);
    if (session_name) list = list.filter((w) => w.session_name === session_name);

    return {
      total: list.length,
      running: list.filter((w) => w.status === "running").length,
      workers: list.slice(0, clamp(limit, 1, 100, 20)),
    };
  }

  listWorkers({ status, agent, session_name, limit = 20 } = {}) {
    return this._collectUnifiedWorkers({ status, agent, session_name, limit });
  }

  listSessions({ agent, status, cwd, limit = 50 } = {}) {
    this.sessionStore.reconcileStaleRunning(this._getRunningIds());
    const now = Date.now();
    const raw = this.sessionStore.list({ agent, status, cwd, limit });
    const sessions = raw.map((s) => {
      const liveLocal = this._findRunningWorkerForSession(s.agent, s.session_name, s.session_id);
      const lastInMem = s.last_worker_id ? this.workers.get(s.last_worker_id) : null;
      const target = liveLocal || lastInMem;
      const activeTool = target ? [...target.tracker.state.activeTools.values()][0] : null;
      const storedWorker = !target && s.active_worker_id ? this.sessionStore.getWorker(s.active_worker_id) : null;
      const storedActiveTool = storedWorker?.active_tools?.[0] || null;
      const effectiveStatus = liveLocal ? "running" : s.status || "completed";

      return {
        session_name: s.session_name,
        agent: s.agent,
        session_id: s.session_id,
        session_file: s.session_file || null,
        cwd: s.cwd,
        label: s.label || null,
        model: s.model || null,
        effort: s.effort || null,
        sandbox: s.sandbox || null,
        permission_mode: s.permission_mode || null,
        tools: s.tools || null,
        status: effectiveStatus,
        run_count: s.run_count || 1,
        active_worker_id: liveLocal ? liveLocal.id : effectiveStatus === "running" ? s.active_worker_id : null,
        last_worker_id: s.last_worker_id || null,
        elapsed_sec: liveLocal
          ? Math.round((now - liveLocal.startedAt) / 100) / 10
          : storedWorker?.status === "running"
            ? storedWorker.elapsed_sec
            : null,
        turns: target ? target.tracker.state.turns : storedWorker?.turns ?? null,
        active_tool: activeTool
          ? `${activeTool.name}: ${activeTool.summary}`
          : storedActiveTool
            ? `${storedActiveTool.name}: ${storedActiveTool.summary}`
            : null,
        last_message_preview: target
          ? previewText(target.tracker.getLiveMessage(), 320) || s.last_message_preview || ""
          : s.last_message_preview || "",
        last_error: s.last_error || null,
        native_synced: Boolean(s.native_synced),
        native_sync_detail: s.native_sync_detail || null,
        created_at: s.created_at,
        updated_at: s.updated_at,
        cli_commands: buildCliCommands(s.agent, {
          sessionId: s.session_id,
          sessionName: s.session_name,
          sessionFile: s.session_file,
          cwd: s.cwd,
        }),
      };
    });

    return {
      total: sessions.length,
      running: sessions.filter((s) => s.status === "running").length,
      sessions_file: this.sessionStore.dbFile,
      sessions,
    };
  }

  deleteSession({ agent, session_name }) {
    this.sessionStore.reconcileStaleRunning(this._getRunningIds());
    const cleanName = validateSessionName(session_name);
    let targetAgent = agent;
    if (!targetAgent) {
      const matches = this.sessionStore.findByName(cleanName);
      if (matches.length === 0) {
        throw new Error(`Named session "${cleanName}" not found.`);
      }
      if (matches.length > 1) {
        throw new Error(
          `Multiple agents have a session named "${cleanName}" (${matches.map((m) => m.agent).join(", ")}). Specify "agent".`
        );
      }
      targetAgent = matches[0].agent;
    }

    const existing = this.sessionStore.get(targetAgent, cleanName);
    if (!existing) {
      throw new Error(`Named session "${cleanName}" (${targetAgent}) not found.`);
    }
    const localBusy = this._findRunningWorkerForSession(targetAgent, cleanName, existing.session_id);
    if (localBusy || existing.status === "running" || existing.active_worker_id) {
      throw new Error(
        `Cannot delete session "${cleanName}" (${targetAgent}) while worker ${localBusy?.id || existing.active_worker_id || existing.last_worker_id} is running.`
      );
    }

    this.sessionStore.delete(targetAgent, cleanName);
    return {
      deleted: true,
      agent: targetAgent,
      session_name: cleanName,
      note: "Unbound from MCP registry only; underlying Codex/Pi session files on disk were preserved.",
    };
  }

  _formatCommandSummary(info) {
    if (!info) return "";
    if (info.agent === "codex") {
      const parts = ["codex", "exec"];
      if (info.mode === "resume" && info.session_id) parts.push("resume", info.session_id);
      else if (info.mode === "review") parts.push("review");
      parts.push("--json");
      if (info.model) parts.push("-m", info.model);
      if (info.effort) parts.push("--effort", info.effort);
      if (info.sandbox) parts.push("-s", info.sandbox);
      return parts.join(" ");
    }
    if (info.agent === "agy") {
      const parts = ["agy", "--output-format", "stream-json"];
      if (info.mode === "resume" && info.session_id) {
        parts.push("--conversation", info.session_id);
      }
      if (info.model) parts.push("--model", info.model);
      if (info.effort) parts.push("--effort", info.effort);
      if (info.permission_mode) parts.push("--mode", info.permission_mode);
      if (info.sandbox === "read-only") parts.push("--sandbox");
      return parts.join(" ");
    }
    const parts = ["pi"];
    if (info.mode === "resume" && info.session_id) {
      parts.push("--session", info.session_id);
    } else if (info.ephemeral) {
      parts.push("--no-session");
    } else {
      if (info.session_id) parts.push("--session-id", info.session_id);
      if (info.session_name) parts.push("--name", `"${info.session_name}"`);
    }
    parts.push("--mode", "json", "-p");
    if (info.model) parts.push("--model", info.model);
    if (info.effort) parts.push("--thinking", info.effort);
    if (info.tools) parts.push("--tools", info.tools);
    return parts.join(" ");
  }

  getWorkerTerminalStream({ worker_id, after_seq = 0, limit = 160 }) {
    const detail = this.getWorker({ worker_id, include_events: 0, max_message_chars: 2000 });
    const live = this.workers.get(worker_id);
    const slice = live
      ? live.terminalStream.getSlice({ afterSeq: after_seq, limit })
      : this.diskStreams.getSlice({
          workerId: detail.worker_id,
          agent: detail.agent,
          jsonlLogPath: detail.logs?.jsonl,
          stderrLogPath: detail.logs?.stderr,
          status: detail.status,
          error: detail.error,
          afterSeq: after_seq,
          limit,
        });
    const cmdLine = this._formatCommandSummary({
      agent: detail.agent,
      mode: detail.mode,
      session_name: detail.session_name,
      session_id: detail.session_id,
      ephemeral: detail.ephemeral,
      model: live ? live.model : (detail.model ?? null),
      effort: live ? live.effort : (detail.effort ?? null),
      sandbox: live ? live.sandbox : (detail.sandbox ?? null),
      permission_mode: live ? live.permissionMode : (detail.permission_mode ?? null),
      tools: live ? live.tools : (detail.tools ?? null),
    });
    return {
      updated_at: new Date().toISOString(),
      worker_id: detail.worker_id,
      agent: detail.agent,
      mode: detail.mode,
      status: detail.status,
      session_name: detail.session_name,
      session_id: detail.session_id,
      cwd: detail.cwd,
      elapsed_sec: detail.elapsed_sec,
      idle_sec: detail.idle_sec,
      turns: detail.turns,
      event_count: detail.event_count,
      usage: detail.usage,
      error: detail.error,
      cli_commands: detail.cli_commands,
      command_line: cmdLine,
      ...slice,
    };
  }

  openInExternalShell({ worker_id, session_name, agent, mode = "resume", dry_run = false } = {}) {
    let targetAgent = agent || null;
    let targetSessionName = session_name || null;
    let targetSessionId = null;
    let targetCwd = null;
    let targetWorkerId = worker_id || null;
    let cliCommands = null;

    if (worker_id) {
      const detail = this.getWorker({ worker_id, include_events: 0, max_message_chars: 500 });
      targetAgent = detail.agent;
      targetSessionName = detail.session_name;
      targetSessionId = detail.session_id;
      targetCwd = detail.cwd;
      cliCommands = detail.cli_commands;
    } else if (session_name) {
      const cleanName = validateSessionName(session_name);
      let rec = null;
      if (targetAgent) {
        rec = this.sessionStore.get(targetAgent, cleanName);
      } else {
        const matches = this.sessionStore.findByName(cleanName);
        if (matches.length === 1) rec = matches[0];
        else if (matches.length > 1) {
          throw new Error(
            `Multiple agents have a session named "${cleanName}" (${matches.map((m) => m.agent).join(", ")}). Specify "agent".`
          );
        }
      }
      if (!rec) {
        throw new Error(`Named session "${cleanName}" not found.`);
      }
      targetAgent = rec.agent;
      targetSessionName = rec.session_name;
      targetSessionId = rec.session_id;
      targetCwd = rec.cwd;
      targetWorkerId = rec.active_worker_id || rec.last_worker_id || null;
      cliCommands = buildCliCommands(rec.agent, {
        sessionId: rec.session_id,
        sessionName: rec.session_name,
        sessionFile: rec.session_file,
        cwd: rec.cwd,
      });
    } else {
      throw new Error("Provide worker_id or session_name to open in PowerShell 7.");
    }

    return launchExternalShell({
      agent: targetAgent,
      mode,
      cwd: targetCwd,
      sessionName: targetSessionName,
      sessionId: targetSessionId,
      workerId: targetWorkerId,
      runsDir: this.runsDir,
      cliCommands,
      dryRun: Boolean(dry_run),
    });
  }

  getMonitorSnapshot({ session_name, worker_id, agent, only_running = false, agentsInfo } = {}) {
    // Reconcile once and gather global summary counts (unfiltered so filter chips always show real counts).
    const allSessionsRes = this.listSessions({ limit: 200 });
    const allWorkersRes = this._collectUnifiedWorkers({ limit: 100 });

    let filteredSessions = allSessionsRes.sessions;
    let filteredWorkers = allWorkersRes.workers;
    if (agent) {
      filteredSessions = filteredSessions.filter((s) => s.agent === agent);
      filteredWorkers = filteredWorkers.filter((w) => w.agent === agent);
    }
    if (session_name) {
      filteredSessions = filteredSessions.filter((s) => s.session_name === session_name);
      filteredWorkers = filteredWorkers.filter((w) => w.session_name === session_name);
    }
    if (only_running) {
      filteredSessions = filteredSessions.filter((s) => s.status === "running");
      filteredWorkers = filteredWorkers.filter((w) => w.status === "running");
    }

    const matchesFilter = (detail) => {
      if (!detail) return false;
      if (agent && detail.agent !== agent) return false;
      if (session_name && detail.session_name !== session_name) return false;
      if (only_running && detail.status !== "running") return false;
      return true;
    };

    let selectedWorker = null;
    const tryLoadDetail = (wid) => {
      if (!wid) return null;
      try {
        const detail = this.getWorker({ worker_id: wid, include_events: 25, max_message_chars: 4000 });
        return matchesFilter(detail) ? detail : null;
      } catch {
        return null;
      }
    };

    // 1. Try explicit worker_id ONLY if it satisfies active filters.
    if (worker_id) {
      selectedWorker = tryLoadDetail(worker_id);
    }
    // 2. Otherwise pick from filtered sessions / filtered workers.
    if (!selectedWorker && session_name) {
      const match = filteredSessions[0];
      selectedWorker = tryLoadDetail(match?.active_worker_id || match?.last_worker_id);
    }
    if (!selectedWorker) {
      const candidate = filteredWorkers.find((w) => w.status === "running") || filteredWorkers[0] || null;
      selectedWorker = tryLoadDetail(candidate?.worker_id);
    }

    let terminalStream = null;
    if (selectedWorker) {
      try {
        terminalStream = this.getWorkerTerminalStream({
          worker_id: selectedWorker.worker_id,
          after_seq: 0,
          limit: 120,
        });
      } catch {
        terminalStream = null;
      }
    }

    const agentSessions = {};
    for (const id of listAgentIds()) {
      agentSessions[id] = allSessionsRes.sessions.filter((s) => s.agent === id).length;
    }

    return {
      updated_at: new Date().toISOString(),
      runs_dir: this.runsDir,
      agents: agentsInfo || null,
      agent_catalog: listAgentCatalog(),
      summary: {
        running_workers: allWorkersRes.running,
        total_workers: allWorkersRes.total,
        total_sessions: allSessionsRes.total,
        codex_sessions: agentSessions.codex || 0,
        pi_sessions: agentSessions.pi || 0,
        agy_sessions: agentSessions.agy || 0,
        agent_sessions: agentSessions,
      },
      sessions: filteredSessions.slice(0, 50),
      workers: filteredWorkers.slice(0, 30),
      selected_worker: selectedWorker,
      terminal_stream: terminalStream,
    };
  }

  _getWorkerStatusUnified(id) {
    const local = this.workers.get(id);
    if (local) return local.status;
    this.sessionStore.reconcileStaleRunning(this._getRunningIds());
    const stored = this.sessionStore.getWorker(id);
    return stored ? stored.status : null;
  }

  async waitWorkers({ worker_ids, mode = "any", wait_sec = 30 }) {
    const ids = Array.isArray(worker_ids) ? worker_ids : [worker_ids];
    if (ids.length === 0) throw new Error("worker_ids must contain at least one worker ID.");

    let hasRemote = false;
    this.sessionStore.reconcileStaleRunning(this._getRunningIds());
    for (const id of ids) {
      if (this.workers.has(id)) continue;
      const stored = this.sessionStore.getWorker(id);
      if (!stored) throw new Error(`Worker "${id}" not found.`);
      hasRemote = true;
    }

    const isDone = () => {
      const statuses = ids.map((id) => this._getWorkerStatusUnified(id) || "stopped");
      return mode === "all"
        ? statuses.every((s) => TERMINAL_STATUSES.has(s))
        : statuses.some((s) => TERMINAL_STATUSES.has(s));
    };

    const maxWaitMs = clamp(wait_sec, 1, 120, 30) * 1000;
    let timedOutWaiting = false;

    if (!isDone()) {
      await new Promise((resolve) => {
        let pollTimer = null;
        const cleanup = () => {
          clearTimeout(timer);
          if (pollTimer) clearInterval(pollTimer);
          this.waitListeners.delete(onEvent);
        };
        const onEvent = () => {
          if (isDone()) {
            cleanup();
            resolve();
          }
        };
        const timer = setTimeout(() => {
          timedOutWaiting = true;
          cleanup();
          resolve();
        }, maxWaitMs);
        timer.unref?.();
        this.waitListeners.add(onEvent);
        if (hasRemote) {
          pollTimer = setInterval(onEvent, 200);
          pollTimer.unref?.();
        }
      });
    }

    return {
      mode,
      wait_timed_out: timedOutWaiting,
      all_finished: ids.every((id) => TERMINAL_STATUSES.has(this._getWorkerStatusUnified(id) || "stopped")),
      workers: ids.map((id) => this.getWorker({ worker_id: id, include_events: 10, max_message_chars: 3000 })),
    };
  }

  stopWorker(worker_id) {
    const w = this.workers.get(worker_id);
    if (w) {
      if (w.status !== "running") {
        return { worker_id, status: w.status, message: "Worker is already finished." };
      }
      w.stopRequested = true;
      w.killTimer = killProcessTree(w.pid);
      return { worker_id, status: "stopping", pid: w.pid };
    }

    // Cross-instance stop: signal owning MCP instance via SQLite `stop_requested = 1`.
    this.sessionStore.reconcileStaleRunning(this._getRunningIds());
    const stored = this.sessionStore.getWorker(worker_id);
    if (!stored) throw new Error(`Worker "${worker_id}" not found.`);
    if (stored.status !== "running") {
      return { worker_id, status: stored.status, message: "Worker is already finished." };
    }
    const { requested, worker: updated } = this.sessionStore.requestStopWorker(worker_id);
    if (!requested) {
      return {
        worker_id,
        status: updated?.status || "stopped",
        message: "Worker finished before stop request was applied.",
      };
    }
    return {
      worker_id,
      status: "stopping",
      cross_instance: true,
      owner_pid: stored.owner_pid,
      pid: stored.pid,
      message: "Stop request recorded for owning MCP instance.",
    };
  }

  stopAll() {
    this._stopCrossInstanceStopWatcher();
    for (const timer of this._workerPersistTimers.values()) {
      clearTimeout(timer);
    }
    this._workerPersistTimers.clear();
    this._finalizingWorkerIds.clear();

    for (const w of this.workers.values()) {
      if (w.status === "running") {
        w.stopRequested = true;
        w.killTimer = killProcessTree(w.pid);
        // Synchronously finalize persisted session & worker rows before process exit so no `running` state leaks.
        w.finalizeFn?.("stopped", "server_shutdown");
      }
    }
    this.sessionStore.close();
  }
}
