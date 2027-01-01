#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SessionStore } from "./session-store.mjs";
import { getAgentAdapter } from "./adapters/registry.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const USE_COLOR = !process.env.NO_COLOR && process.stdout.isTTY;
const c = {
  reset: USE_COLOR ? "\x1b[0m" : "",
  bold: USE_COLOR ? "\x1b[1m" : "",
  dim: USE_COLOR ? "\x1b[2m" : "",
  cyan: USE_COLOR ? "\x1b[36m" : "",
  green: USE_COLOR ? "\x1b[32m" : "",
  yellow: USE_COLOR ? "\x1b[33m" : "",
  red: USE_COLOR ? "\x1b[31m" : "",
  blue: USE_COLOR ? "\x1b[34m" : "",
};

function parseArgs(argv) {
  const opts = {
    once: false,
    intervalMs: 1000,
    sessionName: null,
    workerId: null,
    runsDir: process.env.CLI_AGENT_MCP_RUNS_DIR || path.join(PROJECT_ROOT, "runs"),
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--once" || a === "-1") opts.once = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--interval" && argv[i + 1]) opts.intervalMs = Math.max(300, Number(argv[++i]) || 1000);
    else if (a === "--session" && argv[i + 1]) opts.sessionName = argv[++i];
    else if (a === "--worker" && argv[i + 1]) opts.workerId = argv[++i];
    else if (a === "--runs-dir" && argv[i + 1]) opts.runsDir = path.resolve(argv[++i]);
  }
  return opts;
}

function statusBadge(status) {
  if (status === "running") return `${c.cyan}● running${c.reset}`;
  if (status === "completed") return `${c.green}✓ completed${c.reset}`;
  if (status === "stopped") return `${c.yellow}■ stopped${c.reset}`;
  if (status === "failed" || status === "timed_out") return `${c.red}✗ ${status}${c.reset}`;
  return `${c.dim}${status || "unknown"}${c.reset}`;
}

function fmtShortTime(iso) {
  if (!iso) return "-";
  try {
    return new Date(iso).toLocaleTimeString([], { hour12: false });
  } catch {
    return String(iso).slice(11, 19);
  }
}

