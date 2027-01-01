import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const app = new App({ name: "cli-agent-monitor", version: "0.5.2" }, {});

// Dual transport: MCP Apps postMessage when embedded in a host iframe (Antigravity / Codex Desktop / Claude Desktop),
// or authenticated loopback HTTP (`/api/tool`) when opened via the built-in Local Web Monitor (`cli-agent-web`).
const MONITOR_TOKEN_STORAGE_KEY = "cli-agent-monitor-token";
const urlParams = new URLSearchParams(window.location.search || "");
let webMonitorToken = urlParams.get("token") || "";
if (!webMonitorToken) {
  try {
    webMonitorToken = window.sessionStorage?.getItem(MONITOR_TOKEN_STORAGE_KEY) || "";
  } catch {
    // ignore in sandboxed iframes without sessionStorage
  }
}
const isHttpOrigin = window.location.protocol === "http:" || window.location.protocol === "https:";
let transportMode = isHttpOrigin && (webMonitorToken || window.parent === window) ? "http" : "mcp-app";
if (webMonitorToken) {
  try {
    window.sessionStorage?.setItem(MONITOR_TOKEN_STORAGE_KEY, webMonitorToken);
  } catch {
    // ignore
  }
  if (urlParams.has("token") && window.history?.replaceState) {
    try {
      const cleanUrl = `${window.location.pathname}${window.location.hash || ""}`;
      window.history.replaceState(null, "", cleanUrl);
    } catch {
      // ignore in restricted sandbox frames
    }
  }
}

async function callTool(name, args = {}) {
  if (transportMode === "http") {
    const resp = await fetch("/api/tool", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        ...(webMonitorToken ? { "X-Monitor-Token": webMonitorToken } : {}),
      },
      body: JSON.stringify({ name, arguments: args }),
    });
    const data = await resp.json().catch(() => ({ isError: true, error: `HTTP ${resp.status}` }));
    if (!resp.ok && !data?.isError) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: data?.error || `HTTP ${resp.status}` }) }],
        structuredContent: { error: data?.error || `HTTP ${resp.status}` },
      };
    }
    return data;
  }
  return app.callServerTool({ name, arguments: args });
}

const DEFAULT_AGENT_CATALOG = [
  { id: "codex", name: "Codex", short_label: "CX" },
  { id: "pi", name: "Pi", short_label: "PI" },
  { id: "agy", name: "Antigravity", short_label: "AGY" },
];

function getAgentCatalog(snap = state.snapshot) {
  if (Array.isArray(snap?.agent_catalog) && snap.agent_catalog.length > 0) {
    return snap.agent_catalog;
  }
  return DEFAULT_AGENT_CATALOG;
}

function getAgentMeta(agentId) {
  return (
    getAgentCatalog().find((a) => a.id === agentId) || {
      id: agentId || "agent",
      name: String(agentId || "Agent"),
      short_label: String(agentId || "AG").slice(0, 3).toUpperCase(),
    }
  );
}

const state = {
  snapshot: null,
  viewMode: "terminal", // "terminal" | "overview"
  agentFilter: "all",
  onlyRunning: false,
  selectedWorkerId: null,
  selectedSessionKey: null,
  pinnedHistoricalRun: false,
  lastTabsSig: "",
  autoRefresh: true,
  showThinking: true,
  autoFollow: true,
  hasUnreadBelow: false,
  busySnapshot: false,
  busyStream: false,
  manualRefreshing: false,
  sendingPrompt: false,
  snapshotSeq: 0,
  streamReqSeq: 0,
  snapshotTimer: null,
  streamTimer: null,
  // Incremental terminal buffer state for currently rendered worker
  termWorkerId: null,
  termNextSeq: 0,
  termMeta: null, // { agent, status, session_name, session_id, cwd, elapsed_sec, turns, usage, error, cli_commands, command_line }
  termEntries: [],
  termLive: { thinking: "", text: "", active_tools: [] },
  renderedWorkerId: null,
  renderedCount: 0,
  streamUnsupported: false,
  streamError: null,
  promptDraft: "",
  toastText: "",
  toastTimer: null,
};

function matchesFilter(item) {
  if (!item) return false;
  if (state.agentFilter !== "all" && item.agent !== state.agentFilter) return false;
  if (state.onlyRunning && item.status !== "running") return false;
  return true;
}

function esc(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtTime(iso) {
  if (!iso) return "--:--:--";
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return String(iso).slice(11, 19);
  }
}

function fmtUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const inp = usage.input_tokens ?? usage.input ?? null;
  const out = usage.output_tokens ?? usage.output ?? null;
  const tot = usage.totalTokens ?? usage.total_tokens ?? null;
  if (inp != null || out != null) return `in ${inp ?? 0} / out ${out ?? 0}`;
  if (tot != null) return `total ${tot}`;
  return null;
}

function statusLabel(status) {
  const map = {
    running: "运行中",
    completed: "已完成",
    failed: "失败",
    stopped: "已停止",
    timed_out: "超时",
  };
  return map[status] || status || "未知";
}

function showToast(msg) {
  state.toastText = msg;
  const el = document.getElementById("toast");
  if (el) {
    el.textContent = msg;
    el.classList.add("show");
  }
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    state.toastText = "";
    const cur = document.getElementById("toast");
    if (cur) cur.classList.remove("show");
  }, 2400);
}

async function copyText(text) {
  if (!text) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      showToast(`已复制: ${text}`);
      return;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
    showToast(`已复制: ${text}`);
  } catch {
    showToast("复制失败，请手动选中复制");
  }
}

function extractStructured(result) {
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent;
  }
  const text = result.content?.[0]?.text;
  if (typeof text === "string" && text.trim().startsWith("{")) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  return null;
}

function buildTabs(snap) {
  if (!snap) return [];
  const sessions = Array.isArray(snap.sessions) ? snap.sessions : [];
  const workers = Array.isArray(snap.workers) ? snap.workers : [];
  const tabs = [];
  const coveredWorkers = new Set();

  for (const s of sessions) {
    if (!matchesFilter(s)) continue;
    const wid = s.active_worker_id || s.last_worker_id || "";
    if (wid) coveredWorkers.add(wid);
    tabs.push({
      id: `sess::${s.agent}::${s.session_name}`,
      kind: "session",
      agent: s.agent,
      title: s.session_name,
      status: s.status,
      workerId: wid,
      sessionName: s.session_name,
      runCount: s.run_count || 1,
      cwd: s.cwd || "",
    });
  }

  // Also include ephemeral / unbound workers as tabs so nothing is hidden
  for (const w of workers) {
    if (!matchesFilter(w)) continue;
    if (w.session_name) continue;
    if (coveredWorkers.has(w.worker_id)) continue;
    tabs.push({
      id: `wrk::${w.worker_id}`,
      kind: "worker",
      agent: w.agent,
      title: w.label || w.worker_id,
      status: w.status,
      workerId: w.worker_id,
      sessionName: null,
      runCount: 1,
      cwd: w.cwd || "",
    });
  }

  // Sort running tabs first, preserving relative recency
  tabs.sort((a, b) => {
    const aRun = a.status === "running" ? 0 : 1;
    const bRun = b.status === "running" ? 0 : 1;
    return aRun - bRun;
  });

  return tabs;
}

