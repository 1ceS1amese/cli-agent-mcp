import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { inspectAgents, compareVersions, resolvePiRuntime } from "../src/runtime.mjs";
import { createLfLineSplitter, createAgentTracker } from "../src/parsers.mjs";
import { WorkerManager } from "../src/worker-manager.mjs";
import { createTerminalStreamBuilder } from "../src/terminal-stream.mjs";
import { derivePiSessionId, SessionStore } from "../src/session-store.mjs";
import { syncCodexSessionName } from "../src/native-sessions.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "..", "src", "mcp-server.mjs");
const CLI_MONITOR_PATH = path.resolve(__dirname, "..", "src", "cli-monitor.mjs");

function createMcpClient(extraEnv = {}) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: { ...process.env, CLI_AGENT_MCP_SKIP_NATIVE_SYNC: "1", ...extraEnv },
  });

  const pending = new Map();
  let batchWaiter = null;
  let nextId = 1;
  let stderr = "";

  const splitter = createLfLineSplitter((line) => {
    const msg = JSON.parse(line);
    if (Array.isArray(msg)) {
      if (batchWaiter) {
        const { resolve } = batchWaiter;
        batchWaiter = null;
        resolve(msg);
      }
      return;
    }
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  child.stdout.on("data", (chunk) => splitter.push(chunk));
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  let closed = false;
  child.on("close", (code, signal) => {
    closed = true;
    const err = new Error(`MCP server exited unexpectedly (code=${code}, signal=${signal}): ${stderr}`);
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
    if (batchWaiter) {
      const rejectBatch = batchWaiter.reject;
      batchWaiter = null;
      rejectBatch(err);
    }
  });

  function request(method, params = {}) {
    if (closed) return Promise.reject(new Error(`MCP server already closed: ${stderr}`));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  function requestBatch(items) {
    if (closed) return Promise.reject(new Error(`MCP server already closed: ${stderr}`));
    return new Promise((resolve, reject) => {
      batchWaiter = { resolve, reject };
      child.stdin.write(`${JSON.stringify(items)}\n`);
    });
  }

  function notify(method, params = {}) {
    if (!closed) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    }
  }

  async function callTool(name, args = {}) {
    const res = await request("tools/call", { name, arguments: args });
    assert.ok(res.result, `Expected result for ${name}, got: ${JSON.stringify(res)}`);
    const text = res.result.content?.[0]?.text || "{}";
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { text };
    }
    return {
      isError: Boolean(res.result.isError),
      data: res.result.structuredContent ?? parsed,
      rawText: text,
      structuredContent: res.result.structuredContent ?? null,
    };
  }

  async function close() {
    if (closed || child.exitCode !== null || child.signalCode !== null) return;
    child.stdin.end();
    await new Promise((resolve) => child.once("close", resolve));
  }

  return { request, requestBatch, notify, callTool, close, getStderr: () => stderr };
}

test("LF line splitter preserves Unicode line/paragraph separators inside JSON", () => {
  const lines = [];
  const splitter = createLfLineSplitter((line) => lines.push(line));
  const payload = JSON.stringify({ text: "hello\u2028world\u2029end" });
  splitter.push(`${payload}\r\n{"ok":true}\n`);
  splitter.end();

  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[0]), { text: "hello\u2028world\u2029end" });
  assert.deepEqual(JSON.parse(lines[1]), { ok: true });
});

test("Codex tracker extracts thread_id, tools, message, and usage", () => {
  const tracker = createAgentTracker("codex");
  tracker.feedLine(JSON.stringify({ type: "thread.started", thread_id: "thread-123" }));
  tracker.feedLine(JSON.stringify({ type: "turn.started" }));
  tracker.feedLine(
    JSON.stringify({
      type: "item.started",
      item: { id: "c1", type: "command_execution", command: "cargo test" },
    })
  );
  assert.equal(tracker.state.activeTools.size, 1);
  tracker.feedLine(
    JSON.stringify({
      type: "item.completed",
      item: { id: "c1", type: "command_execution", command: "cargo test", exit_code: 0, status: "completed" },
    })
  );
  tracker.feedLine(
    JSON.stringify({
      type: "item.completed",
      item: { id: "m1", type: "agent_message", text: "All tests passed." },
    })
  );
  tracker.feedLine(
    JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 100, output_tokens: 20 },
    })
  );

  assert.equal(tracker.state.sessionId, "thread-123");
  assert.equal(tracker.state.turns, 1);
  assert.equal(tracker.state.activeTools.size, 0);
  assert.equal(tracker.state.recentTools.length, 1);
  assert.equal(tracker.state.lastAssistantMessage, "All tests passed.");
  assert.equal(tracker.state.usage.output_tokens, 20);
  assert.equal(tracker.state.errorMessage, null);
});

test("Pi tracker extracts session id, tools, final message, and detects silent assistant errors", () => {
  const tracker = createAgentTracker("pi");
  tracker.feedLine(JSON.stringify({ type: "session", version: 3, id: "pi-sess-9" }));
  tracker.feedLine(JSON.stringify({ type: "turn_start" }));
  tracker.feedLine(
    JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "t1",
      toolName: "read",
      args: { path: "src/app.ts" },
    })
  );
  tracker.feedLine(
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "t1",
      toolName: "read",
      isError: false,
      durationMs: 12,
    })
  );
  tracker.feedLine(
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Partial" }],
        stopReason: "error",
        errorMessage: "Provider 500",
      },
    })
  );
  tracker.feedLine(JSON.stringify({ type: "agent_settled", aborted: false }));

  assert.equal(tracker.state.sessionId, "pi-sess-9");
  assert.equal(tracker.state.recentTools.length, 1);
  assert.equal(tracker.state.stopReason, "error");
  assert.equal(tracker.state.errorMessage, "Provider 500");
});

