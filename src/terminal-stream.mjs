import fs from "node:fs";
import { createLfLineSplitter } from "./parsers.mjs";

const MAX_STREAM_ENTRIES = 600;
const MAX_BODY_CHARS = 3500;
const MAX_THINKING_CHARS = 2000;
const MAX_ASSISTANT_CHARS = 12000;
const TERMINAL_STATUSES = new Set(["completed", "failed", "stopped", "timed_out"]);

function clipText(str, maxChars = MAX_BODY_CHARS) {
  if (typeof str !== "string") return "";
  const cleaned = str.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (cleaned.length <= maxChars) return cleaned;
  const head = Math.floor(maxChars * 0.65);
  const tail = maxChars - head;
  const omitted = cleaned.length - maxChars;
  return `${cleaned.slice(0, head)}\n... [truncated ${omitted} chars] ...\n${cleaned.slice(-tail)}`;
}

function compactOneLine(str, max = 180) {
  if (typeof str !== "string") return "";
  const one = str.replace(/\s+/g, " ").trim();
  if (one.length <= max) return one;
  return `${one.slice(0, max - 1)}…`;
}

function extractPiText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === "string") parts.push(block);
    else if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("");
}

function extractPiToolResult(result) {
  if (!result) return "";
  if (typeof result === "string") return result;
  if (typeof result === "object") {
    const parts = [];
    if (Array.isArray(result.content)) {
      const txt = extractPiText(result.content);
      if (txt) parts.push(txt);
    } else if (typeof result.text === "string") {
      parts.push(result.text);
    }
    if (result.details && typeof result.details === "object") {
      if (typeof result.details.diff === "string" && result.details.diff.trim()) {
        parts.push(result.details.diff);
      } else if (typeof result.details.output === "string" && result.details.output.trim()) {
        parts.push(result.details.output);
      }
    }
    return parts.join("\n").trim();
  }
  return "";
}

function formatToolTitle(name, args) {
  if (!args || typeof args !== "object") return name;
  if (typeof args.command === "string" && args.command.trim()) {
    return `${name}: ${compactOneLine(args.command, 220)}`;
  }
  if (typeof args.cmd === "string" && args.cmd.trim()) {
    return `${name}: ${compactOneLine(args.cmd, 220)}`;
  }
  if (typeof args.path === "string" && args.path.trim()) {
    const range =
      args.offset || args.limit
        ? ` (L${args.offset || 1}${args.limit ? `+${args.limit}` : ""})`
        : "";
    return `${name} ${args.path}${range}`;
  }
  if (typeof args.file_path === "string" && args.file_path.trim()) {
    return `${name} ${args.file_path}`;
  }
  if (typeof args.pattern === "string" && args.pattern.trim()) {
    return `${name} "${compactOneLine(args.pattern, 120)}"${args.path ? ` in ${args.path}` : ""}`;
  }
  return `${name} ${compactOneLine(JSON.stringify(args), 160)}`.trim();
}

/**
 * Stateful real-time terminal stream builder for both Codex and Pi JSONL streams + stderr.
 * Used live in-memory inside WorkerManager AND lazily from disk JSONL files for cross-instance / historical workers.
 */