function renderStatusBadge(status) {
  const s = status || "unknown";
  return `<span class="badge status-${esc(s)}"><span class="dot"></span>${esc(statusLabel(s))}</span>`;
}

function renderAgentPill(agent, short = false) {
  const meta = getAgentMeta(agent);
  const label = short ? meta.short_label : meta.name;
  return `<span class="agent-pill agent-${esc(agent)}">${esc(label)}</span>`;
}

function renderEntryHtml(entry) {
  const ts = `<span class="t-ts">${esc(fmtTime(entry.ts))}</span>`;
  const kind = entry.kind;
  const meta = entry.meta || {};

  if (kind === "turn") {
    return `<div class="t-turn" data-seq="${entry.seq}"><span>${esc(entry.title || "Turn")}</span>${ts}</div>`;
  }

  if (kind === "turn_done") {
    return `<div class="t-line t-turn-done" data-seq="${entry.seq}">${ts}<span class="t-ok">✓</span><span>${esc(entry.title || "")}</span></div>`;
  }

  if (kind === "system") {
    return `<div class="t-line t-sys" data-seq="${entry.seq}">${ts}<span class="t-sys-mark">ℹ</span><span>${esc(entry.title || entry.body || "")}</span></div>`;
  }

  if (kind === "user") {
    const body = entry.body || "";
    if (meta.collapsedByDefault || body.length > 260) {
      return `
        <details class="t-block t-user" data-seq="${entry.seq}">
          <summary>${ts}<span class="t-prompt-mark">❯</span><span class="t-sum-text">${esc(body.replace(/\s+/g, " ").slice(0, 120))}…</span></summary>
          <pre class="t-pre">${esc(body)}</pre>
        </details>
      `;
    }
    return `<div class="t-block t-user" data-seq="${entry.seq}"><div class="t-block-head">${ts}<span class="t-prompt-mark">❯</span><span>Prompt</span></div><pre class="t-pre">${esc(body)}</pre></div>`;
  }

  if (kind === "thinking") {
    const hiddenCls = state.showThinking ? "" : "is-hidden-thinking";
    const body = entry.body || "";
    const isLong = body.length > 420 || body.split("\n").length > 6;
    if (isLong) {
      return `
        <details class="t-block t-thinking ${hiddenCls}" data-seq="${entry.seq}" data-kind="thinking">
          <summary>${ts}<span class="t-think-tag">思考</span><span class="t-sum-text">${esc(body.replace(/\s+/g, " ").slice(0, 110))}…</span></summary>
          <pre class="t-pre t-pre-think">${esc(body)}</pre>
        </details>
      `;
    }
    return `<div class="t-block t-thinking ${hiddenCls}" data-seq="${entry.seq}" data-kind="thinking"><div class="t-block-head">${ts}<span class="t-think-tag">思考</span></div><pre class="t-pre t-pre-think">${esc(body)}</pre></div>`;
  }

  if (kind === "cmd_start") {
    return `<div class="t-line t-cmd-start" data-seq="${entry.seq}">${ts}<span class="t-ps-sym">PS&gt;</span><code class="t-cmd-text">${esc(entry.title || "")}</code></div>`;
  }

  if (kind === "tool_start") {
    return `<div class="t-line t-tool-start" data-seq="${entry.seq}">${ts}<span class="t-tool-sym">⚙</span><span class="t-cmd-text">${esc(entry.title || "")}</span></div>`;
  }

  if (kind === "cmd_done" || kind === "tool_done" || kind === "file_change") {
    const isErr = Boolean(meta.isError);
    const dur = meta.durationMs != null ? `<span class="t-dur">${esc(meta.durationMs)}ms</span>` : "";
    const exitBadge =
      meta.exitCode != null
        ? `<span class="t-code ${isErr ? "t-err-badge" : "t-ok-badge"}">exit ${esc(meta.exitCode)}</span>`
        : `<span class="t-code ${isErr ? "t-err-badge" : "t-ok-badge"}">${isErr ? "ERR" : "OK"}</span>`;
    const body = entry.body || "";
    const icon = kind === "cmd_done" ? "$" : kind === "file_change" ? "✎" : "⚙";
    const cls = kind === "file_change" ? "t-file" : kind === "cmd_done" ? "t-cmd" : "t-tool";

    if (!body) {
      return `<div class="t-line ${cls} ${isErr ? "is-err" : ""}" data-seq="${entry.seq}">${ts}<span class="t-icon">${icon}</span><span class="t-cmd-text">${esc(entry.title || "")}</span>${exitBadge}${dur}</div>`;
    }

    const lineCount = body.split("\n").length;
    const openByDefault =
      isErr || (!meta.collapsedByDefault && (kind === "file_change" || (kind === "cmd_done" && lineCount <= 14 && body.length <= 1200)));
    const sizeHint = meta.outputChars ? `<span class="t-dur">${esc(meta.outputChars)}ch</span>` : "";
    return `
      <details class="t-block ${cls} ${isErr ? "is-err" : ""}" data-seq="${entry.seq}" ${openByDefault ? "open" : ""}>
        <summary>${ts}<span class="t-icon">${icon}</span><span class="t-sum-text">${esc(entry.title || "")}</span>${exitBadge}${dur}${sizeHint}</summary>
        <pre class="t-pre t-pre-out">${esc(body)}</pre>
      </details>
    `;
  }

  if (kind === "commentary") {
    return `<div class="t-block t-commentary" data-seq="${entry.seq}"><div class="t-block-head">${ts}<span class="t-agent-tag">${esc(entry.title || "Agent")}</span></div><div class="t-prose">${esc(entry.body || "")}</div></div>`;
  }

  if (kind === "assistant") {
    return `<div class="t-block t-assistant" data-seq="${entry.seq}"><div class="t-block-head">${ts}<span class="t-agent-tag is-final">${esc(entry.title || "回复")}</span></div><pre class="t-pre t-pre-assistant">${esc(entry.body || "")}</pre></div>`;
  }

  if (kind === "stderr" || kind === "warn") {
    return `<div class="t-line t-warn" data-seq="${entry.seq}">${ts}<span class="t-warn-tag">${kind === "stderr" ? "stderr" : "WARN"}</span><span class="t-warn-text">${esc(entry.title ? `${entry.title}${entry.body ? `: ${entry.body}` : ""}` : entry.body || "")}</span></div>`;
  }

  if (kind === "error") {
    return `<div class="t-block t-error" data-seq="${entry.seq}"><div class="t-block-head">${ts}<span class="t-err-badge">ERROR</span><span>${esc(entry.title || "")}</span></div>${entry.body ? `<pre class="t-pre">${esc(entry.body)}</pre>` : ""}</div>`;
  }

  return `<div class="t-line t-stdout" data-seq="${entry.seq}">${ts}<span class="t-cmd-text">${esc(entry.body || entry.title || "")}</span></div>`;
}

