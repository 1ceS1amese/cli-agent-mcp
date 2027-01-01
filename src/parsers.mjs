import { StringDecoder } from "node:string_decoder";

/**
 * Strict LF-only line splitter.
 * Per Pi JSONL spec, U+2028/U+2029 are valid inside JSON strings and must NOT split lines.
 */
export function createLfLineSplitter(onLine) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  return {
    push(chunk) {
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        let line = buffer.slice(0, idx);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        buffer = buffer.slice(idx + 1);
        if (line.length > 0) onLine(line);
        idx = buffer.indexOf("\n");
      }
    },
    end() {
      buffer += decoder.end();
      const tail = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      buffer = "";
      if (tail.length > 0) onLine(tail);
    },
  };
}

function truncate(str, max = 160) {
  if (typeof str !== "string") return "";
  const compact = str.replace(/\s+/g, " ").trim();
  if (compact.length <= max) return compact;
  return `${compact.slice(0, max - 1)}…`;
}

function summarizeToolArgs(name, args) {
  if (!args || typeof args !== "object") return "";
  const keys = ["command", "cmd", "path", "file_path", "file", "pattern", "query", "url"];
  for (const key of keys) {
    if (typeof args[key] === "string" && args[key].trim()) {
      return truncate(args[key], 140);
    }
  }
  try {
    return truncate(JSON.stringify(args), 140);
  } catch {
    return "";
  }
}

function extractPiContentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === "string") {
      parts.push(block);
    } else if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("");
}