test("Local runtime discovery detects codex and pi runtimes, and compareVersions handles prerelease semver", () => {
  assert.ok(compareVersions("codex-cli 0.180.0-alpha.5.1", "codex-cli 0.167.0-alpha.4.1") > 0);
  assert.ok(compareVersions("0.180.0", "0.180.0-alpha.5.1") > 0);

  // Verify discovery works cleanly on any machine (including CI without Codex/Pi preinstalled)
  // via explicit CODEX_BIN and PI_LAUNCHER overrides.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-discovery-"));
  const prevCodex = process.env.CODEX_BIN;
  const prevPi = process.env.PI_LAUNCHER;
  try {
    const mockPi = path.join(tmpDir, "mock-pi.js");
    fs.writeFileSync(mockPi, "console.log('1.9.0');\n", "utf8");
    const mockCodex =
      process.platform === "win32"
        ? path.join(tmpDir, "mock-codex.cmd")
        : path.join(tmpDir, "mock-codex.sh");
    if (process.platform === "win32") {
      fs.writeFileSync(mockCodex, "@echo off\r\necho codex-cli 0.180.0-alpha.5.1\r\n", "utf8");
    } else {
      fs.writeFileSync(mockCodex, "#!/bin/sh\necho 'codex-cli 0.180.0-alpha.5.1'\n", "utf8");
      fs.chmodSync(mockCodex, 0o755);
    }
    process.env.CODEX_BIN = mockCodex;
    process.env.PI_LAUNCHER = mockPi;
    const mocked = inspectAgents();
    assert.equal(mocked.codex.available, true, `Mock Codex failed: ${JSON.stringify(mocked.codex)}`);
    assert.equal(mocked.pi.available, true, `Mock Pi failed: ${JSON.stringify(mocked.pi)}`);
    assert.match(String(mocked.pi.version || ""), /1\.9\.0/);
  } finally {
    if (prevCodex === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = prevCodex;
    if (prevPi === undefined) delete process.env.PI_LAUNCHER;
    else process.env.PI_LAUNCHER = prevPi;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const info = inspectAgents();
  assert.equal(typeof info.codex.available, "boolean");
  assert.equal(typeof info.pi.available, "boolean");
  if (process.env.REQUIRE_LOCAL_AGENTS === "1") {
    assert.equal(info.codex.available, true, `Codex missing: ${JSON.stringify(info.codex)}`);
    assert.equal(info.pi.available, true, `Pi missing: ${JSON.stringify(info.pi)}`);
  }
});

test("derivePiSessionId and syncCodexSessionName handle ASCII/CJK names and native Codex SQLite + index sync", async () => {
  assert.equal(derivePiSessionId("deckterm-ssh-core"), "deckterm-ssh-core");
  const cjkId = derivePiSessionId("DeckTerm-终端核心");
  assert.match(cjkId, /^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$/);
  assert.equal(cjkId, derivePiSessionId("DeckTerm-终端核心"));

  const tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-codex-home-"));
  try {
    const dbPath = path.join(tmpCodexHome, "state_5.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT NOT NULL, name TEXT);");
    const threadId = "01a2c700-1111-7222-8333-444455556666";
    db.prepare("INSERT INTO threads (id, source, name) VALUES (?, ?, ?)").run(threadId, "exec", null);
    db.close();

    const prevSkip = process.env.CLI_AGENT_MCP_SKIP_NATIVE_SYNC;
    delete process.env.CLI_AGENT_MCP_SKIP_NATIVE_SYNC;
    try {
      const res1 = await syncCodexSessionName({
        sessionId: threadId,
        sessionName: "DeckTerm-SSH核心",
        codexHome: tmpCodexHome,
      });
      assert.equal(res1.synced, true, JSON.stringify(res1));

      // Second sync with the same name must NOT duplicate the line in session_index.jsonl.
      const res2 = await syncCodexSessionName({
        sessionId: threadId,
        sessionName: "DeckTerm-SSH核心",
        codexHome: tmpCodexHome,
      });
      assert.equal(res2.synced, true);
    } finally {
      if (prevSkip !== undefined) process.env.CLI_AGENT_MCP_SKIP_NATIVE_SYNC = prevSkip;
    }

    const dbCheck = new DatabaseSync(dbPath, { readOnly: true });
    const row = dbCheck.prepare("SELECT source, name FROM threads WHERE id = ?").get(threadId);
    dbCheck.close();
    assert.equal(row.name, "DeckTerm-SSH核心");
    assert.equal(row.source, "cli");

    const indexLines = fs
      .readFileSync(path.join(tmpCodexHome, "session_index.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/);
    assert.equal(indexLines.length, 1);
    assert.equal(JSON.parse(indexLines[0]).thread_name, "DeckTerm-SSH核心");
  } finally {
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
  }
});

test("Named session continuity persists across start_worker calls and MCP server restarts, and CLI monitor renders progress", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-mcp-sess-"));
  const tmpRuns = path.join(tmpDir, "runs");
  const mockPi = path.join(tmpDir, "mock-named-pi.mjs");

  fs.writeFileSync(
    mockPi,
    `
const args = process.argv.slice(2);
const idxSession = args.indexOf("--session");
const idxSessionId = args.indexOf("--session-id");
const idxName = args.indexOf("--name");
const idxTools = args.indexOf("--tools");
const sessionId = idxSession >= 0 ? args[idxSession + 1] : (idxSessionId >= 0 ? args[idxSessionId + 1] : "generated-id");
const displayName = idxName >= 0 ? args[idxName + 1] : "";
const tools = idxTools >= 0 ? args[idxTools + 1] : "";
const prompt = args[args.length - 1] || "";
const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
write({ type: "session", version: 3, id: sessionId, cwd: process.cwd() });
write({ type: "turn_start" });
write({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text: JSON.stringify({ mode: idxSession >= 0 ? "resume" : "create", sessionId, displayName, tools, prompt }) }],
    stopReason: "stop"
  }
});
write({ type: "agent_settled", aborted: false });
`,
    "utf8"
  );

  // Server instance #1
  const client1 = createMcpClient({
    CLI_AGENT_MCP_RUNS_DIR: tmpRuns,
    PI_LAUNCHER: mockPi,
    PI_NODE: process.execPath,
  });

  try {
    await client1.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "sess-test-1", version: "1.0.0" },
    });
    client1.notify("notifications/initialized");

    // Non-ephemeral start_worker without session_name must fail with clear guidance.
    const missingName = await client1.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      prompt: "no name",
      wait_sec: 5,
    });
    assert.equal(missingName.isError, true);
    assert.match(missingName.data.error, /session_name/);

    // First call creates named session with --session-id and --name.
    const first = await client1.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "DeckTerm-主题系统",
      tools: "read,grep",
      prompt: "step-1",
      wait_sec: 10,
    });
    assert.equal(first.isError, false, JSON.stringify(first.data));
    assert.equal(first.data.status, "completed");
    assert.equal(first.data.reused_session, false);
    assert.equal(first.data.session_name, "DeckTerm-主题系统");
    const p1 = JSON.parse(first.data.last_message);
    assert.equal(p1.mode, "create");
    assert.equal(p1.displayName, "DeckTerm-主题系统");
    assert.equal(p1.tools, "read,grep");
    assert.ok(first.data.cli_commands.resume_interactive.includes(p1.sessionId));

    // Second start_worker with the SAME session_name automatically reuses the SAME session & tools!
    const second = await client1.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "DeckTerm-主题系统",
      prompt: "step-2",
      wait_sec: 10,
    });
    assert.equal(second.isError, false, JSON.stringify(second.data));
    assert.equal(second.data.reused_session, true);
    assert.equal(second.data.mode, "resume");
    const p2 = JSON.parse(second.data.last_message);
    assert.equal(p2.mode, "resume");
    assert.equal(p2.sessionId, p1.sessionId);
    assert.equal(p2.tools, "read,grep");

    // Different cwd for same session_name is rejected unless new_session=true.
    const otherDir = path.join(tmpDir, "other-cwd");
    fs.mkdirSync(otherDir, { recursive: true });
    const wrongCwd = await client1.callTool("start_worker", {
      agent: "pi",
      cwd: otherDir,
      session_name: "DeckTerm-主题系统",
      prompt: "wrong-cwd",
      wait_sec: 5,
    });
    assert.equal(wrongCwd.isError, true);
    assert.match(wrongCwd.data.error, /bound to cwd/);
  } finally {
    await client1.close();
  }

  // Server instance #2 (simulates MCP server restart): sessions.json persists!
  const client2 = createMcpClient({
    CLI_AGENT_MCP_RUNS_DIR: tmpRuns,
    PI_LAUNCHER: mockPi,
    PI_NODE: process.execPath,
  });

  try {
    await client2.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "sess-test-2", version: "1.0.0" },
    });
    client2.notify("notifications/initialized");

    const listed = await client2.callTool("list_sessions");
    assert.equal(listed.isError, false);
    assert.equal(listed.data.total, 1);
    assert.equal(listed.data.sessions[0].session_name, "DeckTerm-主题系统");
    assert.equal(listed.data.sessions[0].run_count, 2);

    const resumedAfterRestart = await client2.callTool("resume_worker", {
      session_name: "DeckTerm-主题系统",
      prompt: "step-3-after-restart",
      wait_sec: 10,
    });
    assert.equal(resumedAfterRestart.isError, false, JSON.stringify(resumedAfterRestart.data));
    const p3 = JSON.parse(resumedAfterRestart.data.last_message);
    assert.equal(p3.mode, "resume");
    assert.equal(p3.sessionId, listed.data.sessions[0].session_id);
    assert.equal(p3.tools, "read,grep");

    // Terminal CLI monitor reads state.json + sessions.json and renders cleanly.
    const cliOut = spawnSync(process.execPath, [CLI_MONITOR_PATH, "--once", "--runs-dir", tmpRuns], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(cliOut.status, 0, cliOut.stderr);
    assert.match(cliOut.stdout, /DeckTerm-主题系统/);
    assert.match(cliOut.stdout, /pi --session/);

    // delete_session unbinds cleanly.
    const del = await client2.callTool("delete_session", { session_name: "DeckTerm-主题系统" });
    assert.equal(del.isError, false);
    assert.equal(del.data.deleted, true);
    const listedAfterDel = await client2.callTool("list_sessions");
    assert.equal(listedAfterDel.data.total, 0);
  } finally {
    await client2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Legacy sessions.json migration runs once and does not resurrect deleted sessions", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-mcp-legacy-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "sessions.json"),
      JSON.stringify({
        sessions: [
          {
            session_name: "legacy-session",
            agent: "pi",
            session_id: "legacy-sid",
            cwd: tmpDir,
            status: "completed",
            run_count: 4,
            created_at: "2026-01-01T00:00:00.000Z",
            updated_at: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
      "utf8"
    );

    const store1 = new SessionStore(tmpDir);
    assert.deepEqual(store1.list().map((s) => s.session_name), ["legacy-session"]);
    assert.equal(store1.get("pi", "legacy-session").run_count, 4);
    assert.equal(fs.existsSync(path.join(tmpDir, "sessions.json")), false);
    assert.equal(fs.existsSync(path.join(tmpDir, "sessions.json.migrated")), true);
    assert.equal(store1.delete("pi", "legacy-session"), true);
    store1.close();

    const store2 = new SessionStore(tmpDir);
    assert.equal(store2.list().length, 0);
    store2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Multi-instance SQLite store preserves concurrent sessions and enforces cross-process session locks", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-mcp-multi-"));
  const tmpRuns = path.join(tmpDir, "runs");
  const mockPi = path.join(tmpDir, "mock-multi-pi.mjs");

  fs.writeFileSync(
    mockPi,
    `
const args = process.argv.slice(2);
const prompt = args[args.length - 1] || "";
const idxSession = args.indexOf("--session");
const idxSessionId = args.indexOf("--session-id");
const sid = idxSession >= 0 ? args[idxSession + 1] : (idxSessionId >= 0 ? args[idxSessionId + 1] : "multi-sess");
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
emit({ type: "session", version: 3, id: sid, cwd: process.cwd() });
emit({ type: "turn_start" });
if (prompt === "HOLD_LOCK") {
  emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "sleep" } });
  setInterval(() => {}, 1000);
} else {
  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "OK:" + prompt }], stopReason: "stop" } });
  emit({ type: "agent_settled", aborted: false });
}
`,
    "utf8"
  );

  const clientA = createMcpClient({ CLI_AGENT_MCP_RUNS_DIR: tmpRuns, PI_LAUNCHER: mockPi, PI_NODE: process.execPath });
  const clientB = createMcpClient({ CLI_AGENT_MCP_RUNS_DIR: tmpRuns, PI_LAUNCHER: mockPi, PI_NODE: process.execPath });

  try {
    for (const c of [clientA, clientB]) {
      await c.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "multi-test", version: "1.0.0" },
      });
      c.notify("notifications/initialized");
    }

    const s1 = await clientA.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "first-session",
      prompt: "one",
      wait_sec: 10,
    });
    assert.equal(s1.isError, false, JSON.stringify(s1.data));

    // Instance B immediately sees Instance A's session without restarting!
    const bListBefore = await clientB.callTool("list_sessions");
    assert.deepEqual(
      bListBefore.data.sessions.map((s) => s.session_name),
      ["first-session"]
    );

    // Instance B creates a second session; neither session is lost.
    const s2 = await clientB.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "second-session",
      prompt: "two",
      wait_sec: 10,
    });
    assert.equal(s2.isError, false, JSON.stringify(s2.data));

    const aListAfter = await clientA.callTool("list_sessions");
    assert.deepEqual(
      aListAfter.data.sessions.map((s) => s.session_name).sort(),
      ["first-session", "second-session"]
    );

    // Cross-process session mutex: Instance A holds running lock; Instance B must be rejected.
    const held = await clientA.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "shared-lock",
      prompt: "HOLD_LOCK",
      wait_sec: 0,
    });
    assert.equal(held.isError, false);
    assert.equal(held.data.status, "running");

    const conflict = await clientB.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "shared-lock",
      prompt: "should-block",
      wait_sec: 1,
    });
    assert.equal(conflict.isError, true);
    assert.match(conflict.data.error, /already has a running worker/);

    await clientA.callTool("stop_worker", { worker_id: held.data.worker_id });
    await clientA.callTool("wait_worker", { worker_ids: [held.data.worker_id], mode: "all", wait_sec: 10 });
  } finally {
    await clientA.close();
    await clientB.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Server shutdown reconciles running sessions/workers cleanly across list_sessions, open_monitor, and CLI monitor", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-mcp-shutdown-"));
  const tmpRuns = path.join(tmpDir, "runs");
  const mockPi = path.join(tmpDir, "mock-long-pi.mjs");

  fs.writeFileSync(
    mockPi,
    `
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
emit({ type: "session", version: 3, id: "long-sess-1", cwd: process.cwd() });
emit({ type: "turn_start" });
emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "sleep 60" } });
setInterval(() => {}, 1000);
`,
    "utf8"
  );

  const client1 = createMcpClient({ CLI_AGENT_MCP_RUNS_DIR: tmpRuns, PI_LAUNCHER: mockPi, PI_NODE: process.execPath });
  try {
    await client1.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "shutdown-1", version: "1.0.0" },
    });
    client1.notify("notifications/initialized");

    const running = await client1.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "long-running-task",
      prompt: "run forever",
      wait_sec: 0,
    });
    assert.equal(running.data.status, "running");
  } finally {
    // Close MCP server while worker is still running.
    await client1.close();
  }

  // Also inject a simulated hard-crashed dead-PID row to verify crash reconciliation too.
  const db = new DatabaseSync(path.join(tmpRuns, "state.sqlite"));
  db.prepare(
    `INSERT INTO workers (
      worker_id, instance_id, owner_pid, agent, mode, session_name, reused_session, status,
      cwd, started_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 0, 'running', ?, ?, ?)`
  ).run("pi-20261231000000-dead", "999999-dead", 999999, "pi", "exec", "crashed-task", tmpDir, new Date().toISOString(), new Date().toISOString());
  db.prepare(
    `INSERT INTO sessions (
      key, session_name, agent, session_id, cwd, status, run_count, last_worker_id,
      owner_instance_id, owner_pid, active_worker_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'running', 1, ?, ?, ?, ?, ?, ?)`
  ).run(
    "pi::crashed-task",
    "crashed-task",
    "pi",
    "crashed-sid",
    tmpDir,
    "pi-20261231000000-dead",
    "999999-dead",
    999999,
    "pi-20261231000000-dead",
    new Date().toISOString(),
    new Date().toISOString()
  );
  db.close();

  const client2 = createMcpClient({ CLI_AGENT_MCP_RUNS_DIR: tmpRuns, PI_LAUNCHER: mockPi, PI_NODE: process.execPath });
  try {
    await client2.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "shutdown-2", version: "1.0.0" },
    });
    client2.notify("notifications/initialized");

    const sessions = await client2.callTool("list_sessions");
    assert.equal(sessions.data.running, 0, JSON.stringify(sessions.data));
    for (const s of sessions.data.sessions) {
      assert.equal(s.status, "stopped", JSON.stringify(s));
    }

    const workers = await client2.callTool("list_workers");
    assert.equal(workers.data.running, 0, JSON.stringify(workers.data));
    for (const w of workers.data.workers) {
      assert.equal(w.status, "stopped", JSON.stringify(w));
    }

    const monitor = await client2.callTool("open_monitor", {});
    assert.equal(monitor.structuredContent.summary.running_workers, 0);
    assert.equal(monitor.structuredContent.selected_worker.status, "stopped");

    const cliOut = spawnSync(process.execPath, [CLI_MONITOR_PATH, "--once", "--runs-dir", tmpRuns], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(cliOut.status, 0, cliOut.stderr);
    assert.match(cliOut.stdout, /Running:\s+0/);
    assert.doesNotMatch(cliOut.stdout, /● running/);
  } finally {
    await client2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("new_session resets config and run_count cleanly, and failed new_session never falls back to old session", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-mcp-new-sess-"));
  const tmpRuns = path.join(tmpDir, "runs");
  const mockPi = path.join(tmpDir, "mock-reset-pi.mjs");

  fs.writeFileSync(
    mockPi,
    `
const args = process.argv.slice(2);
const prompt = args[args.length - 1] || "";
if (prompt === "FAIL_BEFORE_SESSION") {
  process.stderr.write("boom before session\\n");
  process.exit(1);
}
const idxSession = args.indexOf("--session");
const idxSessionId = args.indexOf("--session-id");
const idxTools = args.indexOf("--tools");
const sid = idxSession >= 0 ? args[idxSession + 1] : (idxSessionId >= 0 ? args[idxSessionId + 1] : "gen-id");
const tools = idxTools >= 0 ? args[idxTools + 1] : null;
const noMcp = args.includes("--no-mcp");
const noExt = args.includes("--no-extensions");
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
emit({ type: "session", version: 3, id: sid, cwd: process.cwd() });
emit({ type: "turn_start" });
emit({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text: JSON.stringify({ mode: idxSession >= 0 ? "resume" : "create", sid, tools, noMcp, noExt, prompt }) }],
    stopReason: "stop"
  }
});
emit({ type: "agent_settled", aborted: false });
`,
    "utf8"
  );

  const client = createMcpClient({ CLI_AGENT_MCP_RUNS_DIR: tmpRuns, PI_LAUNCHER: mockPi, PI_NODE: process.execPath });
  try {
    await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "reset-test", version: "1.0.0" },
    });
    client.notify("notifications/initialized");

    const r1 = await client.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "new-test",
      tools: "read,grep",
      no_mcp: true,
      no_extensions: true,
      prompt: "restricted-first",
      wait_sec: 10,
    });
    assert.equal(r1.isError, false);
    const p1 = JSON.parse(r1.data.last_message);
    assert.equal(p1.tools, "read,grep");
    assert.equal(p1.noMcp, true);
    assert.equal(p1.noExt, true);

    // new_session=true WITHOUT tools/no_mcp/no_extensions must NOT inherit old restricted config or run_count.
    const r2 = await client.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "new-test",
      new_session: true,
      prompt: "fresh-unrestricted",
      wait_sec: 10,
    });
    assert.equal(r2.isError, false);
    const p2 = JSON.parse(r2.data.last_message);
    assert.equal(p2.mode, "create");
    assert.notEqual(p2.sid, p1.sid);
    assert.equal(p2.tools, null);
    assert.equal(p2.noMcp, false);
    assert.equal(p2.noExt, false);

    const sessAfterReset = await client.callTool("list_sessions");
    const rec = sessAfterReset.data.sessions.find((s) => s.session_name === "new-test");
    assert.equal(rec.session_id, p2.sid);
    assert.equal(rec.tools, null);
    assert.equal(rec.run_count, 1);

    // Resuming the reset session must keep the NEW unrestricted config and NEW session_id.
    const r3 = await client.callTool("resume_worker", {
      session_name: "new-test",
      prompt: "resume-fresh",
      wait_sec: 10,
    });
    assert.equal(r3.isError, false);
    const p3 = JSON.parse(r3.data.last_message);
    assert.equal(p3.mode, "resume");
    assert.equal(p3.sid, p2.sid);
    assert.equal(p3.tools, null);
    assert.equal(p3.noMcp, false);

    // Failed new_session creation before emitting session_id must NOT silently resume p2.sid!
    const failedNew = await client.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "new-test",
      new_session: true,
      prompt: "FAIL_BEFORE_SESSION",
      wait_sec: 10,
    });
    assert.equal(failedNew.isError, false);
    assert.equal(failedNew.data.status, "failed");

    const sessAfterFail = await client.callTool("list_sessions");
    const recFail = sessAfterFail.data.sessions.find((s) => s.session_name === "new-test");
    assert.equal(recFail.status, "failed");
    assert.equal(recFail.session_id, null);

    // resume_worker must fail explicitly rather than resuming old p2.sid.
    const badResume = await client.callTool("resume_worker", {
      session_name: "new-test",
      prompt: "should-not-resume-old",
      wait_sec: 5,
    });
    assert.equal(badResume.isError, true);
    assert.match(badResume.data.error, /no recorded session_id/);

    // Subsequent start_worker starts fresh instead of resuming old p2.sid.
    const recovered = await client.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "new-test",
      prompt: "fresh-after-fail",
      wait_sec: 10,
    });
    assert.equal(recovered.isError, false);
    const pRec = JSON.parse(recovered.data.last_message);
    assert.equal(pRec.mode, "create");
    assert.notEqual(pRec.sid, p2.sid);
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Monitor snapshot enforces agent/running filter on selected_worker and monitor UI bundle fixes refresh state", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-mcp-filter-"));
  const tmpRuns = path.join(tmpDir, "runs");
  const mockPi = path.join(tmpDir, "mock-filter-pi.mjs");

  fs.writeFileSync(
    mockPi,
    `
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
emit({ type: "session", version: 3, id: "pi-only-1", cwd: process.cwd() });
emit({ type: "turn_start" });
emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "PI_REPLY" }], stopReason: "stop" } });
emit({ type: "agent_settled", aborted: false });
`,
    "utf8"
  );

  const client = createMcpClient({ CLI_AGENT_MCP_RUNS_DIR: tmpRuns, PI_LAUNCHER: mockPi, PI_NODE: process.execPath });
  try {
    await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "filter-test", version: "1.0.0" },
    });
    client.notify("notifications/initialized");

    const piRun = await client.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "pi-filter-session",
      prompt: "hello",
      wait_sec: 10,
    });
    assert.equal(piRun.isError, false);

    // Asking for Codex filter while passing stale Pi worker_id must NOT leak Pi worker in selected_worker!
    const codexFiltered = await client.callTool("_monitor_snapshot", {
      agent: "codex",
      worker_id: piRun.data.worker_id,
    });
    assert.equal(codexFiltered.isError, false);
    assert.equal(codexFiltered.structuredContent.summary.pi_sessions, 1);
    assert.equal(codexFiltered.structuredContent.summary.codex_sessions, 0);
    assert.equal(codexFiltered.structuredContent.sessions.length, 0);
    assert.equal(codexFiltered.structuredContent.workers.length, 0);
    assert.equal(codexFiltered.structuredContent.selected_worker, null);

    // Asking for only_running=true when all workers finished must also clear selected_worker.
    const runningFiltered = await client.callTool("_monitor_snapshot", {
      only_running: true,
      worker_id: piRun.data.worker_id,
    });
    assert.equal(runningFiltered.structuredContent.selected_worker, null);

    // Verify built monitor.html reflects terminal stream, PowerShell 7 launch, manualRefreshing separation, and filter matching.
    const resRead = await client.request("resources/read", { uri: "ui://cli-agent/monitor.html" });
    const html = resRead.result.contents[0].text;
    assert.match(html, /only_running/);
    assert.match(html, /_monitor_stream/);
    assert.match(html, /_monitor_open_shell/);
    assert.match(html, /_monitor_send_prompt/);
    assert.match(html, /PowerShell 7/);
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PI_BIN takes precedence over auto-discovered managed launcher and Windows .cmd shims handle spaces and metacharacters", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-mcp-cmd-"));
  const tmpRuns = path.join(tmpDir, "runs");
  const spacedDir = path.join(tmpDir, "folder with spaces");
  fs.mkdirSync(spacedDir, { recursive: true });
  const mockJs = path.join(tmpDir, "echo-pi.mjs");
  const shimCmd = path.join(spacedDir, "fake-pi.cmd");

  fs.writeFileSync(
    mockJs,
    `
const args = process.argv.slice(2);
const last = args[args.length - 1] || "";
const atArg = args.find((a) => a.startsWith("@")) || "";
console.log(JSON.stringify({ type: "session", version: 3, id: "cmd-sess-1" }));
console.log(JSON.stringify({ type: "turn_start" }));
console.log(JSON.stringify({
  type: "message_end",
  message: { role: "assistant", content: [{ type: "text", text: atArg ? "AT_FILE:" + atArg : last }], stopReason: "stop" }
}));
console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
`,
    "utf8"
  );
  fs.writeFileSync(shimCmd, `@echo off\r\n"${process.execPath}" "${mockJs}" %*\r\n`, "utf8");

  const prevLauncher = process.env.PI_LAUNCHER;
  const prevBin = process.env.PI_BIN;
  try {
    delete process.env.PI_LAUNCHER;
    process.env.PI_BIN = shimCmd;
    const rt = resolvePiRuntime();
    assert.equal(rt.source, "env:PI_BIN");
    assert.equal(rt.command, shimCmd);
  } finally {
    if (prevLauncher === undefined) delete process.env.PI_LAUNCHER;
    else process.env.PI_LAUNCHER = prevLauncher;
    if (prevBin === undefined) delete process.env.PI_BIN;
    else process.env.PI_BIN = prevBin;
  }

  if (process.platform === "win32") {
    const client = createMcpClient({
      CLI_AGENT_MCP_RUNS_DIR: tmpRuns,
      PI_LAUNCHER: "",
      PI_BIN: shimCmd,
    });
    try {
      await client.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "cmd-test", version: "1.0.0" },
      });
      client.notify("notifications/initialized");

      const spaced = await client.callTool("start_worker", {
        agent: "pi",
        cwd: tmpDir,
        ephemeral: true,
        prompt: "hello world",
        wait_sec: 10,
      });
      assert.equal(spaced.isError, false, JSON.stringify(spaced.data));
      assert.equal(spaced.data.status, "completed");
      assert.equal(spaced.data.last_message, "hello world");

      const meta = await client.callTool("start_worker", {
        agent: "pi",
        cwd: tmpDir,
        ephemeral: true,
        prompt: "safe & echo %PATH% | test\nline2",
        wait_sec: 10,
      });
      assert.equal(meta.isError, false, JSON.stringify(meta.data));
      assert.equal(meta.data.status, "completed");
      assert.match(meta.data.last_message, /^AT_FILE:@.*\.prompt\.md$/);

      const marker = path.join(tmpDir, "pwned_marker.txt");
      const badModel = await client.callTool("start_worker", {
        agent: "pi",
        cwd: tmpDir,
        ephemeral: true,
        prompt: "safe",
        model: `evil" & echo PWNED>"${marker}" & rem "`,
        wait_sec: 5,
      });
      assert.equal(badModel.isError, true);
      assert.equal(fs.existsSync(marker), false);

      const badSessionName = await client.callTool("start_worker", {
        agent: "pi",
        cwd: tmpDir,
        session_name: 'bad" & echo PWNED',
        prompt: "safe",
        wait_sec: 5,
      });
      assert.equal(badSessionName.isError, true);

      const badTools = await client.callTool("start_worker", {
        agent: "pi",
        cwd: tmpDir,
        ephemeral: true,
        prompt: "safe",
        tools: "read & echo PWNED",
        wait_sec: 5,
      });
      assert.equal(badTools.isError, true);

      const badSession = await client.callTool("resume_worker", {
        agent: "pi",
        cwd: tmpDir,
        session_id: 's1" & echo PWNED',
        prompt: "safe",
        wait_sec: 5,
      });
      assert.equal(badSession.isError, true);
    } finally {
      await client.close();
    }
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Incomplete streaming exit fails while preserving partial text, and Codex review passes --ephemeral", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-mcp-edge-"));
  const wm = new WorkerManager(path.join(tmpDir, "runs"));

  const reviewSpec = wm._buildCodexArgs({
    mode: "review",
    sandbox: "read-only",
    effort: "medium",
    reviewUncommitted: true,
    ephemeral: true,
    prompt: "",
  });
  const execSpec = wm._buildCodexArgs({
    mode: "exec",
    effort: "high",
    prompt: "hello",
  });
  const resumeSpec = wm._buildCodexArgs({
    mode: "resume",
    sessionId: "thr-1",
    effort: "low",
    prompt: "continue",
  });
  wm.stopAll();
  assert.ok(reviewSpec.args.includes("--ephemeral"), JSON.stringify(reviewSpec.args));
  assert.ok(reviewSpec.args.some((a) => a.includes("read-only")), JSON.stringify(reviewSpec.args));
  for (const [spec, expected] of [
    [reviewSpec, "medium"],
    [execSpec, "high"],
    [resumeSpec, "low"],
  ]) {
    const idx = spec.args.indexOf("--effort");
    assert.notEqual(idx, -1, JSON.stringify(spec.args));
    assert.equal(spec.args[idx + 1], expected, JSON.stringify(spec.args));
    assert.ok(!spec.args.some((a) => a.includes("model_reasoning_effort")), JSON.stringify(spec.args));
  }

  const mockEdge = path.join(tmpDir, "edge-pi.mjs");
  fs.writeFileSync(
    mockEdge,
    `
const p = process.argv.at(-1);
const emit = (o) => console.log(JSON.stringify(o));
emit({ type: "session", version: 3, id: "edge-1" });
emit({ type: "agent_start" });
if (p === "partial") {
  emit({ type: "turn_start" });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "partial-chunk" } });
} else if (p === "multiturn_drop") {
  emit({ type: "turn_start" });
  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "checking" }], stopReason: "toolUse" } });
  emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "a.txt" } });
  emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "read", isError: false, durationMs: 3 });
  emit({ type: "turn_end" });
  emit({ type: "turn_start" });
} else if (p === "retry_recover") {
  emit({ type: "turn_start" });
  emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "529 overloaded" } });
  emit({ type: "agent_end", messages: [], willRetry: true });
  emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: "529 overloaded" });
  emit({ type: "turn_start" });
  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "recovered" }], stopReason: "stop" } });
  emit({ type: "auto_retry_end", success: true, attempt: 1 });
  emit({ type: "agent_end", messages: [], willRetry: false });
  emit({ type: "agent_settled", aborted: false });
} else if (p === "retry_fail") {
  emit({ type: "turn_start" });
  emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "529 overloaded" } });
  emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs: 100, errorMessage: "529 overloaded" });
  emit({ type: "auto_retry_end", success: false, attempt: 1, finalError: "529 overloaded final" });
  emit({ type: "agent_settled", aborted: false });
}
`,
    "utf8"
  );

  const client = createMcpClient({
    CLI_AGENT_MCP_RUNS_DIR: path.join(tmpDir, "runs"),
    PI_LAUNCHER: mockEdge,
    PI_NODE: process.execPath,
  });
  try {
    await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "partial-test", version: "1.0.0" },
    });
    client.notify("notifications/initialized");

    const partial = await client.callTool("start_worker", { agent: "pi", cwd: tmpDir, ephemeral: true, prompt: "partial", wait_sec: 10 });
    assert.equal(partial.isError, false);
    assert.equal(partial.data.status, "failed");
    assert.equal(partial.data.last_message, "partial-chunk");

    const drop = await client.callTool("start_worker", { agent: "pi", cwd: tmpDir, ephemeral: true, prompt: "multiturn_drop", wait_sec: 10 });
    assert.equal(drop.isError, false);
    assert.equal(drop.data.status, "failed");
    assert.equal(drop.data.turns, 2);
    assert.equal(drop.data.last_message, "checking");
    assert.ok(drop.data.error);

    const recovered = await client.callTool("start_worker", { agent: "pi", cwd: tmpDir, ephemeral: true, prompt: "retry_recover", wait_sec: 10 });
    assert.equal(recovered.isError, false);
    assert.equal(recovered.data.status, "completed", JSON.stringify(recovered.data));
    assert.equal(recovered.data.turns, 2);
    assert.equal(recovered.data.last_message, "recovered");
    assert.equal(recovered.data.error, null);

    const retryFail = await client.callTool("start_worker", { agent: "pi", cwd: tmpDir, ephemeral: true, prompt: "retry_fail", wait_sec: 10 });
    assert.equal(retryFail.isError, false);
    assert.equal(retryFail.data.status, "failed");
    assert.equal(retryFail.data.error, "529 overloaded final");
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Server-side schema validation, notification suppression, and real JSON-RPC batch support", async () => {
  const tmpRuns = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-mcp-val-"));
  const client = createMcpClient({ CLI_AGENT_MCP_RUNS_DIR: tmpRuns });
  try {
    await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "val-test", version: "1.0.0" },
    });
    client.notify("notifications/initialized");

    client.notify("tools/list");
    const pingAfterNotify = await client.request("ping");
    assert.deepEqual(pingAfterNotify.result, {});

    const batchRes = await client.requestBatch([
      { jsonrpc: "2.0", id: 101, method: "ping", params: {} },
      { jsonrpc: "2.0", method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 102, method: "tools/list", params: {} },
    ]);
    assert.equal(Array.isArray(batchRes), true);
    assert.equal(batchRes.length, 2);
    assert.deepEqual(batchRes.find((r) => r.id === 101)?.result, {});
    assert.equal(batchRes.find((r) => r.id === 102)?.result?.tools?.length, 14);

    const relCwd = await client.callTool("start_worker", { agent: "pi", cwd: ".", ephemeral: true, prompt: "hi" });
    assert.equal(relCwd.isError, true);

    const badMode = await client.callTool("wait_worker", { worker_ids: ["x"], mode: "bogus" });
    assert.equal(badMode.isError, true);

    const badEffort = await client.callTool("start_worker", {
      agent: "codex",
      cwd: tmpRuns,
      ephemeral: true,
      prompt: "hi",
      effort: 'low" -c bad=1',
    });
    assert.equal(badEffort.isError, true);

    const extraProp = await client.callTool("list_workers", { unexpected: 123 });
    assert.equal(extraProp.isError, true);
  } finally {
    await client.close();
    fs.rmSync(tmpRuns, { recursive: true, force: true });
  }
});