function renderLiveAreaHtml() {
  const meta = state.termMeta;
  const live = state.termLive || { thinking: "", text: "", active_tools: [] };
  const isRunning = meta?.status === "running";
  const parts = [];

  if (Array.isArray(live.active_tools) && live.active_tools.length > 0) {
    for (const t of live.active_tools) {
      parts.push(`
        <div class="t-live-tool">
          <div class="t-live-tool-head">
            <span class="spinner" aria-hidden="true"></span>
            <span class="t-live-tool-name">${esc(t.name)}</span>
            <span class="t-live-tool-title">${esc(t.title || "")}</span>
            <span class="t-dur">${esc(t.running_sec ?? 0)}s</span>
          </div>
          ${t.partial ? `<pre class="t-pre t-pre-out">${esc(t.partial)}</pre>` : ""}
        </div>
      `);
    }
  }

  if (live.thinking && state.showThinking) {
    parts.push(`
      <div class="t-block t-thinking t-live-streaming">
        <div class="t-block-head"><span class="pulse"></span><span class="t-think-tag">实时思考中…</span></div>
        <pre class="t-pre t-pre-think">${esc(live.thinking)}<span class="cursor-block">▋</span></pre>
      </div>
    `);
  }

  if (live.text) {
    parts.push(`
      <div class="t-block t-assistant t-live-streaming">
        <div class="t-block-head"><span class="pulse"></span><span class="t-agent-tag is-final">实时输出中…</span></div>
        <pre class="t-pre t-pre-assistant">${esc(live.text)}<span class="cursor-block">▋</span></pre>
      </div>
    `);
  } else if (isRunning && parts.length === 0) {
    parts.push(`<div class="t-live-wait"><span class="spinner" aria-hidden="true"></span><span>等待 CLI 事件输出…</span><span class="cursor-block">▋</span></div>`);
  }

  return parts.join("");
}

function isNearBottom(scroller) {
  if (!scroller) return true;
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 48;
}

function scrollToBottom(scroller) {
  if (!scroller) return;
  scroller.scrollTop = scroller.scrollHeight;
  state.hasUnreadBelow = false;
  const pill = document.getElementById("scrollBottomBtn");
  if (pill) pill.hidden = true;
}

function syncTerminalDom({ forceFull = false } = {}) {
  const screen = document.getElementById("termScreen");
  const banner = document.getElementById("termBanner");
  const logEl = document.getElementById("termLog");
  const liveEl = document.getElementById("termLive");
  if (!screen || !banner || !logEl || !liveEl) return;

  const meta = state.termMeta;
  if (!meta) {
    banner.innerHTML = "";
    if (state.streamError) {
      logEl.innerHTML = `<div class="t-block t-error"><div class="t-block-head"><span class="t-err-badge">ERROR</span><span>终端流加载失败</span></div><pre class="t-pre">${esc(state.streamError)}</pre></div>`;
    } else if (state.selectedWorkerId) {
      logEl.innerHTML = `<div class="t-live-wait"><span class="spinner" aria-hidden="true"></span><span>正在加载 ${esc(state.selectedWorkerId)} 的终端流…</span></div>`;
    } else {
      logEl.innerHTML = `<div class="t-empty">请选择顶部会话标签，或先用 <code>start_worker</code> 启动一个 Codex / Pi 任务。</div>`;
    }
    liveEl.innerHTML = "";
    state.renderedWorkerId = null;
    state.renderedCount = 0;
    return;
  }

  const wasAtBottom = state.autoFollow && isNearBottom(screen);

  // Update prompt header banner
  const usageStr = fmtUsage(meta.usage);
  const compatNotice = state.streamUnsupported
    ? `<div class="t-compat-notice">当前 <code>cli-agent</code> MCP 进程仍是旧版本，已自动降级显示实时事件与回复。等当前运行任务结束后，在 Antigravity MCP 设置中刷新 <code>cli-agent</code> 即可启用完整终端流与 PowerShell 7 接管。</div>`
    : state.streamError
      ? `<div class="t-compat-notice is-err">终端流增量拉取异常：${esc(state.streamError)}</div>`
      : "";
  banner.innerHTML = `
    <div class="t-banner-cmd">
      <span class="t-ps-cwd">PS ${esc(meta.cwd || ".")}&gt;</span>
      <code class="t-banner-line">${esc(meta.command_line || meta.cli_commands?.resume_interactive || meta.agent)}</code>
    </div>
    <div class="t-banner-meta">
      <span>${esc(meta.worker_id)}</span>
      <span>·</span>
      <span>session=${esc(meta.session_id || "initializing")}</span>
      <span>·</span>
      <span class="num">${esc(meta.elapsed_sec ?? 0)}s</span>
      <span>·</span>
      <span class="num">${esc(meta.turns ?? 0)} 轮</span>
      ${usageStr ? `<span>·</span><span class="num">${esc(usageStr)}</span>` : ""}
    </div>
    ${compatNotice}
  `;

  const needReset = forceFull || state.renderedWorkerId !== state.termWorkerId || state.renderedCount > state.termEntries.length;
  if (needReset) {
    logEl.innerHTML = state.termEntries.map(renderEntryHtml).join("");
    state.renderedWorkerId = state.termWorkerId;
    state.renderedCount = state.termEntries.length;
  } else if (state.termEntries.length > state.renderedCount) {
    const frag = document.createElement("div");
    frag.innerHTML = state.termEntries.slice(state.renderedCount).map(renderEntryHtml).join("");
    while (frag.firstChild) {
      logEl.appendChild(frag.firstChild);
    }
    state.renderedCount = state.termEntries.length;
  }

  liveEl.innerHTML = renderLiveAreaHtml();

  if (wasAtBottom || needReset) {
    if (state.autoFollow) {
      scrollToBottom(screen);
    }
  } else {
    state.hasUnreadBelow = true;
    const pill = document.getElementById("scrollBottomBtn");
    if (pill) pill.hidden = false;
  }
}

function applyTerminalStreamPayload(stream, { replace = false } = {}) {
  if (!stream || !stream.worker_id) return;
  const switched = state.termWorkerId !== stream.worker_id;
  state.termWorkerId = stream.worker_id;
  state.termMeta = {
    worker_id: stream.worker_id,
    agent: stream.agent,
    mode: stream.mode,
    status: stream.status,
    session_name: stream.session_name,
    session_id: stream.session_id,
    cwd: stream.cwd,
    elapsed_sec: stream.elapsed_sec,
    idle_sec: stream.idle_sec,
    turns: stream.turns,
    event_count: stream.event_count,
    usage: stream.usage,
    error: stream.error,
    cli_commands: stream.cli_commands,
    command_line: stream.command_line,
  };
  state.termLive = stream.live_stream || { thinking: "", text: "", active_tools: [] };

  const incoming = Array.isArray(stream.entries) ? stream.entries : [];
  if (replace || switched || stream.reset || state.termNextSeq === 0) {
    state.termEntries = incoming;
    state.renderedWorkerId = null;
    state.renderedCount = 0;
  } else if (incoming.length > 0) {
    const existingMax = state.termEntries.length > 0 ? state.termEntries[state.termEntries.length - 1].seq : 0;
    for (const item of incoming) {
      if (item.seq > existingMax) {
        state.termEntries.push(item);
      }
    }
    if (state.termEntries.length > 600) {
      state.termEntries = state.termEntries.slice(-600);
      state.renderedCount = 0;
    }
  }
  state.termNextSeq = stream.next_seq ?? state.termNextSeq;
}

