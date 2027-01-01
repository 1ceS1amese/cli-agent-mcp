#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspectAgents } from "./runtime.mjs";
import { createLfLineSplitter } from "./parsers.mjs";
import { WorkerManager } from "./worker-manager.mjs";
import { validateSessionName } from "./session-store.mjs";
import { listAgentIds } from "./adapters/registry.mjs";
import { WebMonitorServer, openUrlInBrowser } from "./web-monitor.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const RUNS_DIR = process.env.CLI_AGENT_MCP_RUNS_DIR || path.join(PROJECT_ROOT, "runs");

const APP_URI = "ui://cli-agent/monitor.html";
const APP_MIME_TYPE = "text/html;profile=mcp-app";

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

const SERVER_INFO = {
  name: "cli-agent-mcp",
  version: "0.5.1",
};

const AGENT_IDS = listAgentIds();

const SERVER_INSTRUCTIONS =
  "Orchestrate and monitor local CLI agents (`codex` for Codex CLI, `pi` for Pi CLI, `agy` for Antigravity CLI) with persistent named sessions across any MCP host (Antigravity, Codex Desktop, Claude Desktop, Cursor, Windsurf). " +
  "CRITICAL NAMING RULE: Whenever starting persistent work (`ephemeral !== true`), you MUST provide an independent, descriptive `session_name` derived from the user's design requirement or feature/module (e.g. 'auth-token-refactor', 'ui-theme-system', 'fix-524-timeout') so the user can recognize and take over the session directly in Codex CLI (`codex resume`), Pi CLI (`pi --resume`), or Antigravity CLI (`agy --conversation <id>`). " +
  "SESSION CONTINUITY: Calling `start_worker` or `resume_worker` again with the same `(agent, session_name)` automatically continues the SAME underlying CLI session (persisted in SQLite across MCP restarts) rather than spawning an orphaned new session. Do NOT invent a new `session_name` for follow-up fixes on the same requirement. " +
  "VISIBILITY: Call `open_monitor` to open the live terminal stream monitor in MCP Apps–capable hosts (Antigravity, Codex Desktop, Claude Desktop), pass `open_browser: true` / `start_web: true` for a local loopback Web Monitor URL in any browser, or run `cli-agent-watch` / `cli-agent-web --open` in a terminal.";

const SAFE_EFFORT_RE = /^[a-zA-Z0-9_-]{1,24}$/;
const SAFE_MODEL_RE = /^[A-Za-z0-9._:/@+-]{1,128}$/;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_REVIEW_BASE_RE = /^[A-Za-z0-9._/@~-]{1,128}$/;
const SAFE_TOOLS_RE = /^[A-Za-z0-9_,*+-]{1,256}$/;

const MONITOR_PANE_META = {
  ui: { resourceUri: APP_URI },
  "openai/outputTemplate": APP_URI,
  "openai/widgetAccessible": true,
  "openai/resultCanProduceWidget": true,
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "CLI Agent 监控", hideFloatingComposer: true },
      { type: "global", title: "CLI Agent 监控" },
    ],
  },
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

