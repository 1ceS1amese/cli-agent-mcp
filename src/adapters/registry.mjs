/**
 * Unified CLI Agent Adapter Registry.
 * Centralizes agent metadata, CLI command builders, and interactive takeover specs so
 * Codex CLI, Pi CLI, Antigravity CLI (`agy`), and future adapters share one generic core.
 */

const ADAPTERS = new Map();

const BUILTIN_ADAPTERS = [
  {
    id: "codex",
    name: "Codex",
    shortLabel: "CX",
    cliBin: "codex",
    accentColor: "green",
    capabilities: {
      modes: ["exec", "resume", "review"],
      structuredStream: "--json",
      supportsSandbox: true,
      supportsEffort: true,
      supportsReview: true,
      supportsToolsFilter: false,
      supportsPermissionMode: false,
      nativeNameSync: true,
    },
    buildCliCommands({ sessionId, sessionName, cwd } = {}) {
      return {
        resume_interactive: sessionId ? `codex resume ${sessionId}` : null,
        resume_by_name: sessionName ? `codex resume "${sessionName}"` : null,
        picker: "codex resume --all",
        picker_all_sources: "codex resume --all --include-non-interactive",
        cwd: cwd || null,
      };
    },
    buildShellResume({ runtime, sessionId, label } = {}) {
      const cmdArgs = [...(runtime?.baseArgs || []), "resume"];
      if (sessionId) cmdArgs.push(sessionId);
      return {
        cmdArgs,
        humanCommand: sessionId ? `codex resume ${sessionId}` : "codex resume",
        banner: `[cli-agent] 接管 Codex 会话: ${label} (${sessionId || "picker"})`,
        color: "Green",
      };
    },
  },
  {
    id: "pi",
    name: "Pi",
    shortLabel: "PI",
    cliBin: "pi",
    accentColor: "blue",
    capabilities: {
      modes: ["print-json", "session-resume"],
      structuredStream: "--mode json",
      supportsSandbox: false,
      supportsEffort: true,
      supportsReview: false,
      supportsToolsFilter: true,
      supportsPermissionMode: false,
      nativeNameSync: true,
    },
    buildCliCommands({ sessionId, sessionFile, cwd } = {}) {
      return {
        resume_interactive: sessionId ? `pi --session ${sessionId}` : null,
        resume_by_file: sessionFile ? `pi --session "${sessionFile}"` : null,
        picker: "pi --resume",
        cwd: cwd || null,
      };
    },
    buildShellResume({ runtime, sessionId, label } = {}) {
      const cmdArgs = [...(runtime?.baseArgs || [])];
      if (sessionId) cmdArgs.push("--session", sessionId);
      else cmdArgs.push("--resume");
      return {
        cmdArgs,
        humanCommand: sessionId ? `pi --session ${sessionId}` : "pi --resume",
        banner: `[cli-agent] 接管 Pi 会话: ${label} (${sessionId || "picker"})`,
        color: "Cyan",
      };
    },
  },
  {
    id: "agy",
    name: "Antigravity",
    shortLabel: "AGY",
    cliBin: "agy",
    accentColor: "purple",
    capabilities: {
      modes: ["print-stream-json", "conversation-resume"],
      structuredStream: "--output-format stream-json",
      supportsSandbox: true,
      supportsEffort: true,
      supportsReview: false,
      supportsToolsFilter: false,
      supportsPermissionMode: true,
      nativeNameSync: false,
    },
    buildCliCommands({ sessionId, cwd } = {}) {
      return {
        resume_interactive: sessionId ? `agy --conversation ${sessionId}` : null,
        resume_short: sessionId ? `agy -r ${sessionId}` : null,
        picker: "agy conversations list",
        cwd: cwd || null,
      };
    },
    buildShellResume({ runtime, sessionId, label } = {}) {
      const cmdArgs = [...(runtime?.baseArgs || [])];
      if (sessionId) cmdArgs.push("--conversation", sessionId);
      else cmdArgs.push("--continue");
      return {
        cmdArgs,
        humanCommand: sessionId ? `agy --conversation ${sessionId}` : "agy --continue",
        banner: `[cli-agent] 接管 Antigravity 会话: ${label} (${sessionId || "latest"})`,
        color: "Magenta",
      };
    },
  },
];

for (const adapter of BUILTIN_ADAPTERS) {
  ADAPTERS.set(adapter.id, adapter);
}

export function registerAgentAdapter(adapter) {
  if (!adapter || !adapter.id) {
    throw new Error("Adapter must define an id.");
  }
  ADAPTERS.set(adapter.id, adapter);
}

export function getAgentAdapter(agentId) {
  return ADAPTERS.get(agentId) || null;
}

export function isSupportedAgent(agentId) {
  return ADAPTERS.has(agentId);
}

export function listAgentIds() {
  return [...ADAPTERS.keys()];
}

export function listAgentCatalog() {
  return [...ADAPTERS.values()].map((a) => ({
    id: a.id,
    name: a.name,
    short_label: a.shortLabel,
    cli_bin: a.cliBin,
    accent_color: a.accentColor,
    capabilities: a.capabilities,
  }));
}

export function formatAgentDisplayName(agentId) {
  return ADAPTERS.get(agentId)?.name || String(agentId || "Agent");
}

export function formatAgentShortLabel(agentId) {
  return ADAPTERS.get(agentId)?.shortLabel || String(agentId || "AG").slice(0, 3).toUpperCase();
}