function buildFallbackStreamFromWorker(detail) {
  if (!detail || !detail.worker_id) return null;
  const entries = [];
  let seq = 0;
  const push = (kind, title, body = "", ts = null, meta = null) => {
    seq += 1;
    entries.push({ seq, ts: ts || detail.updated_at || new Date().toISOString(), kind, title, body, ...(meta ? { meta } : {}) });
  };

  if (Array.isArray(detail.recent_events) && detail.recent_events.length > 0) {
    for (const ev of detail.recent_events) {
      if (!ev) continue;
      if (typeof ev === "string") {
        push("stdout", "", ev);
        continue;
      }
      const evType = String(ev.type || ev.kind || "event");
      const summary = ev.summary || ev.message || ev.text || ev.detail || "";
      if (/error|fail/i.test(evType)) {
        push("error", evType, summary, ev.ts);
      } else if (/tool|cmd|exec/i.test(evType)) {
        push("tool_start", summary || evType, "", ev.ts);
      } else if (/turn/i.test(evType)) {
        push("turn_done", summary || evType, "", ev.ts);
      } else {
        push("system", `${evType}${summary ? ` · ${summary}` : ""}`, "", ev.ts);
      }
    }
  } else if (Array.isArray(detail.recent_tools) && detail.recent_tools.length > 0) {
    for (const t of detail.recent_tools) {
      const label = typeof t === "string" ? t : `${t.name || "tool"}${t.summary ? ` ${t.summary}` : ""}`;
      push("tool_done", label, "", t?.ts || null, { isError: Boolean(t?.is_error) });
    }
  }

  if (detail.last_message) {
    push(
      "assistant",
      `${getAgentMeta(detail.agent).name} 最新输出`,
      String(detail.last_message),
      detail.updated_at || null
    );
  }

  if (Array.isArray(detail.stderr_tail) && detail.stderr_tail.length > 0) {
    for (const line of detail.stderr_tail) {
      if (line) push("stderr", "", String(line));
    }
  }

  if (detail.error) {
    push("error", "Worker 错误", String(detail.error));
  }

  const activeTools = Array.isArray(detail.active_tools)
    ? detail.active_tools.map((t, idx) =>
        typeof t === "string"
          ? { id: `legacy-${idx}`, name: t, title: "", running_sec: 0, partial: "" }
          : {
              id: t.id || `legacy-${idx}`,
              name: t.name || "tool",
              title: t.title || t.summary || "",
              running_sec: t.running_sec ?? 0,
              partial: t.partial || "",
            }
      )
    : [];

  return {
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
    command_line: detail.cli_commands?.resume_interactive || detail.agent,
    reset: true,
    has_more: false,
    next_seq: seq,
    entries,
    live_stream: {
      thinking: "",
      text: "",
      active_tools: activeTools,
    },
  };
}

function renderOverviewHtml(snap) {
  let sessions = Array.isArray(snap.sessions) ? snap.sessions.filter(matchesFilter) : [];
  let workers = Array.isArray(snap.workers) ? snap.workers.filter(matchesFilter) : [];

  const sessionsHtml =
    sessions.length === 0
      ? `<div class="empty-card">暂无匹配的命名会话。</div>`
      : sessions
          .map((s) => {
            const wid = s.active_worker_id || s.last_worker_id || "";
            const isSel = state.selectedWorkerId && wid === state.selectedWorkerId;
            const resumeCmd = s.cli_commands?.resume_interactive || "";
            return `
              <article class="session-card ${isSel ? "selected" : ""}" data-action="open-session-term" data-worker="${esc(wid)}" data-session="${esc(s.session_name)}" data-agent="${esc(s.agent)}">
                <div class="card-top">
                  <div class="card-title-row">
                    ${renderAgentPill(s.agent)}
                    <strong class="session-name" title="${esc(s.session_name)}">${esc(s.session_name)}</strong>
                  </div>
                  ${renderStatusBadge(s.status)}
                </div>
                <div class="meta-line">
                  <span class="num">第 ${esc(s.run_count || 1)} 轮</span>
                  <span>·</span>
                  <span class="num">${s.elapsed_sec != null ? `${esc(s.elapsed_sec)}s` : fmtTime(s.updated_at)}</span>
                  ${s.native_synced ? `<span>·</span><span class="sync-ok">CLI可见</span>` : ""}
                </div>
                <div class="cwd-line" title="${esc(s.cwd || "")}">${esc(s.cwd || "")}</div>
                ${
                  s.active_tool
                    ? `<div class="active-tool-bar"><span class="pulse"></span>正在执行: ${esc(s.active_tool)}</div>`
                    : s.last_error
                      ? `<div class="err-line">${esc(s.last_error)}</div>`
                      : s.last_message_preview
                        ? `<div class="preview-line">${esc(s.last_message_preview)}</div>`
                        : ""
                }
                <div class="card-actions">
                  <button type="button" class="btn-mini btn-accent" data-action="open-session-term" data-worker="${esc(wid)}" data-session="${esc(s.session_name)}" data-agent="${esc(s.agent)}">查看终端流</button>
                  <button type="button" class="btn-mini" data-action="open-shell" data-mode="resume" data-worker="${esc(wid)}" data-session="${esc(s.session_name)}" data-agent="${esc(s.agent)}">PowerShell 7</button>
                  ${resumeCmd ? `<button type="button" class="btn-mini btn-ghost" data-action="copy" data-copy="${esc(resumeCmd)}">复制命令</button>` : ""}
                </div>
              </article>
            `;
          })
          .join("");

  const workersHtml =
    workers.length === 0
      ? `<div class="empty-card">当前无匹配运行记录。</div>`
      : workers
          .slice(0, 16)
          .map((w) => {
            const isSel = state.selectedWorkerId === w.worker_id;
            return `
              <button type="button" class="worker-row ${isSel ? "selected" : ""}" data-action="open-worker-term" data-worker="${esc(w.worker_id)}">
                <div class="worker-row-main">
                  ${renderAgentPill(w.agent, true)}
                  <span class="worker-title">${esc(w.session_name || w.label || w.worker_id)}</span>
                  ${w.reused_session ? `<span class="tag-reuse">续跑</span>` : ""}
                </div>
                <div class="worker-row-sub">
                  ${renderStatusBadge(w.status)}
                  <span class="mono num">${esc(w.elapsed_sec)}s · ${esc(w.turns)}轮</span>
                </div>
              </button>
            `;
          })
          .join("");

  return `
    <div class="overview-wrap">
      <div class="overview-section">
        <div class="col-heading">命名会话 (${sessions.length})</div>
        <div class="sessions-grid">${sessionsHtml}</div>
      </div>
      <div class="overview-section">
        <div class="col-heading">最近运行记录 (${workers.length})</div>
        <div class="workers-list">${workersHtml}</div>
      </div>
    </div>
  `;
}