export function createTerminalStreamBuilder(agent) {
  let seq = 0;
  let turns = 0;
  const entries = [];
  const activeTools = new Map();
  let liveThinking = "";
  let liveText = "";
  let lastFlushedThinking = "";

  function push(entry) {
    seq += 1;
    const rec = {
      seq,
      ts: entry.ts || new Date().toISOString(),
      kind: entry.kind,
      ...(entry.title ? { title: entry.title } : {}),
      ...(entry.body ? { body: entry.body } : {}),
      ...(entry.meta ? { meta: entry.meta } : {}),
    };
    entries.push(rec);
    if (entries.length > MAX_STREAM_ENTRIES) {
      entries.shift();
    }
    return rec;
  }

  function feedCodexEvent(ev) {
    const type = ev.type || "";
    if (type === "thread.started") {
      push({
        kind: "system",
        title: `Codex session started · thread ${ev.thread_id || "?"}`,
      });
      return;
    }

    if (type === "turn.started") {
      turns += 1;
      push({
        kind: "turn",
        title: `Turn #${turns}`,
      });
      return;
    }

    if (type === "item.started" && ev.item) {
      const item = ev.item;
      const id = item.id || `item_${seq + 1}`;
      if (item.type === "command_execution") {
        const cmd = String(item.command || "").trim();
        activeTools.set(id, { id, name: "shell", title: cmd || "shell", startedAt: Date.now(), partial: "" });
        push({
          kind: "cmd_start",
          title: cmd || "shell",
          meta: { tool: "shell", id },
        });
      } else if (item.type === "mcp_tool_call") {
        const name = `mcp:${item.server || "?"}/${item.tool || "?"}`;
        const title = formatToolTitle(name, item.arguments);
        activeTools.set(id, { id, name, title, startedAt: Date.now(), partial: "" });
        push({
          kind: "tool_start",
          title,
          meta: { tool: name, id },
        });
      } else if (item.type === "file_change") {
        activeTools.set(id, { id, name: "file_change", title: "file_change", startedAt: Date.now(), partial: "" });
      } else if (item.type === "web_search") {
        const q = compactOneLine(item.query || "", 180);
        activeTools.set(id, { id, name: "web_search", title: `web_search: ${q}`, startedAt: Date.now(), partial: "" });
        push({
          kind: "tool_start",
          title: `web_search: ${q}`,
          meta: { tool: "web_search", id },
        });
      }
      return;
    }

    if (type === "item.completed" && ev.item) {
      const item = ev.item;
      const id = item.id || "";
      const active = id ? activeTools.get(id) : null;
      if (id) activeTools.delete(id);
      const durationMs = active ? Date.now() - active.startedAt : undefined;

      if (item.type === "reasoning") {
        const text = typeof item.text === "string" ? item.text.trim() : "";
        if (text) {
          push({
            kind: "thinking",
            title: "reasoning",
            body: clipText(text, MAX_THINKING_CHARS),
          });
        }
        return;
      }

      if (item.type === "agent_message") {
        const text = typeof item.text === "string" ? item.text.trim() : "";
        if (text) {
          push({
            kind: item.phase === "commentary" ? "commentary" : "assistant",
            title: item.phase === "commentary" ? "Codex" : "Codex 回复",
            body: clipText(text, MAX_ASSISTANT_CHARS),
          });
        }
        return;
      }

      if (item.type === "command_execution") {
        const cmd = String(item.command || active?.title || "shell").trim();
        const exitCode = item.exit_code ?? null;
        const isError = item.status === "failed" || (typeof exitCode === "number" && exitCode !== 0);
        const output = typeof item.aggregated_output === "string" ? item.aggregated_output.trim() : "";
        push({
          kind: "cmd_done",
          title: cmd,
          body: output ? clipText(output, MAX_BODY_CHARS) : "",
          meta: {
            tool: "shell",
            exitCode,
            isError,
            durationMs,
            outputChars: output.length,
          },
        });
        return;
      }

      if (item.type === "file_change") {
        const changes = Array.isArray(item.changes)
          ? item.changes.map((c) => `${c.kind || "edit"}  ${c.path || "?"}`)
          : [];
        push({
          kind: "file_change",
          title: `文件变更 (${changes.length || 1})`,
          body: clipText(changes.join("\n"), MAX_BODY_CHARS),
          meta: { isError: item.status === "failed", durationMs },
        });
        return;
      }

      if (item.type === "mcp_tool_call") {
        const name = `mcp:${item.server || "?"}/${item.tool || "?"}`;
        const isError = item.status === "failed" || Boolean(item.error);
        let body = "";
        if (item.error) {
          body = typeof item.error === "string" ? item.error : JSON.stringify(item.error);
        } else if (item.result) {
          body = typeof item.result === "string" ? item.result : extractPiToolResult(item.result) || JSON.stringify(item.result);
        }
        push({
          kind: "tool_done",
          title: active?.title || name,
          body: body ? clipText(body, MAX_BODY_CHARS) : "",
          meta: { tool: name, isError, durationMs, outputChars: body.length },
        });
        return;
      }

      if (item.type === "error") {
        push({
          kind: "error",
          title: "Codex Error",
          body: clipText(String(item.message || "Codex item error"), MAX_BODY_CHARS),
        });
      }
      return;
    }

    if (type === "turn.completed") {
      const u = ev.usage;
      const usageStr = u ? `in ${u.input_tokens ?? 0} / out ${u.output_tokens ?? 0}` : "done";
      push({
        kind: "turn_done",
        title: `Turn #${turns || 1} 完成 · ${usageStr}`,
      });
      return;
    }

    if (type === "turn.failed" || type === "error") {
      const msg = ev.error?.message || ev.message || JSON.stringify(ev);
      push({
        kind: "error",
        title: type,
        body: clipText(String(msg), MAX_BODY_CHARS),
      });
    }
  }

  function feedPiEvent(ev) {
    const type = ev.type || "";
    if (type === "session") {
      push({
        kind: "system",
        title: `Pi session ${ev.id || "?"}${ev.cwd ? ` · ${ev.cwd}` : ""}`,
      });
      return;
    }

    if (type === "turn_start") {
      turns += 1;
      liveThinking = "";
      liveText = "";
      lastFlushedThinking = "";
      push({
        kind: "turn",
        title: `Turn #${turns}`,
      });
      return;
    }

    if (type === "message_start" && ev.message?.role === "user") {
      const text = extractPiText(ev.message.content).trim();
      if (text) {
        push({
          kind: "user",
          title: "Prompt",
          body: clipText(text, 1200),
          meta: { collapsedByDefault: text.length > 260 },
        });
      }
      return;
    }

    if (type === "message_update") {
      const ame = ev.assistantMessageEvent;
      if (!ame) return;
      if (ame.type === "thinking_delta" && typeof ame.delta === "string") {
        liveThinking += ame.delta;
        if (liveThinking.length > MAX_THINKING_CHARS * 2) {
          liveThinking = liveThinking.slice(-MAX_THINKING_CHARS * 2);
        }
      } else if (ame.type === "thinking_end") {
        const finalThink = (typeof ame.content === "string" && ame.content.trim()) || liveThinking.trim();
        liveThinking = "";
        if (finalThink && finalThink !== lastFlushedThinking) {
          lastFlushedThinking = finalThink;
          push({
            kind: "thinking",
            title: "thinking",
            body: clipText(finalThink, MAX_THINKING_CHARS),
          });
        }
      } else if (ame.type === "text_delta" && typeof ame.delta === "string") {
        liveText += ame.delta;
        if (liveText.length > MAX_ASSISTANT_CHARS * 2) {
          liveText = liveText.slice(-MAX_ASSISTANT_CHARS * 2);
        }
      } else if (ame.type === "text_end" && typeof ame.content === "string") {
        liveText = ame.content;
      } else if (ame.type === "error") {
        const err = typeof ame.error === "string" ? ame.error : ame.error?.message || ame.reason || "stream error";
        push({
          kind: "error",
          title: "Stream Error",
          body: clipText(String(err), MAX_BODY_CHARS),
        });
      }
      return;
    }

    if (type === "tool_execution_start") {
      const id = ev.toolCallId || `tool_${seq + 1}`;
      const name = ev.toolName || "tool";
      const isCmd = name === "bash" || name === "shell" || name === "exec";
      const title = isCmd && typeof ev.args?.command === "string"
        ? ev.args.command.trim()
        : formatToolTitle(name, ev.args);
      activeTools.set(id, { id, name, title, startedAt: Date.now(), partial: "" });
      push({
        kind: isCmd ? "cmd_start" : "tool_start",
        title,
        meta: { tool: name, id },
      });
      return;
    }

    if (type === "tool_execution_update") {
      const id = ev.toolCallId || "";
      const active = id ? activeTools.get(id) : null;
      if (active) {
        const txt = extractPiToolResult(ev.partialResult);
        if (txt) active.partial = clipText(txt, 1600);
      }
      return;
    }

    if (type === "tool_execution_end") {
      const id = ev.toolCallId || "";
      const active = id ? activeTools.get(id) : null;
      if (id) activeTools.delete(id);
      const name = ev.toolName || active?.name || "tool";
      const isCmd = name === "bash" || name === "shell" || name === "exec";
      const isFileEdit = name === "edit" || name === "write";
      const isError = Boolean(ev.isError);
      const durationMs =
        typeof ev.durationMs === "number"
          ? Math.round(ev.durationMs)
          : active
            ? Date.now() - active.startedAt
            : undefined;
      const output = extractPiToolResult(ev.result);
      const collapsedByDefault = !isError && !isCmd && !isFileEdit && output.length > 300;
      push({
        kind: isCmd ? "cmd_done" : isFileEdit ? "file_change" : "tool_done",
        title: active?.title || name,
        body: output ? clipText(output, MAX_BODY_CHARS) : "",
        meta: {
          tool: name,
          isError,
          durationMs,
          outputChars: output.length,
          collapsedByDefault,
        },
      });
      return;
    }

    if (type === "message_end" && ev.message?.role === "assistant") {
      const msg = ev.message;
      const text = (extractPiText(msg.content) || liveText || "").trim();
      liveText = "";
      liveThinking = "";
      if (msg.errorMessage) {
        push({
          kind: "error",
          title: "Pi Assistant Error",
          body: clipText(String(msg.errorMessage), MAX_BODY_CHARS),
        });
      } else if (text) {
        push({
          kind: msg.stopReason === "toolUse" ? "commentary" : "assistant",
          title: msg.stopReason === "toolUse" ? "Pi" : "Pi 回复",
          body: clipText(text, MAX_ASSISTANT_CHARS),
        });
      }
      return;
    }

    if (type === "auto_retry_start") {
      push({
        kind: "warn",
        title: `自动重试 ${ev.attempt ?? "?"}/${ev.maxAttempts ?? "?"}`,
        body: ev.errorMessage ? clipText(String(ev.errorMessage), 800) : "",
      });
      return;
    }

    if (type === "auto_retry_end") {
      push({
        kind: ev.success ? "system" : "error",
        title: ev.success ? `重试成功 (attempt ${ev.attempt ?? "?"})` : "自动重试失败",
        body: !ev.success && ev.finalError ? clipText(String(ev.finalError), 800) : "",
      });
      return;
    }

    if (type === "compaction_start" || type === "compaction_end") {
      push({
        kind: "system",
        title: type === "compaction_start" ? `上下文压缩开始 (${ev.reason || "auto"})` : "上下文压缩完成",
      });
    }
  }

  function feedAgyEvent(ev) {
    const evType = ev.event || ev.type;

    if (evType === "init") {
      const cid = ev.conversation_id || "?";
      const pm = ev.init?.permission_mode ? ` · mode=${ev.init.permission_mode}` : "";
      push({
        kind: "system",
        title: `Antigravity session started · ${cid}${pm}`,
      });
      return;
    }

    if (evType === "step_update" && ev.step_update && typeof ev.step_update === "object") {
      const su = ev.step_update;
      const stepType = su.step_type || "";
      const stepState = su.state || "";
      const stepKey = `agy-step-${su.step_index ?? seq}`;

      if (stepType === "user_input") {
        if (stepState === "DONE") {
          turns += 1;
          liveThinking = "";
          liveText = "";
          push({ kind: "turn", title: `Turn #${turns}` });
        }
        return;
      }

      if (stepType === "tool") {
        const toolName = su.tool_name || su.tool_info?.name || "tool";
        const params = su.tool_info?.parameters || {};
        const cmdText = params.CommandLine || params.command || "";
        const isShell = toolName === "run_command" || toolName === "send_command_input";
        const isFile =
          toolName === "edit_file" ||
          toolName === "write_file" ||
          toolName === "multi_replace_file_content" ||
          toolName === "sed_file";
        const title = isShell
          ? compactOneLine(cmdText || toolName, 220)
          : formatToolTitle(toolName, {
              path: params.Path || params.TargetFile || params.DirectoryPath || params.SearchPath,
              pattern: params.Query || params.Pattern,
              command: cmdText,
            });

        if (stepState === "ACTIVE") {
          activeTools.set(stepKey, {
            id: stepKey,
            name: toolName,
            title,
            startedAt: Date.now(),
            partial: "",
          });
          push({
            kind: isShell ? "cmd_start" : "tool_start",
            title,
            meta: { toolName },
          });
          return;
        }

        if (stepState === "DONE" || stepState === "ERROR" || stepState === "CANCELLED") {
          const prev = activeTools.get(stepKey);
          const durationMs =
            typeof su.duration_seconds === "number"
              ? Math.round(su.duration_seconds * 1000)
              : prev
                ? Date.now() - prev.startedAt
                : null;
          activeTools.delete(stepKey);

          const isErr = stepState === "ERROR" || Boolean(su.tool_info?.error);
          const errText = su.tool_info?.error
            ? `${su.tool_info.error.type || "ERROR"}: ${su.tool_info.error.message || ""}`.trim()
            : "";
          const outRaw =
            typeof su.tool_info?.output === "string"
              ? su.tool_info.output
              : su.tool_info?.output != null
                ? JSON.stringify(su.tool_info.output, null, 2)
                : "";
          const body = clipText(errText || outRaw, MAX_BODY_CHARS);

          push({
            kind: isShell ? "cmd_done" : isFile ? "file_change" : "tool_done",
            title: prev?.title || title,
            body,
            meta: {
              toolName,
              isError: isErr,
              durationMs,
              outputChars: (errText || outRaw).length,
              collapsedByDefault: !isErr && body.length > 600,
            },
          });
        }
        return;
      }

      if (stepType === "agent_response") {
        if (typeof su.thinking_delta === "string" && su.thinking_delta) {
          liveThinking += su.thinking_delta;
        }
        if (typeof su.text_delta === "string" && su.text_delta) {
          liveText += su.text_delta;
        }
        if (stepState === "DONE") {
          if (liveThinking.trim()) {
            push({
              kind: "thinking",
              title: "Antigravity 思考",
              body: clipText(liveThinking.trim(), MAX_THINKING_CHARS),
            });
          }
          if (liveText.trim()) {
            push({
              kind: "assistant",
              title: "Antigravity 回复",
              body: clipText(liveText.trim(), MAX_ASSISTANT_CHARS),
            });
          }
          liveThinking = "";
          liveText = "";
        }
        return;
      }

      if (stepType === "error") {
        push({
          kind: "error",
          title: "Antigravity 错误",
          body: clipText(su.error || su.message || "Unknown step error", 2000),
        });
      }
      return;
    }

    if (evType === "result" && ev.result && typeof ev.result === "object") {
      const r = ev.result;
      const status = String(r.status || "").toUpperCase();
      if (status && status !== "SUCCESS" && status !== "OK" && status !== "COMPLETED") {
        push({
          kind: "error",
          title: `Antigravity 异常结束 (${r.status})`,
          body: clipText(r.error || r.message || "", 2000),
        });
        return;
      }
      const usage = r.usage;
      const usageSummary = usage
        ? ` · in=${usage.input_tokens ?? 0} out=${usage.output_tokens ?? 0}${usage.thinking_tokens ? ` think=${usage.thinking_tokens}` : ""}`
        : "";
      push({
        kind: "turn_done",
        title: `Turn 完成${usageSummary}`,
      });
      return;
    }

    if (evType === "error") {
      push({
        kind: "error",
        title: "Antigravity 错误",
        body: clipText(ev.message || ev.error?.message || String(ev.error || "Unknown error"), 2000),
      });
    }
  }

  return {
    feedJsonLine(line) {
      if (!line) return;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        push({ kind: "stdout", body: clipText(line, MAX_BODY_CHARS) });
        return;
      }
      if (!parsed || typeof parsed !== "object") return;
      if (agent === "codex") feedCodexEvent(parsed);
      else if (agent === "agy") feedAgyEvent(parsed);
      else feedPiEvent(parsed);
    },
    feedStderrLine(line) {
      if (!line) return;
      push({
        kind: "stderr",
        body: clipText(line, 1200),
      });
    },
    finalize(status, reason) {
      for (const active of activeTools.values()) {
        push({
          kind: "warn",
          title: `${active.title} (${reason || status})`,
        });
      }
      activeTools.clear();
      liveThinking = "";
      liveText = "";
      push({
        kind: status === "completed" ? "system" : "warn",
        title: `进程结束 · status=${status}${reason ? ` (${reason})` : ""}`,
      });
    },
    getSlice({ afterSeq = 0, limit = 160 } = {}) {
      const safeAfter = Math.max(0, Number(afterSeq) || 0);
      const safeLimit = Math.max(10, Math.min(400, Number(limit) || 160));
      let filtered;
      let reset = false;
      let hasMore = false;
      let nextSeq;

      if (safeAfter === 0) {
        filtered = entries.slice(-safeLimit);
        nextSeq = filtered.length > 0 ? filtered[filtered.length - 1].seq : seq;
      } else {
        const earliestSeq = entries.length > 0 ? entries[0].seq : seq;
        if (entries.length > 0 && safeAfter < earliestSeq - 1) {
          // Ring buffer evicted entries after `safeAfter`; signal resync and return forward page from earliest available.
          reset = true;
          filtered = entries.slice(0, safeLimit);
          hasMore = entries.length > filtered.length;
          nextSeq = filtered.length > 0 ? filtered[filtered.length - 1].seq : seq;
        } else {
          const newer = entries.filter((e) => e.seq > safeAfter);
          // Strict forward pagination so bursts never silently skip intermediate events.
          filtered = newer.slice(0, safeLimit);
          hasMore = newer.length > filtered.length;
          nextSeq = filtered.length > 0 ? filtered[filtered.length - 1].seq : safeAfter;
        }
      }
      const activeList = [...activeTools.values()].map((t) => ({
        id: t.id,
        name: t.name,
        title: t.title,
        running_sec: Math.round((Date.now() - t.startedAt) / 100) / 10,
        partial: t.partial || "",
      }));
      return {
        reset,
        has_more: hasMore,
        next_seq: nextSeq,
        latest_seq: seq,
        total_entries: entries.length,
        entries: filtered,
        live_stream: {
          thinking: liveThinking ? clipText(liveThinking, MAX_THINKING_CHARS) : "",
          text: liveText ? clipText(liveText, MAX_ASSISTANT_CHARS) : "",
          active_tools: activeList,
        },
      };
    },
  };
}