export function createAgentTracker(agent) {
  const MAX_RECENT_TOOLS = 40;
  const MAX_RECENT_EVENTS = 100;

  const state = {
    agent,
    sessionId: null,
    turns: 0,
    eventCount: 0,
    lastActivityAt: Date.now(),
    activeTools: new Map(),
    recentTools: [],
    recentEvents: [],
    lastAssistantMessage: "",
    hasAuthoritativeMessage: false,
    streamingText: "",
    usage: null,
    stopReason: null,
    errorMessage: null,
    settled: false,
    aborted: false,
  };

  function recordEvent(type, summary) {
    state.recentEvents.push({
      ts: new Date().toISOString(),
      type,
      ...(summary ? { summary: truncate(summary, 200) } : {}),
    });
    if (state.recentEvents.length > MAX_RECENT_EVENTS) {
      state.recentEvents.shift();
    }
  }

  function recordCompletedTool(entry) {
    state.recentTools.push(entry);
    if (state.recentTools.length > MAX_RECENT_TOOLS) {
      state.recentTools.shift();
    }
  }

  function handleCodexEvent(ev) {
    const type = ev.type || "unknown";
    if (type === "thread.started") {
      if (ev.thread_id) state.sessionId = String(ev.thread_id);
      recordEvent(type, `thread=${state.sessionId || "?"}`);
      return;
    }

    if (type === "turn.started") {
      state.turns += 1;
      state.hasAuthoritativeMessage = false;
      state.settled = false;
      state.errorMessage = null;
      state.stopReason = null;
      recordEvent(type, `turn #${state.turns}`);
      return;
    }

    if (type === "item.started" && ev.item) {
      const item = ev.item;
      const id = item.id || `item_${state.eventCount}`;
      if (item.type === "command_execution") {
        state.hasAuthoritativeMessage = false;
        const summary = truncate(item.command || "", 140);
        state.activeTools.set(id, { id, name: "shell", summary, startedAt: Date.now() });
        recordEvent("tool.start", `shell: ${summary}`);
      } else if (item.type === "mcp_tool_call") {
        state.hasAuthoritativeMessage = false;
        const name = `mcp:${item.server || "?"}/${item.tool || "?"}`;
        const summary = summarizeToolArgs(name, item.arguments);
        state.activeTools.set(id, { id, name, summary, startedAt: Date.now() });
        recordEvent("tool.start", `${name} ${summary}`.trim());
      } else if (item.type === "file_change") {
        state.hasAuthoritativeMessage = false;
        state.activeTools.set(id, { id, name: "file_change", summary: "editing files", startedAt: Date.now() });
        recordEvent("tool.start", "file_change");
      } else if (item.type === "web_search") {
        state.hasAuthoritativeMessage = false;
        const summary = truncate(item.query || "", 120);
        state.activeTools.set(id, { id, name: "web_search", summary, startedAt: Date.now() });
        recordEvent("tool.start", `web_search: ${summary}`);
      }
      return;
    }

    if (type === "item.completed" && ev.item) {
      const item = ev.item;
      const id = item.id || "";
      const active = id ? state.activeTools.get(id) : null;
      if (id) state.activeTools.delete(id);
      const durationMs = active ? Date.now() - active.startedAt : undefined;

      if (item.type === "agent_message") {
        const text = typeof item.text === "string" ? item.text : "";
        if (text) state.lastAssistantMessage = text;
        state.hasAuthoritativeMessage = true;
        state.errorMessage = null;
        recordEvent("assistant_message", truncate(text, 160));
      } else if (item.type === "reasoning") {
        recordEvent("reasoning", truncate(item.text || "", 120));
      } else if (item.type === "command_execution") {
        const cmd = truncate(item.command || active?.summary || "", 140);
        const exitCode = item.exit_code ?? null;
        const isError = item.status === "failed" || (typeof exitCode === "number" && exitCode !== 0);
        recordCompletedTool({
          name: "shell",
          summary: cmd,
          exitCode,
          isError,
          durationMs,
        });
        recordEvent("tool.end", `shell (exit=${exitCode ?? "?"}): ${cmd}`);
      } else if (item.type === "file_change") {
        const changes = Array.isArray(item.changes)
          ? item.changes.map((c) => `${c.kind || "edit"}:${c.path || "?"}`).join(", ")
          : "file_change";
        const summary = truncate(changes, 160);
        recordCompletedTool({
          name: "file_change",
          summary,
          isError: item.status === "failed",
          durationMs,
        });
        recordEvent("tool.end", `file_change: ${summary}`);
      } else if (item.type === "mcp_tool_call") {
        const name = `mcp:${item.server || "?"}/${item.tool || "?"}`;
        const isError = item.status === "failed" || Boolean(item.error);
        recordCompletedTool({
          name,
          summary: active?.summary || "",
          isError,
          durationMs,
        });
        recordEvent("tool.end", `${name} (${isError ? "error" : "ok"})`);
      } else if (item.type === "error") {
        const msg = item.message || "Codex item error";
        state.errorMessage = msg;
        recordEvent("error", msg);
      }
      return;
    }

    if (type === "turn.completed") {
      if (ev.usage) state.usage = ev.usage;
      state.settled = true;
      state.errorMessage = null;
      recordEvent(type, ev.usage ? `in=${ev.usage.input_tokens ?? 0} out=${ev.usage.output_tokens ?? 0}` : "done");
      return;
    }

    if (type === "turn.failed" || type === "error") {
      const msg = ev.error?.message || ev.message || JSON.stringify(ev);
      state.hasAuthoritativeMessage = false;
      state.settled = false;
      state.errorMessage = msg;
      state.stopReason = "error";
      recordEvent(type, msg);
    }
  }

  function handlePiEvent(ev) {
    const type = ev.type || "unknown";
    if (type === "session") {
      if (ev.id) state.sessionId = String(ev.id);
      recordEvent(type, `session=${state.sessionId || "?"}`);
      return;
    }

    if (type === "agent_start") {
      state.settled = false;
      state.aborted = false;
      return;
    }

    if (type === "turn_start") {
      state.turns += 1;
      state.streamingText = "";
      state.hasAuthoritativeMessage = false;
      state.settled = false;
      state.errorMessage = null;
      state.stopReason = null;
      recordEvent(type, `turn #${state.turns}`);
      return;
    }

    if (type === "tool_execution_start") {
      state.hasAuthoritativeMessage = false;
      const id = ev.toolCallId || `tool_${state.eventCount}`;
      const name = ev.toolName || "tool";
      const summary = summarizeToolArgs(name, ev.args);
      state.activeTools.set(id, { id, name, summary, startedAt: Date.now() });
      recordEvent("tool.start", `${name}${summary ? `: ${summary}` : ""}`);
      return;
    }

    if (type === "tool_execution_end") {
      const id = ev.toolCallId || "";
      const active = id ? state.activeTools.get(id) : null;
      if (id) state.activeTools.delete(id);
      const name = ev.toolName || active?.name || "tool";
      const durationMs =
        typeof ev.durationMs === "number"
          ? Math.round(ev.durationMs)
          : active
            ? Date.now() - active.startedAt
            : undefined;
      const isError = Boolean(ev.isError);
      const summary = active?.summary || "";
      recordCompletedTool({ name, summary, isError, durationMs });
      recordEvent("tool.end", `${name} (${isError ? "error" : "ok"}${durationMs != null ? `, ${durationMs}ms` : ""})`);
      return;
    }

    if (type === "message_update") {
      if (ev.usage) state.usage = ev.usage;
      const ame = ev.assistantMessageEvent;
      if (ame?.type === "text_delta" && typeof ame.delta === "string") {
        state.streamingText += ame.delta;
      } else if (ame?.type === "text_end" && typeof ame.content === "string") {
        state.streamingText = ame.content;
      } else if (ame?.type === "error") {
        const err = typeof ame.error === "string" ? ame.error : ame.error?.message || ame.reason || "stream error";
        state.errorMessage = err;
        recordEvent("error", err);
      }
      return;
    }

    if (type === "message_end" && ev.message) {
      const msg = ev.message;
      if (msg.role === "assistant") {
        const text = extractPiContentText(msg.content) || state.streamingText;
        if (text) state.lastAssistantMessage = text;
        state.streamingText = "";
        if (msg.usage) state.usage = msg.usage;
        state.stopReason = msg.stopReason || null;
        if (msg.errorMessage) {
          state.hasAuthoritativeMessage = false;
          state.errorMessage = String(msg.errorMessage);
          recordEvent("error", state.errorMessage);
        } else if (msg.stopReason === "error" || msg.stopReason === "aborted") {
          state.hasAuthoritativeMessage = false;
          state.errorMessage = `Pi assistant stopped with stopReason=${msg.stopReason}`;
          recordEvent("error", state.errorMessage);
        } else {
          state.errorMessage = null;
          state.hasAuthoritativeMessage = true;
          recordEvent("assistant_message", truncate(text, 160));
        }
      }
      return;
    }

    if (type === "auto_retry_start") {
      state.settled = false;
      state.hasAuthoritativeMessage = false;
      if (ev.errorMessage) state.errorMessage = String(ev.errorMessage);
      recordEvent(
        type,
        `attempt ${ev.attempt ?? "?"}/${ev.maxAttempts ?? "?"}${ev.errorMessage ? `: ${ev.errorMessage}` : ""}`
      );
      return;
    }

    if (type === "auto_retry_end") {
      if (ev.success === true) {
        state.errorMessage = null;
        if (state.stopReason === "error") state.stopReason = null;
        recordEvent(type, `recovered on attempt ${ev.attempt ?? "?"}`);
      } else {
        state.hasAuthoritativeMessage = false;
        state.stopReason = "error";
        state.errorMessage = ev.finalError ? String(ev.finalError) : state.errorMessage || "Auto-retry failed";
        recordEvent(type, `failed: ${state.errorMessage}`);
      }
      return;
    }

    if (type === "agent_end") {
      if (ev.willRetry) {
        state.settled = false;
        state.hasAuthoritativeMessage = false;
      }
      recordEvent(type, `willRetry=${Boolean(ev.willRetry)}`);
      return;
    }

    if (type === "compaction_start") {
      recordEvent(type, `reason=${ev.reason || "?"}`);
      return;
    }

    if (type === "compaction_end") {
      recordEvent(type, ev.errorMessage ? `failed: ${ev.errorMessage}` : "ok");
      return;
    }

    if (type === "agent_settled") {
      state.settled = true;
      state.aborted = Boolean(ev.aborted);
      recordEvent(type, `aborted=${state.aborted}`);
    }
  }

  function handleAgyEvent(ev) {
    const evType = ev.event || ev.type;
    const convId = ev.conversation_id || ev.step_update?.conversation_id || ev.result?.conversation_id;
    if (convId && !state.sessionId) {
      state.sessionId = convId;
    }

    if (evType === "init") {
      const mode = ev.init?.permission_mode ? ` mode=${ev.init.permission_mode}` : "";
      recordEvent("init", `conversation=${convId || "?"}${mode}`);
      return;
    }

    if (evType === "step_update" && ev.step_update && typeof ev.step_update === "object") {
      const su = ev.step_update;
      const stepType = su.step_type || "";
      const stepState = su.state || "";
      const stepKey = `agy-step-${su.step_index ?? state.eventCount}`;

      if (stepType === "user_input") {
        if (stepState === "DONE") {
          state.turns += 1;
          state.streamingText = "";
          state.hasAuthoritativeMessage = false;
          recordEvent("turn.started", `turn #${state.turns}`);
        }
        return;
      }

      if (stepType === "tool") {
        const toolName = su.tool_name || su.tool_info?.name || "tool";
        const toolParams = su.tool_info?.parameters || {};
        const summary = summarizeToolArgs(toolName, toolParams);
        if (stepState === "ACTIVE") {
          state.activeTools.set(stepKey, {
            id: stepKey,
            name: toolName,
            summary,
            startedAt: Date.now(),
          });
          recordEvent("tool.start", `${toolName}${summary ? `: ${summary}` : ""}`);
        } else if (stepState === "DONE" || stepState === "ERROR" || stepState === "CANCELLED") {
          const active = state.activeTools.get(stepKey);
          const durationMs =
            typeof su.duration_seconds === "number"
              ? Math.round(su.duration_seconds * 1000)
              : active
                ? Date.now() - active.startedAt
                : null;
          state.activeTools.delete(stepKey);
          const isError = stepState === "ERROR" || Boolean(su.tool_info?.error);
          recordCompletedTool({
            name: toolName,
            summary: summary || active?.summary || "",
            isError,
            durationMs,
          });
          const errDetail = su.tool_info?.error?.message ? ` (${truncate(su.tool_info.error.message, 80)})` : "";
          recordEvent("tool.end", `${toolName}${isError ? " [error]" : " [ok]"}${errDetail}`);
        }
        return;
      }

      if (stepType === "agent_response") {
        if (typeof su.text_delta === "string" && su.text_delta.length > 0) {
          state.streamingText += su.text_delta;
        }
        if (stepState === "DONE") {
          if (state.streamingText.trim()) {
            state.lastAssistantMessage = state.streamingText;
            state.hasAuthoritativeMessage = true;
            recordEvent("assistant.message", truncate(state.streamingText.trim(), 160));
          }
          state.streamingText = "";
          if (su.usage && typeof su.usage === "object") {
            state.usage = su.usage;
          }
        }
        return;
      }

      if (stepType === "error") {
        state.errorMessage = su.error || su.message || "Antigravity step error";
        recordEvent("error", truncate(state.errorMessage, 200));
      }
      return;
    }

    if (evType === "result" && ev.result && typeof ev.result === "object") {
      const r = ev.result;
      if (r.conversation_id) state.sessionId = r.conversation_id;
      if (typeof r.num_turns === "number" && r.num_turns > state.turns) {
        state.turns = r.num_turns;
      }
      if (r.usage && typeof r.usage === "object") {
        state.usage = r.usage;
      }
      const status = String(r.status || "").toUpperCase();
      if (status && status !== "SUCCESS" && status !== "OK" && status !== "COMPLETED") {
        state.errorMessage = r.error || r.message || `Antigravity finished with status=${r.status}`;
        state.settled = true;
        recordEvent("result.error", truncate(state.errorMessage, 200));
        return;
      }
      if (typeof r.response === "string" && r.response.trim()) {
        state.lastAssistantMessage = r.response;
        state.hasAuthoritativeMessage = true;
      }
      state.streamingText = "";
      state.settled = true;
      recordEvent("result.ok", `turns=${state.turns}`);
      return;
    }

    if (evType === "error") {
      state.errorMessage = ev.message || ev.error?.message || ev.error || "Antigravity error";
      recordEvent("error", truncate(state.errorMessage, 200));
    }
  }

  return {
    state,
    feedLine(line) {
      state.eventCount += 1;
      state.lastActivityAt = Date.now();
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        recordEvent("stdout_text", truncate(line, 180));
        return;
      }
      if (!parsed || typeof parsed !== "object") return;
      if (agent === "codex") {
        handleCodexEvent(parsed);
      } else if (agent === "agy") {
        handleAgyEvent(parsed);
      } else {
        handlePiEvent(parsed);
      }
    },
    getLiveMessage() {
      return state.streamingText || state.lastAssistantMessage || "";
    },
    finalizeActiveTools(reason = "interrupted") {
      if (state.activeTools.size === 0) return;
      const now = Date.now();
      for (const active of state.activeTools.values()) {
        const durationMs = now - active.startedAt;
        recordCompletedTool({
          name: active.name,
          summary: active.summary,
          isError: true,
          interrupted: true,
          reason,
          durationMs,
        });
        recordEvent("tool.interrupted", `${active.name} (${reason})`);
      }
      state.activeTools.clear();
    },
  };
}