function updateDynamicHeaderParts() {
  const snap = state.snapshot;
  if (!snap) return;
  const summary = snap.summary || { running_workers: 0, total_sessions: 0 };
  const pill = document.getElementById("runningPill");
  if (pill) {
    pill.className = `running-pill ${summary.running_workers > 0 ? "is-active" : ""}`;
    pill.innerHTML = `<span class="dot"></span><span class="num">${esc(summary.running_workers)}</span> 运行中`;
  }
  const refBtn = document.getElementById("refreshBtn");
  if (refBtn) {
    refBtn.disabled = state.manualRefreshing;
    refBtn.textContent = state.manualRefreshing ? "刷新中…" : "刷新";
  }

  // Update tab strip ONLY when tab list or active selection actually changed (preserves focus & scroll).
  const tabList = document.getElementById("sessionTablist");
  if (tabList) {
    const tabs = buildTabs(snap);
    const activeWid = state.selectedWorkerId || state.termMeta?.worker_id || null;
    const sig = tabs
      .map((t) => `${t.id}:${t.workerId}:${t.status}:${Boolean(activeWid && t.workerId === activeWid)}`)
      .join("|");
    if (sig !== state.lastTabsSig) {
      state.lastTabsSig = sig;
      tabList.innerHTML =
        tabs.length === 0
          ? `<div class="tabs-empty">暂无会话</div>`
          : tabs
              .map((t) => {
                const isSelected = Boolean(activeWid && t.workerId === activeWid);
                return `
                  <button
                    type="button"
                    role="tab"
                    class="session-tab"
                    aria-selected="${isSelected ? "true" : "false"}"
                    data-action="select-tab"
                    data-worker="${esc(t.workerId)}"
                    data-session="${esc(t.sessionName || "")}"
                    data-agent="${esc(t.agent)}"
                    title="${esc(`${t.agent} · ${t.title} (${statusLabel(t.status)})\n${t.cwd}`)}"
                  >
                    <span class="tab-dot status-${esc(t.status)}"></span>
                    ${renderAgentPill(t.agent, true)}
                    <span class="tab-label">${esc(t.title)}</span>
                  </button>
                `;
              })
              .join("");
    }
  }

  // Update terminal action toolbar + bottom bar state
  const meta = state.termMeta;
  const statusSlot = document.getElementById("termStatusSlot");
  if (statusSlot) {
    statusSlot.innerHTML = meta ? renderStatusBadge(meta.status) : "";
  }
  const stopBtn = document.getElementById("termStopBtn");
  if (stopBtn) {
    stopBtn.hidden = meta?.status !== "running";
    stopBtn.dataset.worker = meta?.worker_id || "";
  }
  const openShellBtn = document.getElementById("openShellBtn");
  if (openShellBtn) {
    openShellBtn.disabled = !meta;
    openShellBtn.dataset.worker = meta?.worker_id || "";
    openShellBtn.dataset.session = meta?.session_name || "";
    openShellBtn.dataset.agent = meta?.agent || "";
  }
  const openDirBtn = document.getElementById("openDirBtn");
  if (openDirBtn) {
    openDirBtn.disabled = !meta;
    openDirBtn.dataset.worker = meta?.worker_id || "";
    openDirBtn.dataset.session = meta?.session_name || "";
    openDirBtn.dataset.agent = meta?.agent || "";
  }
  const copyCmdBtn = document.getElementById("copyCmdBtn");
  if (copyCmdBtn) {
    const cmd = meta?.cli_commands?.resume_interactive || "";
    copyCmdBtn.disabled = !cmd;
    copyCmdBtn.dataset.copy = cmd;
  }

  // Update run selector (if multiple workers belong to this session)
  const runSelect = document.getElementById("runSelect");
  if (runSelect && meta) {
    const allWorkers = Array.isArray(snap.workers) ? snap.workers : [];
    const sameSessionWorkers = meta.session_name
      ? allWorkers.filter((w) => w.session_name === meta.session_name && w.agent === meta.agent)
      : allWorkers.filter((w) => w.worker_id === meta.worker_id);
    if (sameSessionWorkers.length > 1) {
      runSelect.hidden = false;
      runSelect.innerHTML = sameSessionWorkers
        .map(
          (w, idx) =>
            `<option value="${esc(w.worker_id)}" ${w.worker_id === meta.worker_id ? "selected" : ""}>#${sameSessionWorkers.length - idx} ${esc(statusLabel(w.status))} (${esc(w.elapsed_sec)}s)</option>`
        )
        .join("");
    } else {
      runSelect.hidden = true;
    }
  }

  // Update composer bar status without destroying focus when user is typing
  const composerInput = document.getElementById("composerInput");
  const composerSend = document.getElementById("composerSend");
  const composerRunningHint = document.getElementById("composerRunningHint");
  const composerForm = document.getElementById("composerForm");
  if (composerForm && composerRunningHint && composerInput && composerSend) {
    const isRunning = meta?.status === "running";
    const canResume = Boolean(meta && !isRunning && (meta.session_id || meta.session_name));
    composerRunningHint.hidden = !isRunning;
    composerForm.hidden = isRunning;
    if (isRunning) {
      const activeTool = state.termLive?.active_tools?.[0];
      composerRunningHint.innerHTML = `
        <span class="pulse"></span>
        <span class="running-hint-text">${
          activeTool
            ? `正在执行: ${esc(activeTool.name)} — ${esc(activeTool.title || "")}`
            : `${esc(getAgentMeta(meta.agent).name)} 正在实时执行中…`
        }</span>
      `;
    } else {
      composerInput.disabled = !canResume || state.sendingPrompt;
      composerSend.disabled = !canResume || state.sendingPrompt;
      composerInput.placeholder = canResume
        ? `向 ${meta.session_name || meta.worker_id} 发送续跑指令 (Enter 发送)…`
        : "选择一个已完成的会话后可在此直接续跑…";
      composerSend.textContent = state.sendingPrompt ? "启动中…" : "续跑";
    }
  }
}