const TOOLS = [
  {
    name: "list_agents",
    description:
      "Check local CLI agent availability (`codex`, `pi`, `agy` / Antigravity), resolved executable paths, versions, and supported capabilities.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "start_worker",
    description:
      "Launch or continue a local CLI agent worker (`codex`, `pi`, or `agy` / Antigravity) in an absolute working directory. " +
      "IMPORTANT: For all non-ephemeral work, you MUST assign an independent `session_name` derived from the design requirement (e.g. 'auth-token-refactor', 'ui-theme-system') for user identification. " +
      "Calling start_worker again with the same `(agent, session_name)` automatically continues that exact persisted session instead of creating a new one (unless `new_session: true`).",
    inputSchema: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          enum: AGENT_IDS,
          description: "Which CLI agent adapter to run (`codex`, `pi`, or `agy`).",
        },
        cwd: {
          type: "string",
          description: "Absolute path to an existing working directory for this worker.",
        },
        session_name: {
          type: "string",
          description:
            "Independent human-readable session name derived from the design requirement (2..80 chars, e.g. 'deckterm-ssh-core' or 'DeckTerm-终端核心'). Required unless ephemeral=true. Reusing the same name continues the exact same Codex/Pi session and syncs the name to Codex/Pi CLI for manual inspection.",
        },
        new_session: {
          type: "boolean",
          description:
            "Force starting a brand new underlying session even if session_name already exists (rebinds session_name to the new session).",
        },
        prompt: {
          type: "string",
          description: "Task instructions for the worker. Optional only when agent='codex' and review=true.",
        },
        label: {
          type: "string",
          description: "Short optional step tag (e.g. 'phase-1-core', 'bugfix-pass').",
        },
        model: {
          type: "string",
          description: "Optional model override (Codex -m / Pi --model).",
        },
        effort: {
          type: "string",
          description: "Optional reasoning/thinking level (e.g. low, medium, high, xhigh).",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          description: "Codex (-s) or Antigravity (read-only enables --sandbox) sandbox policy.",
        },
        permission_mode: {
          type: "string",
          enum: ["accept-edits", "auto", "plan"],
          description: "Antigravity (`agy`) only: execution permission mode (--mode).",
        },
        tools: {
          type: "string",
          description: "Pi only: comma-separated tool allowlist (e.g. 'read,grep,find,ls' for read-only).",
        },
        review: {
          type: "boolean",
          description: "Codex only: run `codex exec review` instead of `codex exec`.",
        },
        review_uncommitted: {
          type: "boolean",
          description: "Codex review only: review uncommitted git changes.",
        },
        review_base: {
          type: "string",
          description: "Codex review only: review diff against base branch/ref.",
        },
        skip_git_repo_check: {
          type: "boolean",
          description: "Codex only: allow running outside a Git repo (default true).",
        },
        ephemeral: {
          type: "boolean",
          description: "Do not persist session history (skips session_name requirement and disables resume).",
        },
        no_mcp: {
          type: "boolean",
          description: "Pi only: disable Pi's external MCP servers for faster startup.",
        },
        no_extensions: {
          type: "boolean",
          description: "Pi only: disable Pi extensions for faster startup.",
        },
        timeout_sec: {
          type: "number",
          description: "Hard wall-clock timeout in seconds (10..3600, default 900).",
        },
        wait_sec: {
          type: "number",
          description: "Seconds to wait before returning (0..120, default 0 for immediate async return).",
        },
      },
      required: ["agent", "cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "resume_worker",
    description:
      "Send follow-up instructions or bug-fix feedback to a persisted named session (`session_name`, works across restarts) or a finished in-memory worker (`worker_id`), continuing the same Codex/Pi session and inheriting its original tool/sandbox restrictions.",
    inputSchema: {
      type: "object",
      properties: {
        session_name: {
          type: "string",
          description: "Persisted requirement-based session_name to continue (preferred; survives MCP server restarts).",
        },
        worker_id: {
          type: "string",
          description: "Previous worker_id to continue (inherits agent, session_name, session_id, cwd, model, effort, sandbox, tools, no_mcp, no_extensions).",
        },
        prompt: {
          type: "string",
          description: "Follow-up prompt or correction instructions.",
        },
        agent: {
          type: "string",
          enum: AGENT_IDS,
          description: "Required when session_id is passed directly or when the same session_name exists on multiple agents.",
        },
        session_id: {
          type: "string",
          description: "Explicit Codex thread_id or Pi session id (for direct resume without session_name/worker_id; must match if combined with them).",
        },
        cwd: {
          type: "string",
          description: "Absolute working directory (required for direct session_id resume; must match stored cwd when resuming a named session or worker_id).",
        },
        label: {
          type: "string",
          description: "Optional label override.",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        effort: {
          type: "string",
          description: "Optional reasoning/thinking effort override.",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          description: "Codex or Antigravity: optional sandbox policy override.",
        },
        permission_mode: {
          type: "string",
          enum: ["accept-edits", "auto", "plan"],
          description: "Antigravity (`agy`) only: optional --mode override.",
        },
        tools: {
          type: "string",
          description: "Pi only: optional tool allowlist override.",
        },
        no_mcp: {
          type: "boolean",
          description: "Pi only: optional --no-mcp override.",
        },
        no_extensions: {
          type: "boolean",
          description: "Pi only: optional --no-extensions override.",
        },
        skip_git_repo_check: {
          type: "boolean",
          description: "Codex only: optional --skip-git-repo-check override.",
        },
        timeout_sec: {
          type: "number",
          description: "Hard wall-clock timeout in seconds (10..3600, default 900).",
        },
        wait_sec: {
          type: "number",
          description: "Seconds to wait before returning (0..120, default 0).",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "get_worker",
    description:
      "Inspect a worker's live or final status, session_name, session_id, active tool call, recent tool timeline, assistant output, token usage, stderr tail, CLI takeover commands, and log paths.",
    inputSchema: {
      type: "object",
      properties: {
        worker_id: {
          type: "string",
          description: "Worker ID returned by start_worker or resume_worker.",
        },
        include_events: {
          type: "number",
          description: "Number of recent timeline events to include (0..100, default 15).",
        },
        max_message_chars: {
          type: "number",
          description: "Max characters of last_message to return (200..30000, default 4000).",
        },
      },
      required: ["worker_id"],
      additionalProperties: false,
    },
  },
  {
    name: "wait_worker",
    description:
      "Block until one or all specified workers reach a terminal state (completed/failed/stopped/timed_out) or wait_sec elapses.",
    inputSchema: {
      type: "object",
      properties: {
        worker_ids: {
          type: "array",
          items: { type: "string" },
          description: "Array of worker_ids to wait on (use a 1-element array for a single worker).",
        },
        mode: {
          type: "string",
          enum: ["any", "all"],
          description: "'any' returns when the first worker finishes; 'all' waits for every worker (default 'any').",
        },
        wait_sec: {
          type: "number",
          description: "Maximum seconds to wait (1..120, default 30).",
        },
      },
      required: ["worker_ids"],
      additionalProperties: false,
    },
  },
  {
    name: "list_workers",
    description:
      "List running and recent Codex/Pi workers with concise summaries (session_name, status, elapsed time, active tool, session_id, CLI resume commands).",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["running", "completed", "failed", "stopped", "timed_out"],
          description: "Optional status filter.",
        },
        agent: {
          type: "string",
          enum: AGENT_IDS,
          description: "Optional agent filter.",
        },
        session_name: {
          type: "string",
          description: "Optional named session filter.",
        },
        limit: {
          type: "number",
          description: "Maximum workers to return (1..100, default 20).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_sessions",
    description:
      "List persisted named Codex/Pi sessions across restarts, including session_name, underlying session_id, run count, live status, last message preview, and direct CLI commands (`codex resume` / `pi --session`) for manual inspection.",
    inputSchema: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          enum: AGENT_IDS,
          description: "Optional agent filter.",
        },
        status: {
          type: "string",
          enum: ["running", "completed", "failed", "stopped", "timed_out"],
          description: "Optional status filter.",
        },
        cwd: {
          type: "string",
          description: "Optional absolute working directory filter.",
        },
        limit: {
          type: "number",
          description: "Maximum sessions to return (1..200, default 50).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "delete_session",
    description:
      "Unbind a named session from the MCP registry (does NOT delete underlying Codex/Pi transcript files on disk).",
    inputSchema: {
      type: "object",
      properties: {
        session_name: {
          type: "string",
          description: "The session_name to unbind.",
        },
        agent: {
          type: "string",
          enum: AGENT_IDS,
          description: "Required only if both codex and pi have a session with this name.",
        },
      },
      required: ["session_name"],
      additionalProperties: false,
    },
  },
  {
    name: "stop_worker",
    description: "Terminate a running worker and its child process tree immediately.",
    inputSchema: {
      type: "object",
      properties: {
        worker_id: {
          type: "string",
          description: "Worker ID to terminate.",
        },
      },
      required: ["worker_id"],
      additionalProperties: false,
    },
  },
  {
    name: "open_monitor",
    title: "CLI Agent 监控",
    description:
      "Open or refresh the interactive CLI Agent Monitor (MCP App in Antigravity / Codex Desktop / Claude Desktop, or local loopback Web Monitor via `start_web: true` / `open_browser: true`) to inspect live Codex/Pi/Antigravity worker progress, terminal streams, and takeover commands.",
    inputSchema: {
      type: "object",
      properties: {
        session_name: {
          type: "string",
          description: "Optional session_name to focus in the monitor.",
        },
        worker_id: {
          type: "string",
          description: "Optional worker_id to focus in the monitor.",
        },
        agent: {
          type: "string",
          enum: AGENT_IDS,
          description: "Optional agent filter.",
        },
        start_web: {
          type: "boolean",
          description: "Start (or reuse) the built-in loopback Web Monitor server (`http://127.0.0.1:<port>`) and include `web_url` in the response for hosts without inline MCP Apps support.",
        },
        open_browser: {
          type: "boolean",
          description: "Start the built-in loopback Web Monitor and open it in the default browser (implies `start_web: true`).",
        },
      },
      additionalProperties: false,
    },
    _meta: MONITOR_PANE_META,
  },
  {
    name: "_monitor_snapshot",
    description: "Internal app-only tool used by the CLI Agent Monitor UI to poll live session and worker progress.",
    inputSchema: {
      type: "object",
      properties: {
        session_name: { type: "string" },
        worker_id: { type: "string" },
        agent: { type: "string", enum: AGENT_IDS },
        only_running: { type: "boolean" },
        refresh_agents: { type: "boolean" },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "_monitor_stream",
    description: "Internal app-only tool returning incremental terminal stream entries and live streaming buffers for a worker.",
    inputSchema: {
      type: "object",
      properties: {
        worker_id: { type: "string" },
        after_seq: { type: "number" },
        limit: { type: "number" },
      },
      required: ["worker_id"],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "_monitor_open_shell",
    description: "Internal app-only tool to open a session directly in Windows Terminal / PowerShell 7.",
    inputSchema: {
      type: "object",
      properties: {
        worker_id: { type: "string" },
        session_name: { type: "string" },
        agent: { type: "string", enum: AGENT_IDS },
        mode: { type: "string", enum: ["resume", "shell", "watch"] },
        dry_run: { type: "boolean" },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "_monitor_send_prompt",
    description: "Internal app-only tool to send a follow-up prompt directly to an idle named session or worker from the side-pane terminal bar.",
    inputSchema: {
      type: "object",
      properties: {
        worker_id: { type: "string" },
        session_name: { type: "string" },
        agent: { type: "string", enum: AGENT_IDS },
        prompt: { type: "string" },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

const NUMBER_RANGES = {
  timeout_sec: [10, 3600],
  include_events: [0, 100],
  max_message_chars: [200, 30000],
  limit: [1, 400],
  after_seq: [0, 100000000],
};

function validateToolArgs(toolName, rawArgs) {
  const tool = TOOL_MAP.get(toolName);
  if (!tool) throw new Error(`Unknown tool: ${toolName}`);
  if (rawArgs === undefined || rawArgs === null) {
    rawArgs = {};
  }
  if (typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    throw new Error(`Invalid arguments for ${toolName}: expected an object.`);
  }

  const schema = tool.inputSchema;
  const props = schema.properties || {};

  if (schema.additionalProperties === false) {
    for (const key of Object.keys(rawArgs)) {
      if (!(key in props)) {
        throw new Error(`Unknown parameter "${key}" for tool "${toolName}".`);
      }
    }
  }

  for (const req of schema.required || []) {
    if (rawArgs[req] === undefined || rawArgs[req] === null) {
      throw new Error(`Missing required parameter "${req}" for tool "${toolName}".`);
    }
  }

  for (const [key, val] of Object.entries(rawArgs)) {
    if (val === undefined) continue;
    const prop = props[key];
    if (!prop) continue;

    if (prop.type === "string") {
      if (typeof val !== "string") {
        throw new Error(`Parameter "${key}" must be a string.`);
      }
      if (prop.enum && !prop.enum.includes(val)) {
        throw new Error(`Parameter "${key}" must be one of: ${prop.enum.join(", ")}.`);
      }
    } else if (prop.type === "boolean") {
      if (typeof val !== "boolean") {
        throw new Error(`Parameter "${key}" must be a boolean.`);
      }
    } else if (prop.type === "number") {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        throw new Error(`Parameter "${key}" must be a finite number.`);
      }
      if (key === "wait_sec") {
        const minWait = toolName === "wait_worker" ? 1 : 0;
        if (val < minWait || val > 120) {
          throw new Error(`Parameter "wait_sec" must be between ${minWait} and 120.`);
        }
      } else if (NUMBER_RANGES[key]) {
        const [min, max] = NUMBER_RANGES[key];
        const maxLimit =
          key === "limit"
            ? toolName === "list_workers"
              ? 100
              : toolName === "list_sessions"
                ? 200
                : max
            : max;
        if (val < min || val > maxLimit) {
          throw new Error(`Parameter "${key}" must be between ${min} and ${maxLimit}.`);
        }
      }
    } else if (prop.type === "array") {
      if (!Array.isArray(val)) {
        throw new Error(`Parameter "${key}" must be an array.`);
      }
      if (key === "worker_ids") {
        if (val.length === 0) {
          throw new Error(`Parameter "worker_ids" must contain at least one worker ID.`);
        }
        for (const item of val) {
          if (typeof item !== "string" || !item.trim()) {
            throw new Error(`Every entry in "worker_ids" must be a non-empty string.`);
          }
        }
      }
    }
  }

  if (rawArgs.effort !== undefined && !SAFE_EFFORT_RE.test(rawArgs.effort)) {
    throw new Error(`Parameter "effort" must match ${SAFE_EFFORT_RE.source} (e.g. low, medium, high, xhigh).`);
  }
  if (rawArgs.model !== undefined && !SAFE_MODEL_RE.test(rawArgs.model)) {
    throw new Error(`Parameter "model" contains unsupported characters (allowed: ${SAFE_MODEL_RE.source}).`);
  }
  if (rawArgs.session_id !== undefined && !SAFE_SESSION_ID_RE.test(rawArgs.session_id)) {
    throw new Error(`Parameter "session_id" contains unsupported characters (allowed: ${SAFE_SESSION_ID_RE.source}).`);
  }
  if (rawArgs.session_name !== undefined && rawArgs.session_name !== "") {
    validateSessionName(rawArgs.session_name);
  }
  if (rawArgs.review_base !== undefined && !SAFE_REVIEW_BASE_RE.test(rawArgs.review_base)) {
    throw new Error(`Parameter "review_base" contains unsupported characters (allowed: ${SAFE_REVIEW_BASE_RE.source}).`);
  }
  if (rawArgs.tools !== undefined && !SAFE_TOOLS_RE.test(rawArgs.tools)) {
    throw new Error(`Parameter "tools" contains unsupported characters (allowed: ${SAFE_TOOLS_RE.source}).`);
  }
  if (rawArgs.label !== undefined && /[\r\n]/.test(rawArgs.label)) {
    throw new Error(`Parameter "label" must not contain newline characters.`);
  }
  if (rawArgs.cwd !== undefined && !path.isAbsolute(rawArgs.cwd)) {
    throw new Error(`Parameter "cwd" must be an absolute directory path, got: "${rawArgs.cwd}".`);
  }

  return rawArgs;
}

const manager = new WorkerManager(RUNS_DIR);
let cachedAgentsInfo = null;
let embeddedWebMonitor = null;

async function ensureEmbeddedWebMonitor() {
  if (!embeddedWebMonitor) {
    embeddedWebMonitor = new WebMonitorServer({
      handleToolCall: (name, args) => handleToolCall(name, args),
      port: Number(process.env.CLI_AGENT_WEB_PORT) || 0,
    });
  }
  return embeddedWebMonitor.start();
}
let cachedAgentsAt = 0;

function getCachedAgentsInfo(forceRefresh = false) {
  if (!forceRefresh && cachedAgentsInfo && Date.now() - cachedAgentsAt < 60_000) {
    return cachedAgentsInfo;
  }
  cachedAgentsInfo = inspectAgents();
  cachedAgentsAt = Date.now();
  return cachedAgentsInfo;
}

function loadMonitorHtml() {
  const htmlPath = process.env.CLI_AGENT_APP_HTML || path.join(__dirname, "ui", "monitor.html");
  if (!fs.existsSync(htmlPath)) {
    return "<!doctype html><html><body style='font-family:sans-serif;padding:16px'>Monitor UI bundle missing. Run <code>npm run build:ui</code>.</body></html>";
  }
  return fs.readFileSync(htmlPath, "utf8");
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleToolCall(name, args) {
  const validated = validateToolArgs(name, args);
  switch (name) {
    case "list_agents":
      return { output: getCachedAgentsInfo(true) };
    case "start_worker":
      return { output: await manager.startWorker(validated) };
    case "resume_worker":
      return { output: await manager.resumeWorker(validated) };
    case "get_worker":
      return { output: manager.getWorker(validated) };
    case "wait_worker":
      return { output: await manager.waitWorkers(validated) };
    case "list_workers":
      return { output: manager.listWorkers(validated) };
    case "list_sessions":
      return { output: manager.listSessions(validated) };
    case "delete_session":
      return { output: manager.deleteSession(validated) };
    case "stop_worker":
      return { output: manager.stopWorker(validated.worker_id) };
    case "open_monitor": {
      const snapshot = manager.getMonitorSnapshot({
        session_name: validated.session_name,
        worker_id: validated.worker_id,
        agent: validated.agent,
        agentsInfo: getCachedAgentsInfo(false),
      });
      const shouldStartWeb =
        Boolean(validated.start_web) ||
        Boolean(validated.open_browser) ||
        process.env.CLI_AGENT_WEB_AUTO === "1";
      let webInfo = null;
      if (shouldStartWeb) {
        webInfo = await ensureEmbeddedWebMonitor();
        snapshot.web_url = webInfo.url;
        if (validated.open_browser) {
          openUrlInBrowser(webInfo.url);
        }
      } else if (embeddedWebMonitor?.url) {
        snapshot.web_url = embeddedWebMonitor.url;
      }
      const summaryLines = [
        `CLI Agent Monitor — running: ${snapshot.summary.running_workers}, workers: ${snapshot.summary.total_workers}, named sessions: ${snapshot.summary.total_sessions}`,
        ...(snapshot.web_url ? [`Web Monitor: ${snapshot.web_url}`] : []),
        ...snapshot.sessions.slice(0, 8).map(
          (s) =>
            `- [${s.agent}] ${s.session_name} (${s.status}, runs=${s.run_count})${
              s.cli_commands?.resume_interactive ? ` -> ${s.cli_commands.resume_interactive}` : ""
            }`
        ),
      ];
      return {
        output: snapshot,
        textOverride: summaryLines.join("\n"),
        includeStructured: true,
        metaOverride: {
          ui: { resourceUri: APP_URI },
          "openai/outputTemplate": APP_URI,
        },
      };
    }
    case "_monitor_snapshot": {
      const snapshot = manager.getMonitorSnapshot({
        session_name: validated.session_name,
        worker_id: validated.worker_id,
        agent: validated.agent,
        only_running: Boolean(validated.only_running),
        agentsInfo: getCachedAgentsInfo(Boolean(validated.refresh_agents)),
      });
      return {
        output: snapshot,
        textOverride: `Snapshot at ${snapshot.updated_at} (running=${snapshot.summary.running_workers}, sessions=${snapshot.summary.total_sessions})`,
        includeStructured: true,
      };
    }
    case "_monitor_stream": {
      const stream = manager.getWorkerTerminalStream({
        worker_id: validated.worker_id,
        after_seq: validated.after_seq ?? 0,
        limit: validated.limit ?? 160,
      });
      return {
        output: stream,
        textOverride: `Stream ${stream.worker_id} seq=${stream.next_seq} entries=${stream.entries.length}`,
        includeStructured: true,
      };
    }
    case "_monitor_open_shell": {
      const opened = manager.openInExternalShell({
        worker_id: validated.worker_id,
        session_name: validated.session_name,
        agent: validated.agent,
        mode: validated.mode || "resume",
        dry_run: Boolean(validated.dry_run),
      });
      return {
        output: opened,
        textOverride: opened.launched
          ? `Opened ${opened.launcher} (${opened.human_command}) in ${opened.cwd}`
          : `Dry-run shell launch: ${opened.human_command}`,
        includeStructured: true,
      };
    }
    case "_monitor_send_prompt": {
      const started = await manager.resumeWorker({
        worker_id: validated.worker_id,
        session_name: validated.session_name,
        agent: validated.agent,
        prompt: validated.prompt,
        wait_sec: 0,
      });
      return {
        output: started,
        textOverride: `Resumed ${started.session_name || started.worker_id} as worker ${started.worker_id}`,
        includeStructured: true,
      };
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function processSingleMessage(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }

  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (typeof method !== "string" || !method) {
    return isNotification
      ? null
      : { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request: missing method" } };
  }

  try {
    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }

    if (method === "initialize") {
      if (isNotification) return null;
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : "2025-03-26";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { listChanged: false },
          },
          serverInfo: SERVER_INFO,
          instructions: SERVER_INSTRUCTIONS,
        },
      };
    }

    if (method === "ping") {
      return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return isNotification ? null : { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    }

    if (method === "resources/list") {
      return isNotification
        ? null
        : {
            jsonrpc: "2.0",
            id,
            result: {
              resources: [
                {
                  uri: APP_URI,
                  name: "CLI Agent Monitor",
                  description: "Interactive monitor for Codex CLI and Pi CLI named sessions and live worker progress.",
                  mimeType: APP_MIME_TYPE,
                  _meta: { ui: { prefersBorder: false }, "openai/widgetPrefersBorder": false },
                },
              ],
            },
          };
    }

    if (method === "resources/read") {
      if (isNotification) return null;
      const uri = params?.uri;
      if (uri !== APP_URI) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32002, message: `Resource not found: ${uri}` },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          contents: [
            {
              uri: APP_URI,
              mimeType: APP_MIME_TYPE,
              text: loadMonitorHtml(),
              _meta: { ui: { prefersBorder: false }, "openai/widgetPrefersBorder": false },
            },
          ],
        },
      };
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments;
      try {
        const { output, textOverride, includeStructured, metaOverride } = await handleToolCall(toolName, toolArgs);
        if (isNotification) return null;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: textOverride ?? JSON.stringify(output, null, 2) }],
            ...(includeStructured ? { structuredContent: output } : {}),
            ...(metaOverride ? { _meta: metaOverride } : {}),
            isError: false,
          },
        };
      } catch (err) {
        if (isNotification) return null;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ error: err?.message || String(err) }, null, 2) }],
            isError: true,
          },
        };
      }
    }

    return isNotification
      ? null
      : { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  } catch (err) {
    return isNotification
      ? null
      : { jsonrpc: "2.0", id, error: { code: -32603, message: err?.message || String(err) } };
  }
}

async function handlePayload(parsed) {
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: empty batch" } });
      return;
    }
    const responses = (await Promise.all(parsed.map((item) => processSingleMessage(item)))).filter(Boolean);
    if (responses.length > 0) send(responses);
    return;
  }

  const response = await processSingleMessage(parsed);
  if (response) send(response);
}

const inputSplitter = createLfLineSplitter((line) => {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    process.stderr.write(`[cli-agent-mcp] Invalid JSON-RPC line: ${err.message}\n`);
    return;
  }
  handlePayload(parsed);
});

function shutdownServer() {
  embeddedWebMonitor?.close();
  manager.stopAll();
  process.exit(0);
}

process.stdin.on("data", (chunk) => inputSplitter.push(chunk));
process.stdin.on("end", () => {
  inputSplitter.end();
  shutdownServer();
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    shutdownServer();
  });
}
