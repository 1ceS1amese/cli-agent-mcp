import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getCodexHome(override) {
  return override || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

function getPiAgentDir(override) {
  return override || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

/**
 * Encode a cwd the same way Pi encodes session bucket directories:
 * strip leading path separators and replace `/`, `\`, `:` with `-`, wrapped in `--...--`.
 */
export function encodePiCwdDir(cwd) {
  const cleaned = String(cwd || "")
    .replace(/^[/\\]+/, "")
    .replace(/[/\\:]/g, "-");
  return `--${cleaned}--`;
}

/**
 * Locate the Pi JSONL session file on disk for a given (sessionId, cwd).
 */
export function findPiSessionFile({ sessionId, cwd, piAgentDir } = {}) {
  if (!sessionId) return null;
  const baseSessionsDir = process.env.PI_CODING_AGENT_SESSION_DIR || path.join(getPiAgentDir(piAgentDir), "sessions");
  if (!fs.existsSync(baseSessionsDir)) return null;

  const suffix = `_${sessionId}.jsonl`;
  const searchDirs = [];
  if (cwd) {
    const bucket = path.join(baseSessionsDir, encodePiCwdDir(cwd));
    if (fs.existsSync(bucket)) searchDirs.push(bucket);
  }
  try {
    for (const entry of fs.readdirSync(baseSessionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(baseSessionsDir, entry.name);
      if (!searchDirs.includes(full)) searchDirs.push(full);
    }
  } catch {
    // ignore
  }

  for (const dir of searchDirs) {
    try {
      const files = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith(suffix) || f === `${sessionId}.jsonl`)
        .sort()
        .reverse();
      if (files.length > 0) {
        return path.join(dir, files[0]);
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function lastIndexedCodexName(indexFile, sessionId) {
  try {
    if (!fs.existsSync(indexFile)) return null;
    const raw = fs.readFileSync(indexFile, "utf8");
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line || !line.includes(sessionId)) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed.id === sessionId && typeof parsed.thread_name === "string") {
          return parsed.thread_name;
        }
      } catch {
        // ignore malformed line
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Sync a named session into Codex's native metadata (`state_5.sqlite` + `session_index.jsonl`)
 * so the session appears by `session_name` inside `codex resume`, `codex resume "<name>"`,
 * `codex agents`, and Codex Desktop.
 *
 * Strictly guarded so mock tests never touch the user's real `~/.codex`.
 */
export async function syncCodexSessionName({ sessionId, sessionName, codexHome } = {}) {
  if (process.env.CLI_AGENT_MCP_SKIP_NATIVE_SYNC === "1") {
    return { synced: false, detail: "skipped (CLI_AGENT_MCP_SKIP_NATIVE_SYNC=1)" };
  }
  if (!sessionId || !sessionName) {
    return { synced: false, detail: "missing sessionId or sessionName" };
  }

  const home = getCodexHome(codexHome);
  if (!fs.existsSync(home)) {
    return { synced: false, detail: `codex home not found (${home})` };
  }

  // Only sync real UUID thread IDs unless caller explicitly pointed CODEX_HOME to an isolated dir.
  const customHome = Boolean(codexHome || process.env.CODEX_HOME);
  if (!customHome && !UUID_RE.test(sessionId)) {
    return { synced: false, detail: "non-UUID mock thread_id; native sync skipped" };
  }

  let sqliteUpdated = false;
  let sqliteRowFound = false;
  const dbPath = path.join(home, "state_5.sqlite");

  if (fs.existsSync(dbPath)) {
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(dbPath);
      try {
        db.exec("PRAGMA busy_timeout = 2000;");
        const row = db.prepare("SELECT id, source, name FROM threads WHERE id = ?").get(sessionId);
        if (row) {
          sqliteRowFound = true;
          const res = db
            .prepare(
              "UPDATE threads SET name = ?, source = CASE WHEN source = 'exec' THEN 'cli' ELSE source END WHERE id = ?"
            )
            .run(sessionName, sessionId);
          sqliteUpdated = res.changes > 0;
        }
      } finally {
        db.close();
      }
    } catch (err) {
      return { synced: false, detail: `sqlite sync error: ${err?.message || String(err)}` };
    }
  }

  // Do not pollute real ~/.codex/session_index.jsonl if the thread doesn't exist in state_5.sqlite.
  if (!customHome && fs.existsSync(dbPath) && !sqliteRowFound) {
    return { synced: false, detail: "thread not yet present in state_5.sqlite" };
  }

  let indexUpdated = false;
  const indexFile = path.join(home, "session_index.jsonl");
  try {
    const existingName = lastIndexedCodexName(indexFile, sessionId);
    if (existingName !== sessionName) {
      const entry = JSON.stringify({
        id: sessionId,
        thread_name: sessionName,
        updated_at: new Date().toISOString(),
      });
      fs.appendFileSync(indexFile, `${entry}\n`, "utf8");
      indexUpdated = true;
    } else {
      indexUpdated = true;
    }
  } catch (err) {
    return {
      synced: sqliteUpdated,
      detail: `sqlite=${sqliteUpdated}, index error: ${err?.message || String(err)}`,
    };
  }

  const parts = [];
  if (indexUpdated) parts.push("session_index.jsonl");
  if (sqliteUpdated) parts.push("state_5.sqlite(name+cli)");
  return {
    synced: indexUpdated || sqliteUpdated,
    detail: parts.join(" + ") || "no changes",
  };
}