function renderFullShell() {
  const root = document.getElementById("app");
  if (!root) return;

  const snap = state.snapshot;
  if (!snap) {
    root.innerHTML = `<div class="empty-state">正在连接 CLI Agent 实时监控服务…</div>`;
    return;
  }

  const summary = snap.summary || { running_workers: 0, total_workers: 0, total_sessions: 0 };
  const isTerminal = state.viewMode === "terminal";

  root.innerHTML = `
    <div class="workbench">
      <header class="topbar">
        <div class="brand">
          <span class="brand-title">CLI Agent</span>
          <span id="runningPill" class="running-pill ${summary.running_workers > 0 ? "is-active" : ""}">
            <span class="dot"></span><span class="num">${esc(summary.running_workers)}</span> 运行中
          </span>
        </div>
        <div class="controls">
          <div class="segmented" role="group" aria-label="视图切换">
            <button type="button" class="seg-btn ${isTerminal ? "active" : ""}" data-action="set-view" data-view="terminal">终端流</button>
            <button type="button" class="seg-btn ${!isTerminal ? "active" : ""}" data-action="set-view" data-view="overview">总览</button>
          </div>
          <label class="toggle-wrap" title="运行中 600ms 增量拉取终端流">
            <input type="checkbox" id="autoRefreshToggle" ${state.autoRefresh ? "checked" : ""} />
            <span>实时</span>
          </label>
          <button type="button" id="refreshBtn" class="btn-mini" data-action="refresh" ${state.manualRefreshing ? "disabled" : ""}>${state.manualRefreshing ? "刷新中…" : "刷新"}</button>
        </div>
      </header>

      <div class="tabstrip-row">
        <div id="sessionTablist" class="tablist" role="tablist" aria-label="CLI 会话标签页"></div>
        <div class="tabstrip-filters">
          <button type="button" class="chip-mini ${state.agentFilter === "all" ? "active" : ""}" data-action="filter-agent" data-agent="all">全</button>
          ${getAgentCatalog(snap)
            .map(
              (a) =>
                `<button type="button" class="chip-mini ${state.agentFilter === a.id ? "active" : ""}" data-action="filter-agent" data-agent="${esc(a.id)}" title="${esc(a.name)}">${esc(a.short_label)}</button>`
            )
            .join("")}
          <button type="button" class="chip-mini ${state.onlyRunning ? "active" : ""}" data-action="toggle-running" title="仅显示运行中">活</button>
        </div>
      </div>

      ${
        isTerminal
          ? `
        <div class="term-toolbar">
          <div class="term-toolbar-left">
            <span id="termStatusSlot"></span>
            <select id="runSelect" class="run-select" hidden aria-label="切换该会话的历史轮次"></select>
            <button type="button" class="chip-mini ${state.showThinking ? "active" : ""}" data-action="toggle-thinking" title="显示或隐藏思考过程">思考</button>
            <button type="button" class="chip-mini ${state.autoFollow ? "active" : ""}" data-action="toggle-follow" title="新输出自动滚到底部">跟随</button>
          </div>
          <div class="term-toolbar-right">
            <button type="button" id="openShellBtn" class="btn-mini btn-accent" data-action="open-shell" data-mode="resume" title="在 Windows Terminal / PowerShell 7 中直接接管此会话">PowerShell 7</button>
            <button type="button" id="openDirBtn" class="btn-mini btn-ghost" data-action="open-shell" data-mode="shell" title="在 PowerShell 7 中打开项目目录">目录</button>
            <button type="button" id="copyCmdBtn" class="btn-mini btn-ghost" data-action="copy" title="复制 CLI 接管命令">复制</button>
            <button type="button" id="termStopBtn" class="btn-danger" data-action="stop-worker" hidden>终止</button>
          </div>
        </div>

        <div class="term-stage">
          <div id="termScreen" class="term-screen" tabindex="0" role="log" aria-live="polite" aria-label="CLI 实时输出终端">
            <div id="termBanner" class="t-banner"></div>
            <div id="termLog" class="t-log"></div>
            <div id="termLive" class="t-live"></div>
          </div>
          <button type="button" id="scrollBottomBtn" class="scroll-bottom-pill" data-action="scroll-bottom" hidden>↓ 回到底部</button>
        </div>

        <footer class="composer-bar">
          <div id="composerRunningHint" class="composer-running" hidden></div>
          <form id="composerForm" class="composer-form">
            <span class="composer-prompt mono">PS&gt;</span>
            <input
              id="composerInput"
              type="text"
              class="composer-input mono"
              autocomplete="off"
              value="${esc(state.promptDraft)}"
              placeholder="选择会话后可在此直接输入指令续跑…"
            />
            <button type="submit" id="composerSend" class="btn-mini btn-accent">续跑</button>
          </form>
        </footer>
      `
          : renderOverviewHtml(snap)
      }
    </div>
    <div id="toast" class="toast ${state.toastText ? "show" : ""}">${esc(state.toastText)}</div>
  `;

  // Wire listeners on newly created elements
  const toggle = document.getElementById("autoRefreshToggle");
  if (toggle) {
    toggle.addEventListener("change", () => {
      state.autoRefresh = toggle.checked;
      schedulePolling();
    });
  }

  const runSelect = document.getElementById("runSelect");
  if (runSelect) {
    runSelect.addEventListener("change", async () => {
      const wid = runSelect.value;
      if (!wid) return;
      state.pinnedHistoricalRun = true;
      state.selectedWorkerId = wid;
      state.termNextSeq = 0;
      state.termEntries = [];
      state.renderedWorkerId = null;
      if (state.streamUnsupported) {
        await fetchSnapshot({ force: true });
      } else {
        await fetchStream({ full: true });
      }
      updateDynamicHeaderParts();
    });
  }

  const screen = document.getElementById("termScreen");
  if (screen) {
    screen.addEventListener("scroll", () => {
      const atBottom = isNearBottom(screen);
      if (atBottom && state.hasUnreadBelow) {
        state.hasUnreadBelow = false;
        const pill = document.getElementById("scrollBottomBtn");
        if (pill) pill.hidden = true;
      }
    });
  }

  const composerInput = document.getElementById("composerInput");
  if (composerInput) {
    composerInput.addEventListener("input", () => {
      state.promptDraft = composerInput.value;
    });
  }

  const composerForm = document.getElementById("composerForm");
  if (composerForm) {
    composerForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      await sendFollowUpPrompt();
    });
  }

  state.lastTabsSig = "";
  updateDynamicHeaderParts();
  if (isTerminal) {
    state.renderedWorkerId = null;
    syncTerminalDom({ forceFull: true });
  }
}

async function sendFollowUpPrompt() {
  const prompt = (state.promptDraft || "").trim();
  const meta = state.termMeta;
  if (!prompt || !meta || state.sendingPrompt) return;
  if (meta.status === "running") {
    showToast("当前会话正在运行，请等待完成或先终止");
    return;
  }

  state.sendingPrompt = true;
  updateDynamicHeaderParts();
  try {
    const args = { prompt };
    if (meta.session_name) {
      args.session_name = meta.session_name;
      args.agent = meta.agent;
    } else {
      args.worker_id = meta.worker_id;
    }
    const res = await callTool("_monitor_send_prompt", args);
    if (res?.isError) {
      const parsedErr = extractStructured(res);
      const errMsg = parsedErr?.error || res.content?.[0]?.text || "续跑失败";
      if (/Unknown tool/i.test(errMsg)) {
        throw new Error("当前 MCP 进程为旧版本，请刷新 cli-agent MCP 服务后再使用面板直接续跑");
      }
      throw new Error(errMsg);
    }
    const started = extractStructured(res);
    state.promptDraft = "";
    const input = document.getElementById("composerInput");
    if (input) input.value = "";
    if (started?.worker_id) {
      state.selectedWorkerId = started.worker_id;
      state.termNextSeq = 0;
      state.termEntries = [];
      state.renderedWorkerId = null;
      showToast(`已续跑 ${meta.session_name || meta.agent} (${started.worker_id})`);
    }
    await fetchSnapshot({ force: true });
    await fetchStream({ full: true });
  } catch (err) {
    showToast(`续跑失败: ${err?.message || err}`);
  } finally {
    state.sendingPrompt = false;
    updateDynamicHeaderParts();
  }
}