/**
 * Disk-backed incremental terminal stream cache for workers owned by another MCP instance
 * or historical workers loaded after restart. Reads only newly appended bytes on each poll.
 */
export class DiskTerminalStreamCache {
  constructor(maxEntries = 16) {
    this.maxEntries = maxEntries;
    this.cache = new Map();
  }

  _evictIfNeeded() {
    while (this.cache.size > this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      this.cache.delete(oldestKey);
    }
  }

  _readDelta(filePath, stateKey, onChunk) {
    if (!filePath || !fs.existsSync(filePath)) return;
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return;
    }
    const prevOffset = stateKey.offset || 0;
    if (stat.size <= prevOffset) return;
    const toRead = stat.size - prevOffset;
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(Math.min(toRead, 8 * 1024 * 1024));
      let pos = prevOffset;
      while (pos < stat.size) {
        const chunkLen = Math.min(buf.length, stat.size - pos);
        const bytesRead = fs.readSync(fd, buf, 0, chunkLen, pos);
        if (bytesRead <= 0) break;
        onChunk(buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
      stateKey.offset = pos;
    } finally {
      fs.closeSync(fd);
    }
  }

  getSlice({ workerId, agent, jsonlLogPath, stderrLogPath, status = null, error = null, afterSeq = 0, limit = 160 }) {
    let entry = this.cache.get(workerId);
    if (!entry) {
      const builder = createTerminalStreamBuilder(agent);
      entry = {
        builder,
        jsonlState: { offset: 0 },
        stderrState: { offset: 0 },
        jsonlSplitter: createLfLineSplitter((line) => builder.feedJsonLine(line)),
        stderrSplitter: createLfLineSplitter((line) => builder.feedStderrLine(line)),
        finalized: false,
      };
      this.cache.set(workerId, entry);
      this._evictIfNeeded();
    } else {
      // Refresh LRU order
      this.cache.delete(workerId);
      this.cache.set(workerId, entry);
    }

    this._readDelta(jsonlLogPath, entry.jsonlState, (chunk) => entry.jsonlSplitter.push(chunk));
    this._readDelta(stderrLogPath, entry.stderrState, (chunk) => entry.stderrSplitter.push(chunk));

    // Mirror owning-instance finalization when SQLite reports a terminal status so cross-instance views
    // clear active_tools and emit interrupted tool warnings + process-ended markers consistently.
    if (status && TERMINAL_STATUSES.has(status) && !entry.finalized) {
      entry.jsonlSplitter.end();
      entry.stderrSplitter.end();
      entry.builder.finalize(status, error || status);
      entry.finalized = true;
    }

    return entry.builder.getSlice({ afterSeq, limit });
  }
}
