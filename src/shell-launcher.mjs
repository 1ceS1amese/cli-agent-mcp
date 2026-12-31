import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveAgentRuntime } from "./runtime.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

function isFile(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function findOnPath(names) {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

export function resolvePowerShellExe() {
  if (process.platform !== "win32") return null;
  const fromPath = findOnPath(["pwsh.exe", "pwsh"]);
  if (fromPath) return fromPath;
  const localAppData = process.env.LOCALAPPDATA || "";
  const candidates = [
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    "C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe",
    localAppData ? path.join(localAppData, "Microsoft", "WindowsApps", "pwsh.exe") : "",
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  ].filter(Boolean);
  for (const c of candidates) {
    if (isFile(c)) return c;
  }
  return "powershell.exe";
}

export function resolveWindowsTerminalExe() {
  if (process.platform !== "win32") return null;
  const fromPath = findOnPath(["wt.exe"]);
  if (fromPath) return fromPath;
  const localAppData = process.env.LOCALAPPDATA || "";
  if (localAppData) {
    const candidate = path.join(localAppData, "Microsoft", "WindowsApps", "wt.exe");
    if (isFile(candidate)) return candidate;
  }
  return null;
}

function psQuote(value) {
  return `'${String(value ?? "").replace(/'/g, "''")}'`;
}

function sanitizeWtTitle(title) {
  return String(title || "CLI Agent")
    .replace(/[;\r\n\t]+/g, " ")
    .trim()
    .slice(0, 64);
}

function encodePowerShellCommand(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}

/**
 * Build a safe launch specification for opening a session in PowerShell 7 (via Windows Terminal if installed).
 * Uses UTF-16LE Base64 `-EncodedCommand` so arbitrary paths, Chinese session names, or spaces never break quoting.
 */
export function buildExternalShellSpec({
  agent,
  mode = "resume",
  cwd,
  sessionName,
  sessionId,
  workerId,
  runsDir,
  cliCommands,
}) {
  if (process.platform !== "win32") {
    throw new Error("Opening PowerShell 7 is currently supported on Windows only.");
  }
  const safeCwd = cwd && fs.existsSync(cwd) ? cwd : PROJECT_ROOT;
  const pwshExe = resolvePowerShellExe();
  const wtExe = resolveWindowsTerminalExe();
  const label = sessionName || workerId || agent || "CLI Agent";
  const agentTag = agent === "codex" ? "Codex" : agent === "pi" ? "Pi" : "Shell";
  const tabTitle = sanitizeWtTitle(`[${agentTag}] ${label}`);

  const lines = [
    "$ErrorActionPreference = 'Continue'",
    `Set-Location -LiteralPath ${psQuote(safeCwd)}`,
    `$Host.UI.RawUI.WindowTitle = ${psQuote(tabTitle)}`,
  ];

  let humanCommand = "";

  if (mode === "watch") {
    const cliMonitorScript = path.join(PROJECT_ROOT, "src", "cli-monitor.mjs");
    const nodeExe = process.execPath;
    const args = [cliMonitorScript, "--runs-dir", runsDir || path.join(PROJECT_ROOT, "runs")];
    if (sessionName) args.push("--session", sessionName);
    else if (workerId) args.push("--worker", workerId);
    humanCommand = `node src/cli-monitor.mjs${sessionName ? ` --session "${sessionName}"` : workerId ? ` --worker ${workerId}` : ""}`;
    lines.push(`Write-Host ${psQuote(`[cli-agent] 实时终端监控: ${label}`)} -ForegroundColor Cyan`);
    lines.push(`& ${psQuote(nodeExe)} ${args.map(psQuote).join(" ")}`);
  } else if (mode === "shell") {
    humanCommand = `cd "${safeCwd}"`;
    lines.push(`Write-Host ${psQuote(`[cli-agent] 已切换到会话目录: ${safeCwd}`)} -ForegroundColor Cyan`);
    if (cliCommands?.resume_interactive) {
      lines.push(`Write-Host ${psQuote(`接管命令: ${cliCommands.resume_interactive}`)} -ForegroundColor DarkGray`);
    }
  } else {
    // mode === "resume": directly launch the resolved Codex or Pi CLI binary on this session
    const runtime = agent ? resolveAgentRuntime(agent) : null;
    if (agent === "codex" && runtime?.available) {
      const cmdArgs = [...runtime.baseArgs, "resume"];
      if (sessionId) cmdArgs.push(sessionId);
      humanCommand = sessionId ? `codex resume ${sessionId}` : "codex resume";
      lines.push(`Write-Host ${psQuote(`[cli-agent] 接管 Codex 会话: ${label} (${sessionId || "picker"})`)} -ForegroundColor Green`);
      lines.push(`& ${psQuote(runtime.command)} ${cmdArgs.map(psQuote).join(" ")}`);
    } else if (agent === "pi" && runtime?.available) {
      const cmdArgs = [...runtime.baseArgs];
      if (sessionId) cmdArgs.push("--session", sessionId);
      else cmdArgs.push("--resume");
      humanCommand = sessionId ? `pi --session ${sessionId}` : "pi --resume";
      lines.push(`Write-Host ${psQuote(`[cli-agent] 接管 Pi 会话: ${label} (${sessionId || "picker"})`)} -ForegroundColor Cyan`);
      lines.push(`& ${psQuote(runtime.command)} ${cmdArgs.map(psQuote).join(" ")}`);
    } else if (cliCommands?.resume_interactive) {
      humanCommand = cliCommands.resume_interactive;
      lines.push(`Write-Host ${psQuote(`[cli-agent] 未检测到本地 ${agent} 可执行文件，请手动执行:`)} -ForegroundColor Yellow`);
      lines.push(`Write-Host ${psQuote(cliCommands.resume_interactive)} -ForegroundColor White`);
    } else {
      humanCommand = `cd "${safeCwd}"`;
      lines.push(`Write-Host ${psQuote(`[cli-agent] 已打开目录: ${safeCwd}`)} -ForegroundColor Cyan`);
    }
  }

  const script = lines.join("\n");
  const encoded = encodePowerShellCommand(script);

  if (wtExe) {
    return {
      launcher: "windows-terminal",
      command: wtExe,
      args: [
        "-w",
        "0",
        "new-tab",
        "--title",
        tabTitle,
        "-d",
        safeCwd,
        pwshExe,
        "-NoLogo",
        "-NoExit",
        "-EncodedCommand",
        encoded,
      ],
      cwd: safeCwd,
      tabTitle,
      humanCommand,
      script,
    };
  }

  return {
    launcher: "powershell",
    command: pwshExe,
    args: ["-NoLogo", "-NoExit", "-EncodedCommand", encoded],
    cwd: safeCwd,
    tabTitle,
    humanCommand,
    script,
  };
}

export function launchExternalShell(options) {
  const spec = buildExternalShellSpec(options);
  if (options?.dryRun) {
    return {
      launched: false,
      dry_run: true,
      launcher: spec.launcher,
      command: spec.command,
      args: spec.args,
      cwd: spec.cwd,
      tab_title: spec.tabTitle,
      human_command: spec.humanCommand,
    };
  }

  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.on("error", (err) => {
    process.stderr.write(`[cli-agent-mcp] Failed to launch external shell (${spec.command}): ${err?.message || err}\n`);
  });
  child.unref();

  return {
    launched: true,
    launcher: spec.launcher,
    pid: child.pid || null,
    cwd: spec.cwd,
    tab_title: spec.tabTitle,
    human_command: spec.humanCommand,
  };
}