async function fetchStream({ full = false } = {}) {
  const wid = state.selectedWorkerId || state.termMeta?.worker_id;
  if (!wid) return;
  if (state.streamUnsupported) return;
  if (state.busyStream && !full) return;
  const seq = ++state.streamReqSeq;
  state.busyStream = true;
  try {
    const afterSeq = full || state.termWorkerId !== wid ? 0 : state.termNextSeq;
    const res = await callTool("_monitor_stream", {
      worker_id: wid,
      after_seq: afterSeq,
      limit: full ? 200 : 120,
    });
    if (seq !== state.streamReqSeq) return;
    if (res?.isError) {
      const parsedErr = extractStructured(res);
      const errMsg = parsedErr?.error || res.content?.[0]?.text || "无法获取终端流";
      if (/Unknown tool/i.test(errMsg)) {
        state.streamUnsupported = true;
        state.streamError = null;
        const fallback = buildFallbackStreamFromWorker(state.snapshot?.selected_worker);
        if (fallback) {
          applyTerminalStreamPayload(fallback, { replace: true });
        }
      } else {
        state.streamError = errMsg;
      }
      syncTerminalDom({ forceFull: true });
      updateDynamicHeaderParts();
      return;
    }
    const stream = extractStructured(res);
    let drainMore = false;
    if (stream && stream.worker_id) {
      state.streamUnsupported = false;
      state.streamError = null;
      const prevStatus = state.termMeta?.status;
      applyTerminalStreamPayload(stream, { replace: full || afterSeq === 0 });
      syncTerminalDom({ forceFull: full });
      updateDynamicHeaderParts();
      drainMore = Boolean(stream.has_more) && state.termWorkerId === wid;
      // If status just transitioned out of running, refresh snapshot so tabs reflect it immediately.
      if (prevStatus === "running" && stream.status !== "running") {
        fetchSnapshot({ force: true });
      }
    }
    if (drainMore) {
      setTimeout(() => {
        if (state.termWorkerId === wid && !state.busyStream) {
          fetchStream();
        }
      }, 40);
    }
  } catch (err) {
    if (seq !== state.streamReqSeq) return;
    const msg = String(err?.message || err || "");
    if (/Unknown tool/i.test(msg)) {
      state.streamUnsupported = true;
      state.streamError = null;
      const fallback = buildFallbackStreamFromWorker(state.snapshot?.selected_worker);
      if (fallback) applyTerminalStreamPayload(fallback, { replace: true });
      syncTerminalDom({ forceFull: true });
      updateDynamicHeaderParts();
    } else if (!state.termMeta) {
      state.streamError = msg || "拉取终端流失败";
      syncTerminalDom({ forceFull: true });
    }
  } finally {
    if (seq === state.streamReqSeq) {
      state.busyStream = false;
    }
  }
}

async function fetchSnapshot({ refreshAgents = false, manual = false, force = false } = {}) {
  if (state.busySnapshot && !force) return;
  const seq = ++state.snapshotSeq;
  state.busySnapshot = true;
  if (manual) {
    state.manualRefreshing = true;
    const btn = document.getElementById("refreshBtn");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "刷新中…";
    }
  }
  try {
    const args = {};
    if (state.selectedWorkerId) args.worker_id = state.selectedWorkerId;
    if (state.agentFilter !== "all") args.agent = state.agentFilter;
    if (state.onlyRunning) args.only_running = true;
    if (refreshAgents) args.refresh_agents = true;
    const res = await callTool("_monitor_snapshot", args);
    if (seq !== state.snapshotSeq) return;
    const parsed = extractStructured(res);
    if (parsed) {
      const firstBoot = !state.snapshot;
      state.snapshot = parsed;
      // If pinned to a named session (and not inspecting a historical run), auto-follow a newly started run in that session.
      if (state.selectedSessionKey && !state.pinnedHistoricalRun && Array.isArray(parsed.sessions)) {
        const matchSess = parsed.sessions.find((s) => `${s.agent}::${s.session_name}` === state.selectedSessionKey);
        const latestWid = matchSess?.active_worker_id || matchSess?.last_worker_id || null;
        if (latestWid && latestWid !== state.selectedWorkerId) {
          state.selectedWorkerId = latestWid;
          state.termNextSeq = 0;
          state.termEntries = [];
          state.renderedWorkerId = null;
          if (!firstBoot && state.viewMode === "terminal") {
            updateDynamicHeaderParts();
            fetchStream({ full: true });
            return;
          }
        }
      }

      const sel = parsed.selected_worker;
      if (sel && matchesFilter(sel)) {
        const switched = state.selectedWorkerId !== sel.worker_id;
        state.selectedWorkerId = sel.worker_id;
        if (!state.selectedSessionKey && sel.session_name) {
          state.selectedSessionKey = `${sel.agent}::${sel.session_name}`;
        }
        if (parsed.terminal_stream) {
          state.streamUnsupported = false;
          state.streamError = null;
          if (switched || state.termWorkerId !== sel.worker_id || firstBoot) {
            applyTerminalStreamPayload(parsed.terminal_stream, { replace: true });
          }
        } else {
          // Legacy MCP server (without terminal_stream in snapshot) or stream omitted:
          // populate fallback terminal view immediately so UI is never blank.
          const fallback = buildFallbackStreamFromWorker(sel);
          if (fallback && (state.streamUnsupported || !state.termMeta || switched || state.termWorkerId !== sel.worker_id)) {
            applyTerminalStreamPayload(fallback, { replace: true });
          }
          if (!state.streamUnsupported && (firstBoot || switched)) {
            // Probe _monitor_stream once; if unsupported, streamUnsupported flips true and stops further probes.
            setTimeout(() => fetchStream({ full: true }), 0);
          }
        }
      } else if (!sel) {
        state.selectedWorkerId = null;
        state.selectedSessionKey = null;
        state.termWorkerId = null;
        state.termMeta = null;
        state.termEntries = [];
        state.termLive = { thinking: "", text: "", active_tools: [] };
        state.streamError = null;
      }

      if (firstBoot || state.viewMode === "overview") {
        renderFullShell();
      } else {
        updateDynamicHeaderParts();
        syncTerminalDom();
      }
    }
  } catch (err) {
    if (seq === state.snapshotSeq) {
      showToast(`刷新失败: ${err?.message || err}`);
    }
  } finally {
    if (seq === state.snapshotSeq) {
      state.busySnapshot = false;
      state.manualRefreshing = false;
      updateDynamicHeaderParts();
    }
  }
}

function schedulePolling() {
  if (state.snapshotTimer) {
    clearInterval(state.snapshotTimer);
    state.snapshotTimer = null;
  }
  if (state.streamTimer) {
    clearInterval(state.streamTimer);
    state.streamTimer = null;
  }
  if (!state.autoRefresh) return;

  // Fast incremental stream poll while viewing terminal of a running worker
  state.streamTimer = setInterval(() => {
    if (document.hidden) return;
    if (state.viewMode !== "terminal") return;
    if (!state.selectedWorkerId) return;
    if (state.termMeta?.status === "running") {
      fetchStream();
    }
  }, 600);

  // Periodic snapshot sync for tab list / cross-session status
  state.snapshotTimer = setInterval(() => {
    if (document.hidden) return;
    fetchSnapshot();
  }, 2500);
}

async function selectWorker(workerId, { switchToTerminal = false, sessionKey = null } = {}) {
  const changed = state.selectedWorkerId !== workerId;
  state.selectedWorkerId = workerId || null;
  state.selectedSessionKey = sessionKey;
  state.pinnedHistoricalRun = false;
  if (switchToTerminal) state.viewMode = "terminal";
  if (changed) {
    state.termNextSeq = 0;
    state.termEntries = [];
    state.renderedWorkerId = null;
  }
  if (switchToTerminal) {
    renderFullShell();
  } else {
    updateDynamicHeaderParts();
  }
  if (workerId) {
    if (state.streamUnsupported) {
      await fetchSnapshot({ force: true });
    } else {
      await fetchStream({ full: true });
    }
    // Ensure active tab is scrolled into view cleanly
    const activeTab = document.querySelector('#sessionTablist [aria-selected="true"]');
    activeTab?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }
}

