import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { getAgentAdapter, listAgentIds } from "./adapters/registry.mjs";

let cachedWinAppsCodexExe = null;
let lastWinAppsMissAt = 0;
const WINAPPS_MISS_TTL_MS = 60_000;

function isFile(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return Boolean(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function isWindowsBatchCommand(command) {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(String(command || ""));
}

function quoteWindowsCmdArg(arg) {
  const s = String(arg ?? "");
  if (s.length === 0) return '""';
  // Inside double quotes for `cmd.exe /d /s /c "..."`, &|<>()^ are literal; escape embedded quotes and %.
  if (!/[\s"&|<>()^%!;\t]/.test(s)) return s;
  const escaped = s
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, "$1$1")
    .replace(/%/g, "%%");
  return `"${escaped}"`;
}

/**
 * Wrap command + args cleanly so Windows .cmd/.bat shims work even when BOTH the shim path
 * and arguments contain spaces (using `cmd.exe /d /s /c "..."` + windowsVerbatimArguments).
 */
export function buildSpawnCommand(command, args) {
  if (isWindowsBatchCommand(command)) {
    const comspec = process.env.ComSpec || "cmd.exe";
    const cmdLine = [quoteWindowsCmdArg(command), ...args.map(quoteWindowsCmdArg)].join(" ");
    return {
      command: comspec,
      args: ["/d", "/s", "/c", `"${cmdLine}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command, args, windowsVerbatimArguments: false };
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

function parseSemver(versionText) {
  const m = String(versionText || "").match(/(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  const core = [Number(m[1]), Number(m[2]), Number(m[3])];
  const pre = m[4] ? m[4].split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : null;
  return { core, pre };
}

export function compareVersions(aText, bText) {
  const a = parseSemver(aText);
  const b = parseSemver(bText);
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i] - b.core[i];
  }
  if (!a.pre && !b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i += 1) {
    const pa = a.pre[i];
    const pb = b.pre[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    if (pa === pb) continue;
    if (typeof pa === "number" && typeof pb === "number") return pa - pb;
    if (typeof pa === "number") return -1;
    if (typeof pb === "number") return 1;
    return String(pa).localeCompare(String(pb));
  }
  return 0;
}

function probeVersionRaw(command, baseArgs = []) {
  const spec = buildSpawnCommand(command, [...baseArgs, "--version"]);
  const res = spawnSync(spec.command, spec.args, {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error) return null;
  const out = (res.stdout || res.stderr || "").trim().split(/\r?\n/)[0] || "";
  return out || null;
}

function getLocalAppData() {
  return process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
}

function findCodexCandidatesInLocalAppData() {
  const localAppData = getLocalAppData();
  if (!localAppData) return [];
  const binRoot = path.join(localAppData, "OpenAI", "Codex", "bin");
  if (!isDir(binRoot)) return [];

  const candidates = [];
  for (const entry of fs.readdirSync(binRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const exePath = path.join(binRoot, entry.name, "codex.exe");
    try {
      const st = fs.statSync(exePath);
      if (st.isFile()) {
        candidates.push({ source: "LocalAppData/OpenAI/Codex", command: exePath, mtimeMs: st.mtimeMs });
      }
    } catch {
      // ignore inaccessible entries
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates;
}

function findCodexViaRegistry() {
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const regExe = path.join(systemRoot, "System32", "reg.exe");
  if (!isFile(regExe)) return null;

  const repoKey =
    "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";
  const listRes = spawnSync(regExe, ["query", repoKey, "/f", "OpenAI.Codex_", "/k"], {
    encoding: "utf8",
    timeout: 3000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (listRes.error || listRes.status !== 0) return null;

  const keys = (listRes.stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("HKEY_") && /\\OpenAI\.Codex_/i.test(l))
    .sort()
    .reverse();

  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  for (const key of keys) {
    const valRes = spawnSync(regExe, ["query", key, "/v", "PackageRootFolder"], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const m = (valRes.stdout || "").match(/PackageRootFolder\s+REG_SZ\s+(.+)/i);
    const rootDir = m ? m[1].trim() : path.join(programFiles, "WindowsApps", path.basename(key));
    const exePath = path.join(rootDir, "app", "resources", "codex.exe");
    if (isFile(exePath)) return exePath;
  }
  return null;
}

function findCodexInWindowsApps() {
  if (cachedWinAppsCodexExe && isFile(cachedWinAppsCodexExe)) {
    return cachedWinAppsCodexExe;
  }
  cachedWinAppsCodexExe = null;
  if (lastWinAppsMissAt && Date.now() - lastWinAppsMissAt < WINAPPS_MISS_TTL_MS) {
    return null;
  }

  // Fast path (~20ms): query AppModel Repository via absolute reg.exe (works even under stripped PATH).
  try {
    const regExeHit = findCodexViaRegistry();
    if (regExeHit) {
      cachedWinAppsCodexExe = regExeHit;
      lastWinAppsMissAt = 0;
      return regExeHit;
    }
  } catch {
    // fall through
  }

  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  const appsDir = path.join(programFiles, "WindowsApps");
  try {
    if (isDir(appsDir)) {
      const dirs = fs
        .readdirSync(appsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^OpenAI\.Codex_/i.test(e.name))
        .map((e) => e.name)
        .sort()
        .reverse();
      for (const dir of dirs) {
        const exePath = path.join(appsDir, dir, "app", "resources", "codex.exe");
        if (isFile(exePath)) {
          cachedWinAppsCodexExe = exePath;
          lastWinAppsMissAt = 0;
          return exePath;
        }
      }
    }
  } catch {
    // WindowsApps root often denies directory listing without elevation; fall back to Appx query.
  }

  try {
    const systemRoot = process.env.SystemRoot || "C:\\Windows";
    const psExe = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const res = spawnSync(
      isFile(psExe) ? psExe : "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-AppxPackage OpenAI.Codex -ErrorAction SilentlyContinue | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation",
      ],
      {
        encoding: "utf8",
        timeout: 8000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      }
    );
    const installLoc = (res.stdout || "").trim();
    if (installLoc) {
      const exePath = path.join(installLoc, "app", "resources", "codex.exe");
      if (isFile(exePath)) {
        cachedWinAppsCodexExe = exePath;
        lastWinAppsMissAt = 0;
        return exePath;
      }
    }
  } catch {
    // ignore
  }
  lastWinAppsMissAt = Date.now();
  return null;
}

export function resolveCodexRuntime() {
  if (process.env.CODEX_BIN && isFile(process.env.CODEX_BIN)) {
    return {
      available: true,
      source: "env:CODEX_BIN",
      command: process.env.CODEX_BIN,
      baseArgs: [],
    };
  }

  const candidates = [];
  const seen = new Set();
  const pushCandidate = (source, command) => {
    if (!command) return;
    const key = path.resolve(command).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ source, command });
  };

  const onPath = findOnPath(process.platform === "win32" ? ["codex.exe", "codex.cmd"] : ["codex"]);
  if (onPath) pushCandidate("PATH", onPath);

  if (process.platform === "win32") {
    const appExe = findCodexInWindowsApps();
    if (appExe) pushCandidate("WindowsApps/OpenAI.Codex", appExe);

    for (const c of findCodexCandidatesInLocalAppData()) {
      pushCandidate(c.source, c.command);
    }
  }

  if (candidates.length === 0) {
    return {
      available: false,
      source: null,
      command: null,
      baseArgs: [],
      error: "codex binary not found. Set CODEX_BIN env var or install Codex CLI.",
    };
  }

  if (candidates.length === 1) {
    return {
      available: true,
      source: candidates[0].source,
      command: candidates[0].command,
      baseArgs: [],
    };
  }

  // Pick the newest semver among discovered Codex binaries so MCP matches the latest installed Codex.
  let best = candidates[0];
  let bestVer = probeVersionRaw(best.command);
  for (let i = 1; i < candidates.length; i += 1) {
    const cur = candidates[i];
    const curVer = probeVersionRaw(cur.command);
    if (compareVersions(curVer, bestVer) > 0) {
      best = cur;
      bestVer = curVer;
    }
  }

  return {
    available: true,
    source: best.source,
    command: best.command,
    baseArgs: [],
    ...(bestVer ? { version: bestVer } : {}),
  };
}

export function resolvePiRuntime() {
  const localAppData = getLocalAppData();
  const standaloneNode = localAppData
    ? path.join(localAppData, "pi-node", "current", "node.exe")
    : "";
  const preferredNode = isFile(process.env.PI_NODE)
    ? process.env.PI_NODE
    : isFile(standaloneNode)
      ? standaloneNode
      : process.execPath;

  // Explicit environment overrides ALWAYS take precedence over auto-discovered installations.
  if (process.env.PI_LAUNCHER && isFile(process.env.PI_LAUNCHER)) {
    return {
      available: true,
      source: "env:PI_LAUNCHER",
      command: preferredNode,
      baseArgs: [process.env.PI_LAUNCHER],
    };
  }

  if (process.env.PI_BIN && isFile(process.env.PI_BIN)) {
    return {
      available: true,
      source: "env:PI_BIN",
      command: process.env.PI_BIN,
      baseArgs: [],
    };
  }

  const managedLauncher = path.join(os.homedir(), ".pi", "agent", "bin", "pi-launcher.js");
  if (isFile(managedLauncher)) {
    return {
      available: true,
      source: "~/.pi/agent/bin/pi-launcher.js",
      command: preferredNode,
      baseArgs: [managedLauncher],
    };
  }

  const onPath = findOnPath(process.platform === "win32" ? ["pi.exe", "pi.cmd"] : ["pi"]);
  if (onPath) {
    return {
      available: true,
      source: "PATH",
      command: onPath,
      baseArgs: [],
    };
  }

  return {
    available: false,
    source: null,
    command: null,
    baseArgs: [],
    error: "pi CLI not found. Set PI_LAUNCHER / PI_BIN env var or install Pi.",
  };
}

export function resolveAgyRuntime() {
  if (process.env.AGY_BIN && isFile(process.env.AGY_BIN)) {
    return {
      available: true,
      source: "env:AGY_BIN",
      command: process.env.AGY_BIN,
      baseArgs: [],
    };
  }

  const onPath = findOnPath(process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy.bat"] : ["agy"]);
  if (onPath) {
    return {
      available: true,
      source: "PATH",
      command: onPath,
      baseArgs: [],
    };
  }

  const candidates = [];
  if (process.platform === "win32") {
    const localAppData = getLocalAppData();
    if (localAppData) {
      candidates.push(path.join(localAppData, "agy", "bin", "agy.exe"));
      candidates.push(path.join(localAppData, "Programs", "Antigravity", "bin", "agy.exe"));
    }
  } else {
    candidates.push(path.join(os.homedir(), ".local", "bin", "agy"));
    candidates.push("/usr/local/bin/agy");
    candidates.push("/opt/homebrew/bin/agy");
  }

  for (const candidate of candidates) {
    if (isFile(candidate)) {
      return {
        available: true,
        source: "local-install",
        command: candidate,
        baseArgs: [],
      };
    }
  }

  return {
    available: false,
    source: null,
    command: null,
    baseArgs: [],
    error: "agy CLI (Antigravity) not found. Set AGY_BIN env var or install Antigravity CLI.",
  };
}

export function resolveAgentRuntime(agent) {
  if (agent === "codex") return resolveCodexRuntime();
  if (agent === "pi") return resolvePiRuntime();
  if (agent === "agy") return resolveAgyRuntime();
  return {
    available: false,
    error: `Unsupported agent: ${agent}. Expected one of: ${listAgentIds().join(", ")}.`,
  };
}

function probeVersion(runtime) {
  if (!runtime.available) return null;
  if (runtime.version) return runtime.version;
  const spec = buildSpawnCommand(runtime.command, [...runtime.baseArgs, "--version"]);
  const res = spawnSync(spec.command, spec.args, {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error) return `error: ${res.error.message}`;
  const out = (res.stdout || res.stderr || "").trim().split(/\r?\n/)[0] || "";
  return out || `exit=${res.status}`;
}

export function inspectAgents() {
  const result = {};
  for (const id of listAgentIds()) {
    const adapter = getAgentAdapter(id);
    const runtime = resolveAgentRuntime(id);
    result[id] = {
      ...runtime,
      name: adapter?.name || id,
      short_label: adapter?.shortLabel || id.toUpperCase(),
      version: probeVersion(runtime),
      capabilities: adapter?.capabilities || {},
    };
  }
  return result;
}