test("MCP handshake, MCP App resource/entrypoints, open_monitor, and list_agents work cleanly", async () => {
  const tmpRuns = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-mcp-test-"));
  const client = createMcpClient({ CLI_AGENT_MCP_RUNS_DIR: tmpRuns });
  try {
    const init = await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "self-test", version: "1.0.0" },
    });
    assert.equal(init.result.serverInfo.name, "cli-agent-mcp");
    assert.equal(init.result.serverInfo.version, "0.5.2");
    assert.ok(init.result.capabilities.resources, "Expected resources capability for MCP App");
    client.notify("notifications/initialized");

    const toolsRes = await client.request("tools/list");
    const tools = toolsRes.result.tools;
    const openMonitor = tools.find((t) => t.name === "open_monitor");
    assert.equal(openMonitor._meta?.ui?.resourceUri, "ui://cli-agent/monitor.html");
    assert.equal(openMonitor._meta?.["openai/outputTemplate"], "ui://cli-agent/monitor.html");
    assert.equal(openMonitor._meta?.["openai/widgetAccessible"], true);
    assert.equal(openMonitor._meta?.["com.google.antigravity/ui"]?.entrypoints?.[0]?.type, "aux_pane");

    for (const appToolName of ["_monitor_snapshot", "_monitor_stream", "_monitor_open_shell", "_monitor_send_prompt"]) {
      const appTool = tools.find((t) => t.name === appToolName);
      assert.ok(appTool, `Missing app-only tool ${appToolName}`);
      assert.deepEqual(appTool._meta?.ui?.visibility, ["app"]);
    }

    const resList = await client.request("resources/list");
    assert.equal(resList.result.resources.length, 1);
    assert.equal(resList.result.resources[0].uri, "ui://cli-agent/monitor.html");
    assert.equal(resList.result.resources[0].mimeType, "text/html;profile=mcp-app");

    const resRead = await client.request("resources/read", { uri: "ui://cli-agent/monitor.html" });
    const html = resRead.result.contents[0].text;
    assert.ok(html.length > 5000, "Bundled MCP App HTML should include SDK and UI");
    assert.match(html, /color-scheme/);
    assert.match(html, /CLI Agent 监控/);

    // Entrypoint calls open_monitor with empty `{}`.
    const monitorRes = await client.callTool("open_monitor", {});
    assert.equal(monitorRes.isError, false);
    assert.ok(monitorRes.structuredContent, "open_monitor must return structuredContent");
    assert.equal(monitorRes.structuredContent.summary.running_workers, 0);

    const agents = await client.callTool("list_agents");
    assert.equal(agents.isError, false);
    assert.equal(typeof agents.data.codex.available, "boolean");
    assert.equal(typeof agents.data.pi.available, "boolean");
    assert.equal(typeof agents.data.agy.available, "boolean");
    assert.ok(Array.isArray(agents.data.codex.capabilities?.modes));
    assert.ok(Array.isArray(agents.data.pi.capabilities?.modes));
    assert.ok(Array.isArray(agents.data.agy.capabilities?.modes));
    if (process.env.REQUIRE_LOCAL_AGENTS === "1") {
      assert.equal(agents.data.codex.available, true);
      assert.equal(agents.data.pi.available, true);
      assert.equal(agents.data.agy.available, true);
    }
  } finally {
    await client.close();
    fs.rmSync(tmpRuns, { recursive: true, force: true });
  }
});