document.addEventListener("click", async (event) => {
  const el = event.target.closest("[data-action]");
  if (!el) return;
  const action = el.dataset.action;

  if (action === "copy") {
    event.stopPropagation();
    await copyText(el.dataset.copy || "");
    return;
  }
  if (action === "refresh") {
    await fetchSnapshot({ refreshAgents: true, manual: true, force: true });
    if (state.viewMode === "terminal" && state.selectedWorkerId) {
      await fetchStream({ full: true });
    }
    return;
  }
  if (action === "set-view") {
    const next = el.dataset.view === "overview" ? "overview" : "terminal";
    if (state.viewMode !== next) {
      state.viewMode = next;
      renderFullShell();
      if (next === "terminal" && state.selectedWorkerId) {
        await fetchStream({ full: true });
      }
    }
    return;
  }
  if (action === "filter-agent") {
    state.agentFilter = el.dataset.agent || "all";
    if (!matchesFilter(state.snapshot?.selected_worker)) {
      state.selectedWorkerId = null;
      state.termWorkerId = null;
      state.termMeta = null;
      state.termEntries = [];
      state.renderedWorkerId = null;
    }
    renderFullShell();
    await fetchSnapshot({ force: true });
    return;
  }
  if (action === "toggle-running") {
    state.onlyRunning = !state.onlyRunning;
    if (!matchesFilter(state.snapshot?.selected_worker)) {
      state.selectedWorkerId = null;
      state.termWorkerId = null;
      state.termMeta = null;
      state.termEntries = [];
      state.renderedWorkerId = null;
    }
    renderFullShell();
    await fetchSnapshot({ force: true });
    return;
  }
  if (action === "select-tab") {
    const sk = el.dataset.session && el.dataset.agent ? `${el.dataset.agent}::${el.dataset.session}` : null;
    await selectWorker(el.dataset.worker || "", { switchToTerminal: state.viewMode !== "terminal", sessionKey: sk });
    return;
  }
  if (action === "open-session-term" || action === "open-worker-term") {
    event.stopPropagation();
    const sk = el.dataset.session && el.dataset.agent ? `${el.dataset.agent}::${el.dataset.session}` : null;
    await selectWorker(el.dataset.worker || "", { switchToTerminal: true, sessionKey: sk });
    return;
  }
  if (action === "toggle-thinking") {
    state.showThinking = !state.showThinking;
    el.classList.toggle("active", state.showThinking);
    const blocks = document.querySelectorAll('[data-kind="thinking"]');
    for (const b of blocks) b.classList.toggle("is-hidden-thinking", !state.showThinking);
    const liveEl = document.getElementById("termLive");
    if (liveEl) liveEl.innerHTML = renderLiveAreaHtml();
    return;
  }
  if (action === "toggle-follow") {
    state.autoFollow = !state.autoFollow;
    el.classList.toggle("active", state.autoFollow);
    if (state.autoFollow) {
      scrollToBottom(document.getElementById("termScreen"));
    }
    return;
  }
  if (action === "scroll-bottom") {
    state.autoFollow = true;
    const followBtn = document.querySelector('[data-action="toggle-follow"]');
    if (followBtn) followBtn.classList.add("active");
    scrollToBottom(document.getElementById("termScreen"));
    return;
  }
  if (action === "open-shell") {
    event.stopPropagation();
    const args = { mode: el.dataset.mode || "resume" };
    if (el.dataset.worker) args.worker_id = el.dataset.worker;
    else if (el.dataset.session) {
      args.session_name = el.dataset.session;
      if (el.dataset.agent) args.agent = el.dataset.agent;
    }
    try {
      const res = await callTool("_monitor_open_shell", args);
      if (res?.isError) {
        const parsedErr = extractStructured(res);
        const errMsg = parsedErr?.error || res.content?.[0]?.text || "打开失败";
        if (/Unknown tool/i.test(errMsg)) {
          throw new Error("当前 MCP 进程为旧版本，请刷新 cli-agent MCP 服务，或先点「复制」在 PowerShell 7 中运行");
        }
        throw new Error(errMsg);
      }
      const data = extractStructured(res);
      showToast(`已在 ${data?.launcher === "windows-terminal" ? "Windows Terminal" : "PowerShell 7"} 打开: ${data?.human_command || ""}`);
    } catch (err) {
      showToast(`打开 PowerShell 7 失败: ${err?.message || err}`);
    }
    return;
  }
  if (action === "stop-worker") {
    const wid = el.dataset.worker || state.selectedWorkerId;
    if (!wid) return;
    try {
      const res = await callTool("stop_worker", { worker_id: wid });
      if (res?.isError) {
        const parsedErr = extractStructured(res);
        throw new Error(parsedErr?.error || res.content?.[0]?.text || "终止请求被拒绝");
      }
      const data = extractStructured(res);
      if (data?.cross_instance) {
        showToast(`已向所属实例发送终止请求 (${wid})`);
      } else if (data?.status && data.status !== "stopping") {
        showToast(`任务 ${wid} 当前状态: ${statusLabel(data.status)}`);
      } else {
        showToast(`已请求终止 ${wid}`);
      }
      await fetchStream();
      await fetchSnapshot({ force: true });
    } catch (err) {
      showToast(`终止失败: ${err?.message || err}`);
    }
  }
});

// Keyboard navigation for tablist (ArrowLeft / ArrowRight / Home / End)
document.addEventListener("keydown", (event) => {
  const tab = event.target.closest?.('#sessionTablist [role="tab"]');
  if (!tab) return;
  const tabs = [...document.querySelectorAll('#sessionTablist [role="tab"]')];
  const idx = tabs.indexOf(tab);
  if (idx === -1) return;
  let nextIdx = -1;
  if (event.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
  else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
  else if (event.key === "Home") nextIdx = 0;
  else if (event.key === "End") nextIdx = tabs.length - 1;
  if (nextIdx !== -1) {
    event.preventDefault();
    const target = tabs[nextIdx];
    target.focus();
    selectWorker(target.dataset.worker || "");
  }
});

// Register MCP App handlers BEFORE connect().
app.ontoolinput = () => {
  if (!state.snapshot) renderFullShell();
};

app.ontoolresult = (result) => {
  const parsed = extractStructured(result);
  if (parsed) {
    state.snapshot = parsed;
    if (parsed.selected_worker && matchesFilter(parsed.selected_worker)) {
      state.selectedWorkerId = parsed.selected_worker.worker_id;
    }
    if (parsed.terminal_stream) {
      state.streamUnsupported = false;
      applyTerminalStreamPayload(parsed.terminal_stream, { replace: true });
    } else if (parsed.selected_worker && matchesFilter(parsed.selected_worker)) {
      const fallback = buildFallbackStreamFromWorker(parsed.selected_worker);
      if (fallback) applyTerminalStreamPayload(fallback, { replace: true });
    }
    renderFullShell();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  if (transportMode === "mcp-app") {
    try {
      await app.connect();
      const ctx = app.getHostContext();
      if (ctx?.theme) applyDocumentTheme(ctx.theme);
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    } catch (err) {
      console.error("MCP App connect error:", err);
      if (isHttpOrigin) {
        transportMode = "http";
      }
    }
  } else {
    // Standalone loopback Web Monitor defaults to crisp dark theme matching Windows Terminal.
    document.documentElement.dataset.theme = "dark";
  }
  await fetchSnapshot({ force: true });
  schedulePolling();
}

init();