function renderSnapshot(opts) {
  const store = new SessionStore(opts.runsDir, { readOnly: true });
  let sessions = [];
  let workers = [];
  let updatedAt = null;
  try {
    // Share the exact same stale-running reconciliation logic as WorkerManager.
    store.reconcileStaleRunning();
    sessions = store.list({ limit: 50 });
    workers = store.listWorkers({ limit: 40 });
    updatedAt = store.getLastUpdatedAt();
  } finally {
    store.close();
  }

  if (opts.sessionName) {
    sessions = sessions.filter((s) => s.session_name === opts.sessionName);
    workers = workers.filter((w) => w.session_name === opts.sessionName);
  }
  if (opts.workerId) {
    workers = workers.filter((w) => w.worker_id === opts.workerId);
  }

  const runningWorkers = workers.filter((w) => w.status === "running");
  const lines = [];
  lines.push(
    `${c.bold}${c.cyan}CLI Agent Monitor${c.reset}  ${c.dim}(runs: ${opts.runsDir} | updated: ${fmtShortTime(
      updatedAt || new Date().toISOString()
    )})${c.reset}`
  );
  lines.push(
    `Running: ${runningWorkers.length > 0 ? c.green : c.dim}${runningWorkers.length}${c.reset}  |  Named Sessions: ${c.bold}${sessions.length}${c.reset}  |  Recent Workers: ${workers.length}`
  );
  lines.push("─".repeat(78));

  lines.push(`${c.bold}Named Sessions (Codex / Pi / Antigravity 可见 & 同会话续跑)${c.reset}`);
  if (sessions.length === 0) {
    lines.push(`  ${c.dim}(暂无命名会话记录)${c.reset}`);
  } else {
    for (const s of sessions.slice(0, 12)) {
      const adapter = getAgentAdapter(s.agent);
      const colorCode = adapter?.accentColor === "green" ? c.green : adapter?.accentColor === "purple" ? c.cyan : c.blue;
      const padded = `[${s.agent}]`.padEnd(7);
      const agentTag = `${colorCode}${padded}${c.reset}`;
      const resumeCmd = s.cli_commands?.resume_interactive || "";
      lines.push(
        `  ${agentTag} ${c.bold}${s.session_name}${c.reset}  ${statusBadge(s.status)}  ${c.dim}runs=${s.run_count || 1}  updated=${fmtShortTime(s.updated_at)}${c.reset}`
      );
      lines.push(`          cwd: ${c.dim}${s.cwd || "-"}${c.reset}`);
      if (resumeCmd) {
        lines.push(
          `          CLI: ${c.cyan}${resumeCmd}${c.reset}${
            s.cli_commands?.resume_by_name ? `  ${c.dim}or ${s.cli_commands.resume_by_name}${c.reset}` : ""
          }`
        );
      }
      if (s.last_error) {
        lines.push(`          err: ${c.red}${s.last_error}${c.reset}`);
      } else if (s.last_message_preview) {
        lines.push(`          msg: ${c.dim}${s.last_message_preview.slice(0, 110)}${c.reset}`);
      }
    }
  }

  lines.push("─".repeat(78));
  lines.push(`${c.bold}Active & Recent Workers${c.reset}`);
  if (workers.length === 0) {
    lines.push(`  ${c.dim}(暂无 Worker 活动记录)${c.reset}`);
  } else {
    for (const w of workers.slice(0, 8)) {
      const reuse = w.reused_session ? ` ${c.yellow}[续跑]${c.reset}` : "";
      lines.push(
        `  ${c.bold}${w.session_name || w.label || w.worker_id}${c.reset}${reuse} (${w.agent})  ${statusBadge(w.status)}  ${c.dim}${w.elapsed_sec ?? 0}s | turns=${w.turns ?? 0} | events=${w.event_count ?? 0}${c.reset}`
      );
      if (Array.isArray(w.active_tools) && w.active_tools.length > 0) {
        for (const t of w.active_tools) {
          lines.push(`    ${c.cyan}▶ ${t.name}${c.reset} ${t.summary || ""} ${c.dim}(${t.running_sec}s)${c.reset}`);
        }
      }
      if (Array.isArray(w.recent_events) && w.recent_events.length > 0) {
        const lastEvents = w.recent_events.slice(-3);
        for (const ev of lastEvents) {
          lines.push(`    ${c.dim}${fmtShortTime(ev.ts)} [${ev.type}] ${ev.summary || ""}${c.reset}`);
        }
      }
      if (w.error) {
        lines.push(`    ${c.red}error: ${w.error}${c.reset}`);
      }
    }
  }

  if (!opts.once) {
    lines.push("─".repeat(78));
    lines.push(`${c.dim}Refreshing every ${opts.intervalMs}ms — press Ctrl+C to exit.${c.reset}`);
  }
  return `${lines.join("\n")}\n`;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  process.stdout.write(
    `Usage: cli-agent-watch [options]\n\n` +
      `Options:\n` +
      `  --once, -1            Print current snapshot once and exit\n` +
      `  --interval <ms>       Refresh interval in watch mode (default: 1000)\n` +
      `  --session <name>      Filter by named session\n` +
      `  --worker <id>         Filter by worker_id\n` +
      `  --runs-dir <dir>      Custom runs directory\n` +
      `  --help, -h            Show this help\n`
  );
  process.exit(0);
}

if (opts.once) {
  process.stdout.write(renderSnapshot(opts));
  process.exit(0);
}

const draw = () => {
  if (process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[H");
  process.stdout.write(renderSnapshot(opts));
};

draw();
const timer = setInterval(draw, opts.intervalMs);
process.on("SIGINT", () => {
  clearInterval(timer);
  process.exit(0);
});