test("MCP full worker lifecycle via mock Pi launcher: start, monitor, wait, resume, stop", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-mcp-mock-"));
  const tmpRuns = path.join(tmpDir, "runs");
  const mockLauncher = path.join(tmpDir, "mock-pi.js");

  fs.writeFileSync(
    mockLauncher,
    `
const args = process.argv.slice(2);
const prompt = args[args.length - 1] || "";
const sessIdx = args.indexOf("--session");
const sessIdIdx = args.indexOf("--session-id");
const sessionId = sessIdx >= 0 ? args[sessIdx + 1] : (sessIdIdx >= 0 ? args[sessIdIdx + 1] : "mock-sess-001");
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
write({ type: "session", version: 3, id: sessionId, cwd: process.cwd() });
write({ type: "turn_start" });
if (prompt.includes("SLEEP_FOREVER")) {
  write({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "sleep 60" } });
  setInterval(() => {}, 1000);
} else {
  write({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "README.md" } });
  setTimeout(() => {
    write({ type: "tool_execution_end", toolCallId: "t1", toolName: "read", isError: false, durationMs: 5 });
    write({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "ECHO:" + prompt + "|SESSION:" + sessionId }],
        stopReason: "stop",
        usage: { input: 10, output: 5 }
      }
    });
    write({ type: "agent_settled", aborted: false });
    process.exit(0);
  }, 40);
}
`,
    "utf8"
  );

  const client = createMcpClient({
    CLI_AGENT_MCP_RUNS_DIR: tmpRuns,
    PI_LAUNCHER: mockLauncher,
    PI_NODE: process.execPath,
  });

  try {
    await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "mock-lifecycle", version: "1.0.0" },
    });
    client.notify("notifications/initialized");

    const started = await client.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "lifecycle-demo",
      label: "mock-step-1",
      prompt: "HELLO_STEP_1",
      wait_sec: 10,
    });
    assert.equal(started.isError, false, JSON.stringify(started.data));
    assert.equal(started.data.status, "completed");
    assert.match(started.data.session_id, /^lifecycle-demo-[a-f0-9]+-[a-f0-9]+$/);
    assert.equal(started.data.last_message, `ECHO:HELLO_STEP_1|SESSION:${started.data.session_id}`);
    assert.equal(started.data.recent_tools.length, 1);

    const resumed = await client.callTool("resume_worker", {
      worker_id: started.data.worker_id,
      prompt: "FOLLOWUP_STEP_2",
      wait_sec: 10,
    });
    assert.equal(resumed.isError, false, JSON.stringify(resumed.data));
    assert.equal(resumed.data.status, "completed");
    assert.equal(resumed.data.parent_worker_id, started.data.worker_id);
    assert.equal(resumed.data.session_id, started.data.session_id);
    assert.equal(resumed.data.last_message, `ECHO:FOLLOWUP_STEP_2|SESSION:${started.data.session_id}`);

    const sleeper = await client.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "sleeper-task",
      label: "mock-sleeper",
      prompt: "SLEEP_FOREVER",
      wait_sec: 0,
    });
    assert.equal(sleeper.data.status, "running");

    // Concurrent turn on the same running named session must be blocked.
    const dupRun = await client.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "sleeper-task",
      prompt: "CONCURRENT_BLOCKED",
      wait_sec: 1,
    });
    assert.equal(dupRun.isError, true);
    assert.match(dupRun.data.error, /already has a running worker/);

    const stopped = await client.callTool("stop_worker", { worker_id: sleeper.data.worker_id });
    assert.equal(stopped.isError, false);

    const afterStop = await client.callTool("wait_worker", {
      worker_ids: [sleeper.data.worker_id],
      mode: "all",
      wait_sec: 10,
    });
    assert.equal(afterStop.data.all_finished, true);
    assert.equal(afterStop.data.workers[0].status, "stopped");
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Real-time terminal stream (_monitor_stream), cross-instance disk tailing, _monitor_send_prompt, and _monitor_open_shell dry-run", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-mcp-termstream-"));
  const tmpRuns = path.join(tmpDir, "runs");
  const mockPi = path.join(tmpDir, "stream-pi.js");

  fs.writeFileSync(
    mockPi,
    `
const args = process.argv.slice(2);
const prompt = args[args.length - 1] || "";
const sessIdx = args.indexOf("--session");
const sessIdIdx = args.indexOf("--session-id");
const sessionId = sessIdx >= 0 ? args[sessIdx + 1] : (sessIdIdx >= 0 ? args[sessIdIdx + 1] : "term-sess-1");
const w = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
process.stderr.write("mock-stderr-notice\\n");
w({ type: "session", version: 3, id: sessionId, cwd: process.cwd() });
w({ type: "turn_start" });
w({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Planning " } });
w({ type: "message_update", assistantMessageEvent: { type: "thinking_end", content: "Planning command" } });
w({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "echo hello-shell" } });
w({ type: "tool_execution_update", toolCallId: "t1", toolName: "bash", partialResult: { content: [{ type: "text", text: "hello-" }] } });
w({
  type: "tool_execution_end",
  toolCallId: "t1",
  toolName: "bash",
  isError: false,
  durationMs: 12,
  result: { content: [{ type: "text", text: "hello-shell\\nline2" }] }
});
w({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "DONE:" + prompt }],
    stopReason: "stop",
    usage: { input: 20, output: 10 }
  }
});
w({ type: "agent_settled", aborted: false });
`,
    "utf8"
  );

  const env = {
    CLI_AGENT_MCP_RUNS_DIR: tmpRuns,
    PI_LAUNCHER: mockPi,
    PI_NODE: process.execPath,
  };
  const clientA = createMcpClient(env);
  const clientB = createMcpClient(env);

  try {
    for (const c of [clientA, clientB]) {
      await c.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "termstream-test", version: "1.0.0" },
      });
      c.notify("notifications/initialized");
    }

    const r1 = await clientA.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "stream-demo",
      prompt: "FIRST_TURN",
      wait_sec: 10,
    });
    assert.equal(r1.isError, false, JSON.stringify(r1.data));
    assert.equal(r1.data.status, "completed");

    // open_monitor includes initial terminal_stream inline
    const mon = await clientA.callTool("open_monitor", { worker_id: r1.data.worker_id });
    assert.equal(mon.isError, false);
    assert.ok(mon.structuredContent.terminal_stream, "open_monitor should include terminal_stream");
    assert.equal(mon.structuredContent.terminal_stream.worker_id, r1.data.worker_id);

    // _monitor_stream returns parsed entries (thinking, cmd_start, cmd_done with stdout, assistant, stderr)
    const stream1 = await clientA.callTool("_monitor_stream", {
      worker_id: r1.data.worker_id,
      after_seq: 0,
      limit: 100,
    });
    assert.equal(stream1.isError, false);
    const s1 = stream1.structuredContent;
    assert.ok(s1.entries.some((e) => e.kind === "thinking" && e.body.includes("Planning command")));
    assert.ok(s1.entries.some((e) => e.kind === "cmd_done" && e.body.includes("hello-shell")));
    assert.ok(s1.entries.some((e) => e.kind === "assistant" && e.body.includes("DONE:FIRST_TURN")));
    assert.ok(s1.entries.some((e) => e.kind === "stderr" && e.body.includes("mock-stderr-notice")));

    // Incremental cursor fetch after next_seq returns empty entries (no duplicates)
    const streamDelta = await clientA.callTool("_monitor_stream", {
      worker_id: r1.data.worker_id,
      after_seq: s1.next_seq,
      limit: 100,
    });
    assert.equal(streamDelta.isError, false);
    assert.equal(streamDelta.structuredContent.entries.length, 0);

    // Cross-instance clientB reads the exact same worker stream from disk JSONL + stderr
    const streamCross = await clientB.callTool("_monitor_stream", {
      worker_id: r1.data.worker_id,
      after_seq: 0,
      limit: 100,
    });
    assert.equal(streamCross.isError, false);
    const sc = streamCross.structuredContent;
    assert.ok(sc.entries.some((e) => e.kind === "cmd_done" && e.body.includes("hello-shell")));
    assert.ok(sc.entries.some((e) => e.kind === "assistant" && e.body.includes("DONE:FIRST_TURN")));
    assert.ok(sc.entries.some((e) => e.kind === "stderr" && e.body.includes("mock-stderr-notice")));

    // _monitor_send_prompt continues the same session directly from side pane
    const sent = await clientA.callTool("_monitor_send_prompt", {
      session_name: "stream-demo",
      agent: "pi",
      prompt: "SECOND_FROM_PANE",
    });
    assert.equal(sent.isError, false, JSON.stringify(sent.data));
    const w2Id = sent.structuredContent.worker_id;
    assert.notEqual(w2Id, r1.data.worker_id);
    const waited = await clientA.callTool("wait_worker", {
      worker_ids: [w2Id],
      mode: "all",
      wait_sec: 10,
    });
    assert.equal(waited.data.workers[0].status, "completed");
    assert.equal(waited.data.workers[0].session_id, r1.data.session_id);
    assert.match(waited.data.workers[0].last_message, /DONE:SECOND_FROM_PANE/);

    // _monitor_open_shell dry-run builds safe PowerShell 7 -EncodedCommand launch spec on Windows
    if (process.platform === "win32") {
      for (const mode of ["resume", "shell", "watch"]) {
        const opened = await clientA.callTool("_monitor_open_shell", {
          worker_id: w2Id,
          mode,
          dry_run: true,
        });
        assert.equal(opened.isError, false, JSON.stringify(opened.data));
        const d = opened.structuredContent;
        assert.equal(d.dry_run, true);
        assert.ok(d.args.includes("-EncodedCommand"), JSON.stringify(d.args));
        assert.equal(d.cwd, tmpDir);
      }
    }
  } finally {
    await Promise.all([clientA.close(), clientB.close()]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Audit regressions: ephemeral isolation, cross-instance stop/wait/log-rotation, stream pagination/finalize, historical resume, and migration safety", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-mcp-audit-"));
  const tmpRuns = path.join(tmpDir, "runs");
  const mockPi = path.join(tmpDir, "audit-pi.js");

  fs.writeFileSync(
    mockPi,
    `
const args = process.argv.slice(2);
const prompt = args[args.length - 1] || "";
const sessIdx = args.indexOf("--session");
const sessIdIdx = args.indexOf("--session-id");
const modelIdx = args.indexOf("--model");
const model = modelIdx >= 0 ? args[modelIdx + 1] : null;
const sessionId = sessIdx >= 0 ? args[sessIdx + 1] : (sessIdIdx >= 0 ? args[sessIdIdx + 1] : "ephem-" + Date.now());
const w = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
w({ type: "session", version: 3, id: sessionId, cwd: process.cwd() });
w({ type: "turn_start" });
if (prompt.includes("SLEEP_LONG")) {
  w({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "sleep 60" } });
  setInterval(() => {}, 1000);
} else if (prompt.includes("CRASH_MID_TOOL")) {
  w({ type: "tool_execution_start", toolCallId: "t-crash", toolName: "bash", args: { command: "boom" } });
  setTimeout(() => process.exit(1), 40);
} else {
  w({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: JSON.stringify({ prompt, sessionId, model }) }],
      stopReason: "stop"
    }
  });
  w({ type: "agent_settled", aborted: false });
}
`,
    "utf8"
  );

  // --- P2-1: Strict forward pagination in terminal stream builder (no skipped events) ---
  {
    const b = createTerminalStreamBuilder("pi");
    for (let i = 1; i <= 44; i += 1) {
      b.feedStderrLine(`line-${i}`);
    }
    const collected = [];
    let cursor = 3;
    let safety = 0;
    while (safety < 20) {
      safety += 1;
      const page = b.getSlice({ afterSeq: cursor, limit: 10 });
      assert.equal(page.reset, false);
      if (page.entries.length === 0) break;
      collected.push(...page.entries.map((e) => e.seq));
      cursor = page.next_seq;
      if (!page.has_more) break;
    }
    assert.equal(collected[0], 4);
    assert.equal(collected[collected.length - 1], 44);
    assert.equal(collected.length, 41);
  }

  // --- P3: Legacy sessions.json backup rename failure preserves original file & never re-imports ---
  {
    const migDir = path.join(tmpDir, "mig-runs");
    fs.mkdirSync(migDir, { recursive: true });
    const legacyPath = path.join(migDir, "sessions.json");
    const blockingBackupDir = path.join(migDir, "sessions.json.migrated");
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        sessions: [
          {
            agent: "pi",
            session_name: "legacy-keep",
            session_id: "legacy-keep",
            cwd: tmpDir,
            status: "completed",
          },
        ],
      }),
      "utf8"
    );
    // Block backup target path with a non-empty directory so renameSync fails.
    fs.mkdirSync(blockingBackupDir, { recursive: true });
    fs.writeFileSync(path.join(blockingBackupDir, "blocker.txt"), "x", "utf8");

    const store1 = new SessionStore(migDir);
    assert.ok(store1.get("pi", "legacy-keep"), "Legacy session should be imported");
    assert.equal(fs.existsSync(legacyPath), true, "Original sessions.json must be preserved when backup rename fails");
    store1.delete("pi", "legacy-keep");
    store1.close();

    const store2 = new SessionStore(migDir);
    assert.equal(store2.get("pi", "legacy-keep"), null, "Deleted migrated session must NOT be re-imported");
    store2.close();
  }

  const env = {
    CLI_AGENT_MCP_RUNS_DIR: tmpRuns,
    PI_LAUNCHER: mockPi,
    PI_NODE: process.execPath,
  };

  // --- P1-1: Ephemeral workers must NOT persist to SQLite or disk logs ---
  let ephemId;
  {
    const c1 = createMcpClient(env);
    try {
      await c1.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "ephem", version: "1.0.0" } });
      c1.notify("notifications/initialized");

      const ephem = await c1.callTool("start_worker", {
        agent: "pi",
        cwd: tmpDir,
        ephemeral: true,
        prompt: "SECRET_EPHEMERAL_DATA",
        wait_sec: 10,
      });
      assert.equal(ephem.isError, false, JSON.stringify(ephem.data));
      ephemId = ephem.data.worker_id;
      assert.equal(ephem.data.logs.jsonl, null);
      assert.equal(ephem.data.logs.stderr, null);
      assert.match(ephem.data.last_message, /SECRET_EPHEMERAL_DATA/);

      // Must NOT exist in SQLite or on disk as .jsonl
      const checkStore = new SessionStore(tmpRuns, { readOnly: true });
      assert.equal(checkStore.getWorker(ephemId), null);
      checkStore.close();
      assert.equal(fs.existsSync(path.join(tmpRuns, `${ephemId}.jsonl`)), false);
    } finally {
      await c1.close();
    }

    // After restart, ephemeral worker is completely gone
    const c2 = createMcpClient(env);
    try {
      await c2.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "ephem2", version: "1.0.0" } });
      c2.notify("notifications/initialized");
      const ghost = await c2.callTool("get_worker", { worker_id: ephemId });
      assert.equal(ghost.isError, true);
    } finally {
      await c2.close();
    }
  }

  // --- P1-2 (cross-instance stop/wait), P1-3 (cross-instance log rotation), P2-2 (disk stream finalize), P2-3 (historical worker resume) ---
  const clientA = createMcpClient(env);
  const clientB = createMcpClient(env);
  try {
    for (const c of [clientA, clientB]) {
      await c.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "cross", version: "1.0.0" } });
      c.notify("notifications/initialized");
    }

    // Instance A launches a long-running worker
    const longRun = await clientA.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "cross-long-task",
      prompt: "SLEEP_LONG",
      wait_sec: 0,
    });
    assert.equal(longRun.isError, false, JSON.stringify(longRun.data));
    const longId = longRun.data.worker_id;
    const longJsonl = path.join(tmpRuns, `${longId}.jsonl`);
    // Wait briefly for async WriteStream open + initial session event write.
    const deadline = Date.now() + 3000;
    while (!fs.existsSync(longJsonl) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(fs.existsSync(longJsonl), true);

    // P1-3: Create 31 NEWER managed log files and trigger a run on Instance B -> must NOT delete Instance A's older active log!
    const newerTime = new Date(Date.now() + 60_000);
    for (let i = 0; i < 31; i += 1) {
      const hex = i.toString(16).padStart(4, "0");
      const f = path.join(tmpRuns, `pi-20250101000000-${hex}.jsonl`);
      fs.writeFileSync(f, "{}\n", "utf8");
      fs.utimesSync(f, newerTime, newerTime);
    }
    const rotTrigger = await clientB.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "rotation-trigger",
      prompt: "ROTATE_NOW",
      wait_sec: 10,
    });
    assert.equal(rotTrigger.isError, false);
    assert.equal(fs.existsSync(longJsonl), true, "Instance B log rotation must NOT delete Instance A's running worker log");

    // P1-2: Instance B stops Instance A's running worker and waits for it via SQLite
    const stopRes = await clientB.callTool("stop_worker", { worker_id: longId });
    assert.equal(stopRes.isError, false, JSON.stringify(stopRes.data));
    assert.equal(stopRes.data.cross_instance, true);
    assert.equal(stopRes.data.status, "stopping");

    const waitRes = await clientB.callTool("wait_worker", {
      worker_ids: [longId],
      mode: "all",
      wait_sec: 10,
    });
    assert.equal(waitRes.isError, false, JSON.stringify(waitRes.data));
    assert.equal(waitRes.data.all_finished, true);
    assert.equal(waitRes.data.workers[0].status, "stopped");

    // P2-2: Crash mid-tool on Instance A -> Instance B disk stream must finalize cleanly (0 active tools + ended marker)
    const crashRun = await clientA.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "crash-mid-tool",
      prompt: "CRASH_MID_TOOL",
      wait_sec: 10,
    });
    assert.equal(crashRun.data.status, "failed");
    const streamB = await clientB.callTool("_monitor_stream", {
      worker_id: crashRun.data.worker_id,
      after_seq: 0,
      limit: 100,
    });
    assert.equal(streamB.isError, false);
    assert.equal(streamB.structuredContent.live_stream.active_tools.length, 0);
    assert.ok(streamB.structuredContent.entries.some((e) => e.kind === "warn" && String(e.title || "").includes("进程结束")));

    // P2-3: Resuming an older historical worker after new_session must NOT overwrite current named session binding
    const w1 = await clientA.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "rebind-seed",
      model: "m1",
      prompt: "SEED_V1",
      wait_sec: 10,
    });
    assert.equal(w1.data.status, "completed");

    const w2 = await clientA.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "rebind-seed",
      new_session: true,
      model: "m2",
      prompt: "SEED_V2",
      wait_sec: 10,
    });
    assert.equal(w2.data.status, "completed");
    assert.notEqual(w2.data.session_id, w1.data.session_id);

    const histResume = await clientA.callTool("resume_worker", {
      worker_id: w1.data.worker_id,
      prompt: "HIST_BRANCH",
      wait_sec: 10,
    });
    assert.equal(histResume.isError, false, JSON.stringify(histResume.data));
    assert.equal(histResume.data.session_id, w1.data.session_id);
    assert.equal(histResume.data.detached_from_session_name, "rebind-seed");

    const sessionsAfter = await clientA.callTool("list_sessions", { agent: "pi" });
    const seedSess = sessionsAfter.data.sessions.find((s) => s.session_name === "rebind-seed");
    assert.equal(seedSess.session_id, w2.data.session_id, "Named session must keep its new_session binding");
    assert.equal(seedSess.model, "m2", "Named session must keep its new_session model");

    // Combined historical worker_id + session_name MUST be rejected rather than overwriting rebind-seed
    const conflictBoth = await clientA.callTool("resume_worker", {
      worker_id: w1.data.worker_id,
      session_name: "rebind-seed",
      prompt: "SHOULD_REJECT",
      wait_sec: 5,
    });
    assert.equal(conflictBoth.isError, true);
    assert.match(conflictBoth.data.error, /Conflicting parameters/);

    // Failed new_session (session_id=null) followed by resuming old worker_id must NOT restore old binding
    const failedNew = await clientA.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "rebind-seed",
      new_session: true,
      prompt: "CRASH_MID_TOOL",
      wait_sec: 10,
    });
    assert.equal(failedNew.data.status, "failed");
    // Simulate a failed new_session with null session_id directly via a crash-before-session mock
    const crashBeforeSess = path.join(tmpDir, "crash-before-sess.js");
    fs.writeFileSync(crashBeforeSess, "process.exit(1);\n", "utf8");
    const cFail = createMcpClient({ CLI_AGENT_MCP_RUNS_DIR: tmpRuns, PI_LAUNCHER: crashBeforeSess, PI_NODE: process.execPath });
    try {
      await cFail.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "cfail", version: "1.0.0" } });
      cFail.notify("notifications/initialized");
      const nullSessRun = await cFail.callTool("start_worker", {
        agent: "pi",
        cwd: tmpDir,
        session_name: "rebind-seed",
        new_session: true,
        prompt: "FAIL_BEFORE_ID",
        wait_sec: 10,
      });
      assert.equal(nullSessRun.data.status, "failed");
    } finally {
      await cFail.close();
    }
    const histAfterFailedNew = await clientA.callTool("resume_worker", {
      worker_id: w1.data.worker_id,
      prompt: "HIST_AFTER_FAIL",
      wait_sec: 10,
    });
    assert.equal(histAfterFailedNew.isError, false);
    assert.equal(histAfterFailedNew.data.detached_from_session_name, "rebind-seed");
    const afterFailedNewList = await clientA.callTool("list_sessions", { agent: "pi" });
    const failedSeed = afterFailedNewList.data.sessions.find((s) => s.session_name === "rebind-seed");
    assert.equal(failedSeed.session_id, null, "Resuming old worker must NOT restore failed new_session binding");

    // Deleted session followed by resuming old worker_id must NOT resurrect the deleted named session
    const delRes = await clientA.callTool("delete_session", { agent: "pi", session_name: "rebind-seed" });
    assert.equal(delRes.isError, false);
    const histAfterDelete = await clientA.callTool("resume_worker", {
      worker_id: w1.data.worker_id,
      prompt: "HIST_AFTER_DELETE",
      wait_sec: 10,
    });
    assert.equal(histAfterDelete.isError, false);
    assert.equal(histAfterDelete.data.detached_from_session_name, "rebind-seed");
    const afterDeleteList = await clientA.callTool("list_sessions", { agent: "pi" });
    assert.equal(
      afterDeleteList.data.sessions.find((s) => s.session_name === "rebind-seed"),
      undefined,
      "Resuming old worker must NOT resurrect deleted named session"
    );

    // Mismatched cwd on resume_worker (both via session_name and via worker_id) MUST be rejected
    const otherDir = path.join(tmpDir, "other-cwd");
    fs.mkdirSync(otherDir, { recursive: true });
    const cwdSessStart = await clientA.callTool("start_worker", {
      agent: "pi",
      cwd: tmpDir,
      session_name: "cwd-strict-sess",
      prompt: "CWD_A",
      wait_sec: 10,
    });
    assert.equal(cwdSessStart.isError, false);

    const badResumeByName = await clientA.callTool("resume_worker", {
      session_name: "cwd-strict-sess",
      cwd: otherDir,
      prompt: "CWD_B",
      wait_sec: 5,
    });
    assert.equal(badResumeByName.isError, true);
    assert.match(badResumeByName.data.error, /mismatched cwd/);

    const badResumeByWorker = await clientA.callTool("resume_worker", {
      worker_id: cwdSessStart.data.worker_id,
      cwd: otherDir,
      prompt: "CWD_B",
      wait_sec: 5,
    });
    assert.equal(badResumeByWorker.isError, true);
    assert.match(badResumeByWorker.data.error, /mismatched cwd/);

    const cwdAfter = await clientA.callTool("list_sessions", { agent: "pi" });
    const cwdRec = cwdAfter.data.sessions.find((s) => s.session_name === "cwd-strict-sess");
    assert.equal(cwdRec.cwd, tmpDir, "Stored cwd must remain unchanged after rejected resume_worker");

    // 10. P1 regression: Delete session in instance B + recreate same name in another cwd;
    // resuming instance A's historical worker_id must NOT overwrite the recreated session (both ASCII and CJK names).
    const altDir = path.join(tmpDir, "alternate-project");
    fs.mkdirSync(altDir, { recursive: true });
    for (const delName of ["reuse-delete-recreate", "重建隔离会话"]) {
      const origRun = await clientA.callTool("start_worker", {
        agent: "pi",
        cwd: tmpDir,
        session_name: delName,
        model: "m1",
        tools: "read",
        prompt: "orig",
        wait_sec: 15,
      });
      assert.equal(origRun.isError, false, JSON.stringify(origRun.data));

      const delRes = await clientB.callTool("delete_session", { agent: "pi", session_name: delName });
      assert.equal(delRes.isError, false, JSON.stringify(delRes.data));

      const recreated = await clientB.callTool("start_worker", {
        agent: "pi",
        cwd: altDir,
        session_name: delName,
        model: "m2",
        tools: "read,grep",
        prompt: "recreated",
        wait_sec: 15,
      });
      assert.equal(recreated.isError, false, JSON.stringify(recreated.data));
      assert.notEqual(
        recreated.data.session_id,
        origRun.data.session_id,
        `Recreated Pi session "${delName}" must get a distinct session_id`
      );

      // Explicit old worker_id + recreated session_name must be rejected.
      const conflictAfterRecreate = await clientA.callTool("resume_worker", {
        worker_id: origRun.data.worker_id,
        session_name: delName,
        prompt: "should-reject",
        wait_sec: 10,
      });
      assert.equal(conflictAfterRecreate.isError, true, "Old worker_id + recreated session_name must be rejected");

      // Resuming old worker_id alone must detach without overwriting recreated binding.
      const detachedAfterRecreate = await clientA.callTool("resume_worker", {
        worker_id: origRun.data.worker_id,
        prompt: "detached-old-run",
        wait_sec: 15,
      });
      assert.equal(detachedAfterRecreate.isError, false, JSON.stringify(detachedAfterRecreate.data));
      assert.equal(detachedAfterRecreate.data.detached_from_session_name, delName);

      // Verify SQLite state remains intact (altDir, m2, read,grep, new session_id).
      const checkSess = await clientB.callTool("list_sessions", { agent: "pi" });
      const rec = checkSess.data.sessions.find((s) => s.session_name === delName);
      assert.ok(rec, `Recreated session "${delName}" must exist`);
      assert.equal(rec.cwd, altDir);
      assert.equal(rec.model, "m2");
      assert.equal(rec.tools, "read,grep");
      assert.equal(rec.session_id, recreated.data.session_id);
    }
  } finally {
    await Promise.all([clientA.close(), clientB.close()]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Antigravity (agy) adapter: stream-json parsing, named session continuity, permission_mode inheritance, and terminal stream", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-mcp-agy-"));
  const tmpRuns = path.join(tmpDir, "runs");
  const mockAgyScript = path.join(tmpDir, "mock-agy.mjs");
  fs.writeFileSync(
    mockAgyScript,
    `
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("1.6.6-mock");
  process.exit(0);
}
const convIdx = args.indexOf("--conversation");
const convId = convIdx !== -1 ? args[convIdx + 1] : "agy-conv-1111-2222";
const modeIdx = args.indexOf("--mode");
const permMode = modeIdx !== -1 ? args[modeIdx + 1] : "default";
const pIdx = args.indexOf("-p");
const prompt = pIdx !== -1 ? args[pIdx + 1] : "";
const leakedEnv = Boolean(process.env.ANTIGRAVITY_CONVERSATION_ID);

console.log(JSON.stringify({ event: "init", conversation_id: convId, init: { cwd: process.cwd(), permission_mode: permMode } }));
console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_index: 0, state: "DONE", step_type: "user_input" } }));
console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "README.md" } } } }));
console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_index: 1, state: "DONE", step_type: "tool", tool_name: "read_file", duration_seconds: 0.12, tool_info: { name: "read_file", parameters: { Path: "README.md" }, output: "ok" } } }));
const reply = JSON.stringify({ convId, permMode, prompt, leakedEnv });
console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_index: 2, state: "ACTIVE", step_type: "agent_response", text_delta: reply } }));
console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_index: 2, state: "DONE", step_type: "agent_response", duration_seconds: 0.4, usage: { input_tokens: 100, output_tokens: 25, total_tokens: 125 } } }));
console.log(JSON.stringify({ event: "result", result: { conversation_id: convId, status: "SUCCESS", response: reply, num_turns: 1, usage: { input_tokens: 100, output_tokens: 25, total_tokens: 125 } } }));
`,
    "utf8"
  );

  const mockAgyBin =
    process.platform === "win32" ? path.join(tmpDir, "mock-agy.cmd") : path.join(tmpDir, "mock-agy.sh");
  if (process.platform === "win32") {
    fs.writeFileSync(mockAgyBin, `@echo off\r\n"${process.execPath}" "${mockAgyScript}" %*\r\n`, "utf8");
  } else {
    fs.writeFileSync(mockAgyBin, `#!/bin/sh\nexec "${process.execPath}" "${mockAgyScript}" "$@"\n`, "utf8");
    fs.chmodSync(mockAgyBin, 0o755);
  }

  const client = createMcpClient({
    CLI_AGENT_MCP_RUNS_DIR: tmpRuns,
    AGY_BIN: mockAgyBin,
    ANTIGRAVITY_CONVERSATION_ID: "parent-conv-should-not-leak",
  });
  try {
    await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "agy-test", version: "1.0.0" },
    });
    client.notify("notifications/initialized");

    const agents = await client.callTool("list_agents");
    assert.equal(agents.data.agy.available, true);
    assert.match(String(agents.data.agy.version || ""), /1\.6\.6-mock/);

    const r1 = await client.callTool("start_worker", {
      agent: "agy",
      cwd: tmpDir,
      session_name: "cross-host-agy-task",
      permission_mode: "auto",
      effort: "low",
      prompt: "turn one",
      wait_sec: 15,
    });
    assert.equal(r1.isError, false, JSON.stringify(r1.data));
    assert.equal(r1.data.status, "completed");
    assert.equal(r1.data.session_id, "agy-conv-1111-2222");
    assert.equal(r1.data.cli_commands.resume_interactive, "agy --conversation agy-conv-1111-2222");
    const parsed1 = JSON.parse(r1.data.last_message);
    assert.equal(parsed1.permMode, "auto");
    assert.equal(parsed1.leakedEnv, false, "Parent ANTIGRAVITY_CONVERSATION_ID must not leak into agy child");

    // Second start_worker with same session_name reuses conversation_id and inherits permission_mode!
    const r2 = await client.callTool("start_worker", {
      agent: "agy",
      cwd: tmpDir,
      session_name: "cross-host-agy-task",
      prompt: "turn two",
      wait_sec: 15,
    });
    assert.equal(r2.isError, false, JSON.stringify(r2.data));
    assert.equal(r2.data.reused_session, true);
    assert.equal(r2.data.session_id, "agy-conv-1111-2222");
    const parsed2 = JSON.parse(r2.data.last_message);
    assert.equal(parsed2.convId, "agy-conv-1111-2222");
    assert.equal(parsed2.permMode, "auto");

    // list_sessions must expose permission_mode, and _monitor_stream command_line must show --mode auto.
    const agySessions = await client.callTool("list_sessions", { agent: "agy" });
    assert.equal(agySessions.isError, false);
    const agyRec = agySessions.data.sessions.find((s) => s.session_name === "cross-host-agy-task");
    assert.equal(agyRec?.permission_mode, "auto", `Expected permission_mode in list_sessions: ${JSON.stringify(agyRec)}`);

    // Terminal stream renders agy init, tool, assistant, and turn_done entries cleanly.
    const streamRes = await client.callTool("_monitor_stream", {
      worker_id: r1.data.worker_id,
      after_seq: 0,
      limit: 50,
    });
    assert.equal(streamRes.isError, false);
    assert.match(
      streamRes.structuredContent.command_line || "",
      /--mode auto/,
      `Expected --mode auto in command_line: ${streamRes.structuredContent.command_line}`
    );
    const kinds = streamRes.structuredContent.entries.map((e) => e.kind);
    assert.ok(kinds.includes("system"), `Expected system entry, got ${JSON.stringify(kinds)}`);
    assert.ok(kinds.includes("tool_start"), `Expected tool_start entry, got ${JSON.stringify(kinds)}`);
    assert.ok(kinds.includes("tool_done"), `Expected tool_done entry, got ${JSON.stringify(kinds)}`);
    assert.ok(kinds.includes("assistant"), `Expected assistant entry, got ${JSON.stringify(kinds)}`);

    if (process.platform === "win32") {
      const shellDry = await client.callTool("_monitor_open_shell", {
        worker_id: r1.data.worker_id,
        mode: "resume",
        dry_run: true,
      });
      assert.equal(shellDry.isError, false);
      assert.equal(shellDry.structuredContent.human_command, "agy --conversation agy-conv-1111-2222");
    }

    // P3 regression: changing permission_mode across turns must preserve each historical worker's own
    // permission_mode across restarts / cross-instance queries (never retroactively overwritten by latest session config).
    const r3 = await client.callTool("start_worker", {
      agent: "agy",
      cwd: tmpDir,
      session_name: "cross-host-agy-task",
      permission_mode: "plan",
      prompt: "turn three plan",
      wait_sec: 15,
    });
    assert.equal(r3.isError, false, JSON.stringify(r3.data));
    const r4 = await client.callTool("start_worker", {
      agent: "agy",
      cwd: tmpDir,
      session_name: "cross-host-agy-task",
      permission_mode: "accept-edits",
      prompt: "turn four accept-edits",
      wait_sec: 15,
    });
    assert.equal(r4.isError, false, JSON.stringify(r4.data));

    // Query historical workers from a separate MCP instance (SQLite-backed cross-instance / post-restart path).
    const reader = createMcpClient({ CLI_AGENT_MCP_RUNS_DIR: tmpRuns, AGY_BIN: mockAgyBin });
    try {
      await reader.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "agy-reader", version: "1.0.0" },
      });
      reader.notify("notifications/initialized");

      for (const [wid, expectedMode] of [
        [r1.data.worker_id, "auto"],
        [r3.data.worker_id, "plan"],
        [r4.data.worker_id, "accept-edits"],
      ]) {
        const wInfo = await reader.callTool("get_worker", { worker_id: wid });
        assert.equal(wInfo.isError, false);
        assert.equal(wInfo.data.permission_mode, expectedMode);
        const st = await reader.callTool("_monitor_stream", { worker_id: wid, after_seq: 0, limit: 50 });
        assert.equal(st.isError, false);
        assert.match(
          st.structuredContent.command_line || "",
          new RegExp(`--mode ${expectedMode}\\b`),
          `Historical worker ${wid} should keep --mode ${expectedMode}, got: ${st.structuredContent.command_line}`
        );
      }
    } finally {
      await reader.close();
    }
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Embedded Local Web Monitor enforces token & origin security and serves monitor UI + API for any MCP host", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-mcp-web-"));
  const tmpRuns = path.join(tmpDir, "runs");
  const client = createMcpClient({ CLI_AGENT_MCP_RUNS_DIR: tmpRuns });
  try {
    await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "codex-desktop-sim", version: "1.0.0" },
    });
    client.notify("notifications/initialized");

    const mon = await client.callTool("open_monitor", { start_web: true });
    assert.equal(mon.isError, false, JSON.stringify(mon.data));
    const webUrl = mon.structuredContent?.web_url;
    assert.ok(webUrl && /^http:\/\/127\.0\.0\.1:\d+\/\?token=[a-f0-9]{32}$/.test(webUrl), `Unexpected web_url: ${webUrl}`);
    assert.ok(Array.isArray(mon.structuredContent?.agent_catalog));
    const catalogIds = mon.structuredContent.agent_catalog.map((a) => a.id);
    assert.deepEqual(catalogIds, ["codex", "pi", "agy"]);

    const parsedUrl = new URL(webUrl);
    const token = parsedUrl.searchParams.get("token");
    const baseUrl = parsedUrl.origin;

    // 1. Missing/invalid token on HTML and API must return 401.
    const unauthHtml = await fetch(`${baseUrl}/`);
    assert.equal(unauthHtml.status, 401);
    const unauthApi = await fetch(`${baseUrl}/api/tool`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "_monitor_snapshot", arguments: {} }),
    });
    assert.equal(unauthApi.status, 401);

    // 2. Cross-origin POST must be rejected with 403.
    const badOrigin = await fetch(`${baseUrl}/api/tool`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Monitor-Token": token,
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ name: "_monitor_snapshot", arguments: {} }),
    });
    assert.equal(badOrigin.status, 403);

    // 3. Disallowed tool (e.g., start_worker) must be rejected with 403.
    const badTool = await fetch(`${baseUrl}/api/tool`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Monitor-Token": token,
      },
      body: JSON.stringify({ name: "start_worker", arguments: { agent: "pi", cwd: tmpDir } }),
    });
    assert.equal(badTool.status, 403);

    // 4. Valid token serves the exact single-file monitor.html bundle and sets port-scoped HttpOnly SameSite=Strict cookie.
    const okHtml = await fetch(webUrl);
    assert.equal(okHtml.status, 200);
    const setCookie = okHtml.headers.get("set-cookie") || "";
    const expectedCookieName = `cli_agent_monitor_token_${parsedUrl.port}`;
    assert.ok(setCookie.startsWith(`${expectedCookieName}=`), `Expected port-scoped cookie ${expectedCookieName}, got: ${setCookie}`);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const cookiePair = setCookie.split(";")[0];
    const htmlBody = await okHtml.text();
    assert.match(htmlBody, /CLI Agent 监控/);
    assert.match(htmlBody, /X-Monitor-Token/);
    assert.match(htmlBody, /cli-agent-monitor-token/);

    // 4b. Simulated F5 refresh (`GET /` without ?token) succeeds using the issued session cookie.
    const refreshHtml = await fetch(`${baseUrl}/`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(refreshHtml.status, 200);

    // 4c. Invalid cookie must still be rejected with 401.
    const badCookieHtml = await fetch(`${baseUrl}/`, {
      headers: { Cookie: `${expectedCookieName}=wrongtoken` },
    });
    assert.equal(badCookieHtml.status, 401);

    // 4d. Multi-instance Web Monitor cookie isolation: opening a second instance on another port
    // uses a distinct cookie name so both pages refresh cleanly in the same browser jar.
    const client2 = createMcpClient({ CLI_AGENT_MCP_RUNS_DIR: tmpRuns });
    try {
      await client2.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "codex-desktop-sim-2", version: "1.0.0" },
      });
      client2.notify("notifications/initialized");
      const mon2 = await client2.callTool("open_monitor", { start_web: true });
      assert.equal(mon2.isError, false);
      const webUrl2 = mon2.structuredContent?.web_url;
      const parsedUrl2 = new URL(webUrl2);
      assert.notEqual(parsedUrl2.port, parsedUrl.port);

      const okHtml2 = await fetch(webUrl2);
      assert.equal(okHtml2.status, 200);
      const setCookie2 = okHtml2.headers.get("set-cookie") || "";
      const expectedCookieName2 = `cli_agent_monitor_token_${parsedUrl2.port}`;
      assert.ok(setCookie2.startsWith(`${expectedCookieName2}=`), `Expected port-scoped cookie ${expectedCookieName2}, got: ${setCookie2}`);
      const cookiePair2 = setCookie2.split(";")[0];

      // Browser sends both cookies for 127.0.0.1; both instances must authenticate independently.
      const combinedJar = `${cookiePair}; ${cookiePair2}`;
      const refreshA = await fetch(`${baseUrl}/`, { headers: { Cookie: combinedJar } });
      const refreshB = await fetch(`${parsedUrl2.origin}/`, { headers: { Cookie: combinedJar } });
      assert.equal(refreshA.status, 200, "Instance A refresh must stay 200 after opening Instance B");
      assert.equal(refreshB.status, 200, "Instance B refresh must stay 200 alongside Instance A");
    } finally {
      await client2.close();
    }

    // 5. Valid token (and cookie-only auth) calls _monitor_snapshot over HTTP and returns unified snapshot + agent_catalog.
    const okApi = await fetch(`${baseUrl}/api/tool`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Monitor-Token": token,
        Origin: baseUrl,
      },
      body: JSON.stringify({ name: "_monitor_snapshot", arguments: {} }),
    });
    assert.equal(okApi.status, 200);
    const payload = await okApi.json();
    assert.equal(payload.isError, false);
    assert.equal(payload.structuredContent.summary.running_workers, 0);
    assert.ok(payload.structuredContent.agent_catalog.some((a) => a.id === "agy"));

    const cookieApi = await fetch(`${baseUrl}/api/tool`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookiePair,
        Origin: baseUrl,
      },
      body: JSON.stringify({ name: "_monitor_snapshot", arguments: {} }),
    });
    assert.equal(cookieApi.status, 200);
    const cookiePayload = await cookieApi.json();
    assert.equal(cookiePayload.isError, false);

    // 6. Oversized body (> 128 KB) returns clean 413 Payload Too Large instead of resetting the socket.
    const bigBody = JSON.stringify({
      name: "_monitor_snapshot",
      arguments: { session_name: "x".repeat(140 * 1024) },
    });
    const tooLargeRes = await fetch(`${baseUrl}/api/tool`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Monitor-Token": token,
        Origin: baseUrl,
      },
      body: bigBody,
    });
    assert.equal(tooLargeRes.status, 413);
    const tooLargeJson = await tooLargeRes.json();
    assert.equal(tooLargeJson.isError, true);
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test(
  "Live E2E: run Codex named session start + auto-reuse via start_worker + native sync",
  { skip: process.env.RUN_LIVE_E2E !== "1" },
  async () => {
    const tmpRuns = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-mcp-e2e-"));
    const cwd = path.resolve(__dirname, "..");
    const client = createMcpClient({
      CLI_AGENT_MCP_RUNS_DIR: tmpRuns,
      CLI_AGENT_MCP_SKIP_NATIVE_SYNC: "0",
    });
    try {
      await client.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "e2e-test", version: "1.0.0" },
      });
      client.notify("notifications/initialized");

      const codexStart = await client.callTool("start_worker", {
        agent: "codex",
        cwd,
        session_name: "e2e-codex-named-session",
        sandbox: "read-only",
        effort: "low",
        prompt: "Remember the secret token ALPHA-42 and reply with exactly: CODEX_OK",
        wait_sec: 60,
      });

      assert.equal(codexStart.isError, false, JSON.stringify(codexStart.data));
      assert.equal(codexStart.data.status, "completed", JSON.stringify(codexStart.data));
      assert.match(codexStart.data.last_message, /CODEX_OK/);
      assert.ok(codexStart.data.session_id, "Codex thread_id should be captured");

      // Calling start_worker again with the SAME session_name automatically continues the same thread!
      const codexAutoReuse = await client.callTool("start_worker", {
        agent: "codex",
        cwd,
        session_name: "e2e-codex-named-session",
        prompt: "What was the secret token? Reply with only the token.",
        wait_sec: 60,
      });

      assert.equal(codexAutoReuse.isError, false, JSON.stringify(codexAutoReuse.data));
      assert.equal(codexAutoReuse.data.status, "completed", JSON.stringify(codexAutoReuse.data));
      assert.equal(codexAutoReuse.data.reused_session, true);
      assert.equal(codexAutoReuse.data.session_id, codexStart.data.session_id);
      assert.match(codexAutoReuse.data.last_message, /ALPHA-42/);
    } finally {
      await client.close();
      fs.rmSync(tmpRuns, { recursive: true, force: true });
    }
  }
);
