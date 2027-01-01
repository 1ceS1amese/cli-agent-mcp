#!/usr/bin/env node
/**
 * Zero-dependency loopback Web Monitor server (`http://127.0.0.1:<port>`).
 * Serves the exact same single-file `src/ui/monitor.html` bundle used by MCP Apps,
 * enabling identical live terminal stream monitoring in Codex Desktop, Cursor,
 * Claude Desktop, or any browser/terminal without requiring host iframe support.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WorkerManager } from "./worker-manager.mjs";
import { inspectAgents } from "./runtime.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const ALLOWED_WEB_TOOLS = new Set([
  "_monitor_snapshot",
  "_monitor_stream",
  "_monitor_open_shell",
  "_monitor_send_prompt",
  "stop_worker",
  "list_agents",
]);

const MAX_BODY_BYTES = 128 * 1024;
const MONITOR_COOKIE_PREFIX = "cli_agent_monitor_token";

function parseCookies(cookieHeader) {
  const map = Object.create(null);
  if (typeof cookieHeader !== "string" || !cookieHeader) return map;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        map[key] = decodeURIComponent(val);
      } catch {
        map[key] = val;
      }
    }
  }
  return map;
}

function loadHtml(htmlPath) {
  const target = htmlPath || process.env.CLI_AGENT_APP_HTML || path.join(__dirname, "ui", "monitor.html");
  if (!fs.existsSync(target)) {
    return "<!doctype html><html><body style='font-family:sans-serif;padding:16px'>Monitor UI bundle missing. Run <code>npm run build:ui</code>.</body></html>";
  }
  return fs.readFileSync(target, "utf8");
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      if (tooLarge) {
        const err = new Error(`Payload Too Large (limit ${MAX_BODY_BYTES} bytes).`);
        err.statusCode = 413;
        reject(err);
        return;
      }
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        const err = new Error("Invalid JSON request body.");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function timingSafeTokenEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function openUrlInBrowser(url) {
  try {
    let child;
    if (process.platform === "win32") {
      child = spawn("cmd.exe", ["/d", "/c", "start", "", url], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
    } else if (process.platform === "darwin") {
      child = spawn("open", [url], { detached: true, stdio: "ignore" });
    } else {
      child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    }
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export class WebMonitorServer {
  constructor({ handleToolCall, htmlPath = null, port = 0, token = null } = {}) {
    if (typeof handleToolCall !== "function") {
      throw new Error("WebMonitorServer requires a handleToolCall(name, args) callback.");
    }
    this.handleToolCall = handleToolCall;
    this.htmlPath = htmlPath;
    this.requestedPort = Number.isInteger(port) && port >= 0 ? port : 0;
    this.token = token || crypto.randomBytes(16).toString("hex");
    this.server = null;
    this.port = null;
  }

  get url() {
    if (!this.port) return null;
    return `http://127.0.0.1:${this.port}/?token=${this.token}`;
  }

  get baseUrl() {
    if (!this.port) return null;
    return `http://127.0.0.1:${this.port}`;
  }

  get cookieName() {
    return `${MONITOR_COOKIE_PREFIX}_${this.port || 0}`;
  }

  _isOriginAllowed(origin) {
    if (!origin) return true;
    return (
      origin === `http://127.0.0.1:${this.port}` ||
      origin === `http://localhost:${this.port}`
    );
  }

  async start() {
    if (this.server && this.port) {
      return { url: this.url, base_url: this.baseUrl, port: this.port, token: this.token };
    }

    this.server = http.createServer(async (req, res) => {
      const commonHeaders = {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      };

      try {
        const parsedUrl = new URL(req.url || "/", `http://127.0.0.1:${this.port || 80}`);
        const pathname = parsedUrl.pathname;

        if (req.method === "GET" && pathname === "/api/health") {
          res.writeHead(200, { ...commonHeaders, "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, mode: "web-monitor" }));
          return;
        }

        if (req.method === "GET" && (pathname === "/" || pathname === "/index.html" || pathname === "/monitor.html")) {
          const queryToken = parsedUrl.searchParams.get("token") || "";
          const headerToken = String(req.headers["x-monitor-token"] || "");
          const cookies = parseCookies(req.headers.cookie);
          const cookieToken = cookies[this.cookieName] || "";

          const authedByQuery = timingSafeTokenEqual(queryToken, this.token);
          const authedByHeader = timingSafeTokenEqual(headerToken, this.token);
          const authedByCookie = timingSafeTokenEqual(cookieToken, this.token);

          if (!authedByQuery && !authedByHeader && !authedByCookie) {
            res.writeHead(401, { ...commonHeaders, "Content-Type": "text/plain; charset=utf-8" });
            res.end("Unauthorized: missing or invalid monitor token.");
            return;
          }
          const html = loadHtml(this.htmlPath);
          const respHeaders = {
            ...commonHeaders,
            "Content-Type": "text/html; charset=utf-8",
          };
          // Persist a port-scoped HttpOnly SameSite=Strict session cookie so multiple Web Monitor
          // instances on 127.0.0.1 never overwrite each other and F5 refreshes stay authenticated.
          if (authedByQuery && !authedByCookie) {
            respHeaders["Set-Cookie"] = `${this.cookieName}=${encodeURIComponent(this.token)}; Path=/; HttpOnly; SameSite=Strict`;
          }
          res.writeHead(200, respHeaders);
          res.end(html);
          return;
        }

        if (req.method === "POST" && pathname === "/api/tool") {
          const origin = String(req.headers.origin || "");
          if (!this._isOriginAllowed(origin)) {
            res.writeHead(403, { ...commonHeaders, "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ isError: true, error: "Forbidden origin." }));
            return;
          }

          const headerToken = String(req.headers["x-monitor-token"] || "");
          const cookies = parseCookies(req.headers.cookie);
          const cookieToken = cookies[this.cookieName] || "";
          if (!timingSafeTokenEqual(headerToken, this.token) && !timingSafeTokenEqual(cookieToken, this.token)) {
            res.writeHead(401, { ...commonHeaders, "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ isError: true, error: "Unauthorized: invalid monitor token." }));
            return;
          }

          let body;
          try {
            body = await readJsonBody(req);
          } catch (bodyErr) {
            const status = bodyErr?.statusCode || 400;
            res.writeHead(status, {
              ...commonHeaders,
              "Content-Type": "application/json; charset=utf-8",
              ...(status === 413 ? { Connection: "close" } : {}),
            });
            res.end(JSON.stringify({ isError: true, error: bodyErr?.message || "Invalid request body." }));
            return;
          }
          const toolName = typeof body?.name === "string" ? body.name : "";
          const toolArgs = body?.arguments && typeof body.arguments === "object" ? body.arguments : {};

          if (!ALLOWED_WEB_TOOLS.has(toolName)) {
            res.writeHead(403, { ...commonHeaders, "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ isError: true, error: `Tool "${toolName}" is not allowed on Web Monitor endpoint.` }));
            return;
          }

          try {
            const { output, textOverride } = await this.handleToolCall(toolName, toolArgs);
            res.writeHead(200, { ...commonHeaders, "Content-Type": "application/json; charset=utf-8" });
            res.end(
              JSON.stringify({
                isError: false,
                content: [{ type: "text", text: textOverride ?? JSON.stringify(output) }],
                structuredContent: output,
              })
            );
          } catch (err) {
            const msg = err?.message || String(err);
            res.writeHead(200, { ...commonHeaders, "Content-Type": "application/json; charset=utf-8" });
            res.end(
              JSON.stringify({
                isError: true,
                content: [{ type: "text", text: JSON.stringify({ error: msg }) }],
                structuredContent: { error: msg },
              })
            );
          }
          return;
        }

        res.writeHead(404, { ...commonHeaders, "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
      } catch (err) {
        res.writeHead(500, { ...commonHeaders, "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ isError: true, error: err?.message || String(err) }));
      }
    });

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        this.server?.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.server?.off("error", onError);
        const addr = this.server.address();
        this.port = typeof addr === "object" && addr ? addr.port : this.requestedPort;
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.requestedPort, "127.0.0.1");
    });

    this.server.unref?.();
    return { url: this.url, base_url: this.baseUrl, port: this.port, token: this.token };
  }

  close() {
    if (!this.server) return;
    try {
      this.server.close();
    } catch {
      // ignore
    }
    this.server = null;
    this.port = null;
  }
}

function parseCliArgs(argv) {
  const opts = {
    port: 0,
    open: false,
    runsDir: process.env.CLI_AGENT_MCP_RUNS_DIR || path.join(PROJECT_ROOT, "runs"),
    token: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--open") opts.open = true;
    else if (arg === "--no-open") opts.open = false;
    else if (arg === "--port" && argv[i + 1]) opts.port = Math.max(0, Math.min(65535, Number(argv[++i]) || 0));
    else if (arg === "--runs-dir" && argv[i + 1]) opts.runsDir = path.resolve(argv[++i]);
    else if (arg === "--token" && argv[i + 1]) opts.token = argv[++i];
    else if (arg === "--help" || arg === "-h") opts.help = true;
  }
  return opts;
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      `Usage: cli-agent-web [options]\n\n` +
        `Start the local loopback Web Monitor (identical UI to the MCP App side pane).\n\n` +
        `Options:\n` +
        `  --port <num>          Listen port on 127.0.0.1 (default: random free port)\n` +
        `  --open                Open the monitor URL in your default browser\n` +
        `  --runs-dir <dir>      Custom runs directory (default: ./runs)\n` +
        `  --help, -h            Show this help\n`
    );
    process.exit(0);
  }

  const manager = new WorkerManager(opts.runsDir);
  let cachedAgents = null;
  const getAgents = (force = false) => {
    if (!cachedAgents || force) cachedAgents = inspectAgents();
    return cachedAgents;
  };

  const server = new WebMonitorServer({
    port: opts.port,
    token: opts.token,
    handleToolCall: async (name, args) => {
      switch (name) {
        case "list_agents":
          return { output: getAgents(true) };
        case "_monitor_snapshot":
          return {
            output: manager.getMonitorSnapshot({
              session_name: args.session_name,
              worker_id: args.worker_id,
              agent: args.agent,
              only_running: Boolean(args.only_running),
              agentsInfo: getAgents(Boolean(args.refresh_agents)),
            }),
          };
        case "_monitor_stream":
          return {
            output: manager.getWorkerTerminalStream({
              worker_id: args.worker_id,
              after_seq: args.after_seq ?? 0,
              limit: args.limit ?? 160,
            }),
          };
        case "_monitor_open_shell":
          return {
            output: manager.openInExternalShell({
              worker_id: args.worker_id,
              session_name: args.session_name,
              agent: args.agent,
              mode: args.mode || "resume",
              dry_run: Boolean(args.dry_run),
            }),
          };
        case "_monitor_send_prompt":
          return {
            output: await manager.resumeWorker({
              worker_id: args.worker_id,
              session_name: args.session_name,
              agent: args.agent,
              prompt: args.prompt,
              wait_sec: 0,
            }),
          };
        case "stop_worker":
          return { output: manager.stopWorker(args.worker_id) };
        default:
          throw new Error(`Unsupported tool: ${name}`);
      }
    },
  });

  const info = await server.start();
  // Keep standalone process alive even though server.unref() is called for embedded MCP usage.
  server.server?.ref?.();
  process.stdout.write(`CLI Agent Web Monitor listening at:\n  ${info.url}\n(runs_dir: ${opts.runsDir})\nPress Ctrl+C to stop.\n`);
  if (opts.open) {
    openUrlInBrowser(info.url);
  }
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      server.close();
      manager.stopAll();
      process.exit(0);
    });
  }
}
