import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { getAgentAdapter } from "./adapters/registry.mjs";

const MAX_STORED_SESSIONS = 200;
const MAX_STORED_WORKERS = 200;
const UNSAFE_SESSION_NAME_RE = /[\x00-\x1f\x7f"%&|<>()^!]/;
const PI_VALID_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function normalizeSessionName(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/\s+/g, " ");
}

export function validateSessionName(raw) {
  const name = normalizeSessionName(raw);
  if (name.length < 2 || name.length > 80) {
    throw new Error(`Parameter "session_name" must be 2..80 characters long, got length ${name.length}.`);
  }
  if (UNSAFE_SESSION_NAME_RE.test(name)) {
    throw new Error(
      `Parameter "session_name" contains unsupported control or shell metacharacters (forbidden: quotes, %, &, |, <, >, (, ), ^, !, newlines).`
    );
  }
  return name;
}

export function normalizeCwdForCompare(cwd) {
  const resolved = path.resolve(cwd);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Derive a deterministic Pi-compatible `--session-id` from any human-readable `session_name`.
 * Pi requires IDs matching `[A-Za-z0-9._-]` that start and end with an alphanumeric char.
 */
export function derivePiSessionId(sessionName, uniqueSuffix = null) {
  const normalized = normalizeSessionName(sessionName);
  const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 8);
  const suffix = uniqueSuffix ? `-${String(uniqueSuffix).replace(/[^A-Za-z0-9]/g, "").slice(0, 8)}` : "";

  if (!suffix && PI_VALID_ID_RE.test(normalized) && normalized.length >= 2) {
    return normalized;
  }

  const asciiPrefix = normalized
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "")
    .slice(0, 40);

  const base = asciiPrefix ? `${asciiPrefix}-${hash}` : `s-${hash}`;
  const candidate = `${base}${suffix}`.slice(0, 64).replace(/[^A-Za-z0-9]+$/g, "");
  return PI_VALID_ID_RE.test(candidate) ? candidate : `s-${hash}${suffix.replace(/[^A-Za-z0-9]/g, "") || "0"}`;
}

export function buildCliCommands(agent, opts = {}) {
  const adapter = getAgentAdapter(agent);
  if (adapter && typeof adapter.buildCliCommands === "function") {
    return adapter.buildCliCommands(opts);
  }
  return { cwd: opts.cwd || null };
}

export function makeSessionKey(agent, sessionName) {
  return `${agent}::${normalizeSessionName(sessionName)}`;
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function rowToSession(row) {
  if (!row) return null;
  return {
    key: row.key,
    binding_id: row.binding_id || null,
    session_name: row.session_name,
    agent: row.agent,
    session_id: row.session_id || null,
    session_file: row.session_file || null,
    cwd: row.cwd,
    label: row.label || null,
    model: row.model || null,
    effort: row.effort || null,
    sandbox: row.sandbox || null,
    permission_mode: row.permission_mode || null,
    tools: row.tools || null,
    no_mcp: Boolean(row.no_mcp),
    no_extensions: Boolean(row.no_extensions),
    skip_git_repo_check: row.skip_git_repo_check !== 0,
    status: row.status,
    run_count: Number(row.run_count) || 1,
    last_worker_id: row.last_worker_id || null,
    recent_worker_ids: parseJsonSafe(row.recent_worker_ids, []),
    last_message_preview: row.last_message_preview || "",
    last_error: row.last_error || null,
    native_synced: Boolean(row.native_synced),
    native_sync_detail: row.native_sync_detail || null,
    cli_commands: parseJsonSafe(row.cli_commands, {}),
    owner_instance_id: row.owner_instance_id || null,
    owner_pid: row.owner_pid || null,
    active_worker_id: row.active_worker_id || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function rowToWorker(row) {
  if (!row) return null;
  return {
    worker_id: row.worker_id,
    instance_id: row.instance_id,
    owner_pid: row.owner_pid,
    agent: row.agent,
    mode: row.mode,
    session_name: row.session_name || null,
    reused_session: Boolean(row.reused_session),
    label: row.label || null,
    status: row.status,
    pid: row.pid || null,
    cwd: row.cwd,
    model: row.model || null,
    effort: row.effort || null,
    sandbox: row.sandbox || null,
    permission_mode: row.permission_mode || null,
    tools: row.tools || null,
    session_id: row.session_id || null,
    elapsed_sec: Number(row.elapsed_sec) || 0,
    idle_sec: Number(row.idle_sec) || 0,
    turns: Number(row.turns) || 0,
    event_count: Number(row.event_count) || 0,
    active_tools: parseJsonSafe(row.active_tools, []),
    recent_tools: parseJsonSafe(row.recent_tools, []),
    recent_events: parseJsonSafe(row.recent_events, []),
    last_message_preview: row.last_message_preview || "",
    usage: parseJsonSafe(row.usage, null),
    error: row.error || null,
    started_at: row.started_at,
    ended_at: row.ended_at || null,
    logs: parseJsonSafe(row.logs, {}),
    cli_commands: parseJsonSafe(row.cli_commands, {}),
    stop_requested: Boolean(row.stop_requested),
    updated_at: row.updated_at,
  };
}

/**
 * Multi-process safe persistent store backed by Node's built-in SQLite (`node:sqlite`, WAL mode).
 * Shared across concurrent MCP server instances and the terminal CLI monitor.
 */
export class SessionStore {
  constructor(runsDir, { instanceId = null, readOnly = false } = {}) {
    this.runsDir = runsDir;
    this.instanceId = instanceId || `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    this.readOnly = Boolean(readOnly);
    this.dbFile = path.join(runsDir, "state.sqlite");
    this.sessionsFile = this.dbFile;
    this.legacySessionsJson = path.join(runsDir, "sessions.json");
    this.db = null;
    this._closed = false;

    if (!this.readOnly) {
      ensureDir(this.runsDir);
      this._openWritable();
    } else if (fs.existsSync(this.dbFile)) {
      this._openWritable();
    }
  }

  _openWritable() {
    if (this.db) return;
    ensureDir(this.runsDir);
    const db = new DatabaseSync(this.dbFile);
    // CRITICAL: busy_timeout MUST be set BEFORE PRAGMA journal_mode = WAL and DDL so
    // multiple processes cold-starting on the same new state.sqlite never hit SQLITE_BUSY.
    db.exec("PRAGMA busy_timeout = 5000;");
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        db.exec("PRAGMA journal_mode = WAL;");
        db.exec("PRAGMA synchronous = NORMAL;");
        break;
      } catch (err) {
        if (!/locked|busy/i.test(err?.message || "") || attempt === 7) {
          db.close();
          throw err;
        }
        // Brief synchronous backoff before retrying WAL negotiation.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30 * (attempt + 1));
      }
    }
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        key TEXT PRIMARY KEY,
        binding_id TEXT,
        session_name TEXT NOT NULL,
        agent TEXT NOT NULL,
        session_id TEXT,
        session_file TEXT,
        cwd TEXT NOT NULL,
        label TEXT,
        model TEXT,
        effort TEXT,
        sandbox TEXT,
        permission_mode TEXT,
        tools TEXT,
        no_mcp INTEGER NOT NULL DEFAULT 0,
        no_extensions INTEGER NOT NULL DEFAULT 0,
        skip_git_repo_check INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL,
        run_count INTEGER NOT NULL DEFAULT 1,
        last_worker_id TEXT,
        recent_worker_ids TEXT NOT NULL DEFAULT '[]',
        last_message_preview TEXT NOT NULL DEFAULT '',
        last_error TEXT,
        native_synced INTEGER NOT NULL DEFAULT 0,
        native_sync_detail TEXT,
        cli_commands TEXT NOT NULL DEFAULT '{}',
        owner_instance_id TEXT,
        owner_pid INTEGER,
        active_worker_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workers (
        worker_id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL,
        owner_pid INTEGER NOT NULL,
        agent TEXT NOT NULL,
        mode TEXT NOT NULL,
        session_name TEXT,
        reused_session INTEGER NOT NULL DEFAULT 0,
        label TEXT,
        status TEXT NOT NULL,
        pid INTEGER,
        cwd TEXT NOT NULL,
        model TEXT,
        effort TEXT,
        sandbox TEXT,
        permission_mode TEXT,
        tools TEXT,
        session_id TEXT,
        elapsed_sec REAL NOT NULL DEFAULT 0,
        idle_sec REAL NOT NULL DEFAULT 0,
        turns INTEGER NOT NULL DEFAULT 0,
        event_count INTEGER NOT NULL DEFAULT 0,
        active_tools TEXT NOT NULL DEFAULT '[]',
        recent_tools TEXT NOT NULL DEFAULT '[]',
        recent_events TEXT NOT NULL DEFAULT '[]',
        last_message_preview TEXT NOT NULL DEFAULT '',
        usage TEXT,
        error TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        logs TEXT NOT NULL DEFAULT '{}',
        cli_commands TEXT NOT NULL DEFAULT '{}',
        stop_requested INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_name ON sessions(session_name);
      CREATE INDEX IF NOT EXISTS idx_workers_started ON workers(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_workers_status ON workers(status);
      CREATE INDEX IF NOT EXISTS idx_workers_session ON workers(agent, session_name);
    `);

    for (const ddl of [
      "ALTER TABLE workers ADD COLUMN stop_requested INTEGER NOT NULL DEFAULT 0;",
      "ALTER TABLE workers ADD COLUMN model TEXT;",
      "ALTER TABLE workers ADD COLUMN effort TEXT;",
      "ALTER TABLE workers ADD COLUMN sandbox TEXT;",
      "ALTER TABLE workers ADD COLUMN permission_mode TEXT;",
      "ALTER TABLE workers ADD COLUMN tools TEXT;",
      "ALTER TABLE sessions ADD COLUMN permission_mode TEXT;",
      "ALTER TABLE sessions ADD COLUMN binding_id TEXT;",
    ]) {
      try {
        this.db.exec(ddl);
      } catch {
        // Column already exists
      }
    }

    this._migrateLegacySessionsJson();
  }

  _ensureDb() {
    if (this._closed) return false;
    if (this.db) return true;
    if (!fs.existsSync(this.dbFile)) return false;
    this._openWritable();
    return Boolean(this.db);
  }

  _getMeta(key) {
    try {
      return this.db?.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value ?? null;
    } catch {
      return null;
    }
  }

  _setMeta(key, value) {
    this.db
      .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, String(value));
  }

  _markLegacySessionsJsonMigrated() {
    // Always record durable migration completion inside SQLite first so even if renaming fails,
    // the original sessions.json is preserved intact and will NEVER be re-imported.
    try {
      this._setMeta("legacy_sessions_migrated", "1");
    } catch {
      // non-fatal
    }
    const migratedPath = `${this.legacySessionsJson}.migrated`;
    try {
      if (fs.existsSync(migratedPath)) {
        const st = fs.statSync(migratedPath);
        if (st.isFile()) fs.unlinkSync(migratedPath);
      }
      fs.renameSync(this.legacySessionsJson, migratedPath);
    } catch {
      // Preserve original sessions.json if backup target path is unavailable/unwritable.
    }
  }

  _migrateLegacySessionsJson() {
    try {
      if (this._getMeta("legacy_sessions_migrated") === "1") return;
      if (!fs.existsSync(this.legacySessionsJson)) return;
      const existingCount = this.db.prepare("SELECT COUNT(*) AS cnt FROM sessions").get()?.cnt || 0;
      if (existingCount > 0) {
        // SQLite already holds authoritative state; mark migrated without re-importing.
        this._markLegacySessionsJsonMigrated();
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(this.legacySessionsJson, "utf8"));
      const items = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
      for (const s of items) {
        if (!s || !s.agent || !s.session_name || !s.cwd) continue;
        this.upsert({
          ...s,
          status: s.status === "running" ? "stopped" : s.status || "completed",
          active_worker_id: null,
          owner_instance_id: null,
          owner_pid: null,
        });
      }
      // Record migration flag & rename only after a successful parse/import so corrupt legacy files remain untouched.
      this._markLegacySessionsJsonMigrated();
    } catch {
      // ignore corrupt legacy json
    }
  }

  _withImmediateTx(fn) {
    this._openWritable();
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  /**
   * Reconcile any persisted `running` workers or sessions whose owning MCP server process has exited
   * (or belongs to this instance but is no longer active in memory).
   */
  reconcileStaleRunning(activeLocalWorkerIds = null) {
    if (!this._ensureDb()) return { reconciledWorkers: 0, reconciledSessions: 0 };
    const now = new Date().toISOString();
    let reconciledWorkers = 0;
    let reconciledSessions = 0;

    try {
      this._withImmediateTx(() => {
        const runningWorkers = this.db
          .prepare("SELECT worker_id, instance_id, owner_pid, pid, error FROM workers WHERE status = 'running'")
          .all();

        for (const w of runningWorkers) {
          const isLocal = w.instance_id === this.instanceId;
          let stale = false;
          if (isLocal && activeLocalWorkerIds instanceof Set) {
            stale = !activeLocalWorkerIds.has(w.worker_id);
          } else {
            stale = !isPidAlive(w.owner_pid);
          }
          if (!stale) continue;
          const errMsg = w.error || "MCP server exited before worker completed.";
          this.db
            .prepare(
              "UPDATE workers SET status = 'stopped', active_tools = '[]', idle_sec = 0, ended_at = COALESCE(ended_at, ?), error = ?, updated_at = ? WHERE worker_id = ? AND status = 'running'"
            )
            .run(now, errMsg, now, w.worker_id);
          reconciledWorkers += 1;
        }

        const runningSessions = this.db
          .prepare(
            "SELECT key, owner_instance_id, owner_pid, active_worker_id, last_error FROM sessions WHERE status = 'running' OR active_worker_id IS NOT NULL"
          )
          .all();

        for (const s of runningSessions) {
          const workerRow = s.active_worker_id
            ? this.db.prepare("SELECT status, owner_pid, instance_id FROM workers WHERE worker_id = ?").get(s.active_worker_id)
            : null;

          let isActuallyRunning = false;
          if (workerRow && workerRow.status === "running") {
            if (workerRow.instance_id === this.instanceId && activeLocalWorkerIds instanceof Set) {
              isActuallyRunning = activeLocalWorkerIds.has(s.active_worker_id);
            } else {
              isActuallyRunning = isPidAlive(workerRow.owner_pid);
            }
          } else if (!workerRow && s.owner_pid) {
            if (s.owner_instance_id === this.instanceId && activeLocalWorkerIds instanceof Set) {
              isActuallyRunning = Boolean(s.active_worker_id && activeLocalWorkerIds.has(s.active_worker_id));
            } else {
              isActuallyRunning = isPidAlive(s.owner_pid);
            }
          }

          if (isActuallyRunning) continue;

          const nextStatus = workerRow && workerRow.status !== "running" ? workerRow.status : "stopped";
          this.db
            .prepare(
              "UPDATE sessions SET status = CASE WHEN status = 'running' THEN ? ELSE status END, active_worker_id = NULL, owner_instance_id = NULL, owner_pid = NULL, updated_at = ? WHERE key = ?"
            )
            .run(nextStatus, now, s.key);
          reconciledSessions += 1;
        }
      });
    } catch {
      // non-fatal under transient read-only/lock conditions
    }

    return { reconciledWorkers, reconciledSessions };
  }

  /**
   * Atomically verify no other live instance is running a worker on `(agent, sessionName)` or `sessionId`,
   * and claim the session lock in SQLite before spawning the child process.
   */
  acquireSessionRun({
    agent,
    sessionName,
    sessionId,
    workerId,
    cwd,
    label,
    model,
    effort,
    sandbox,
    permissionMode,
    tools,
    noMcp,
    noExtensions,
    skipGitRepoCheck,
    resetSession = false,
    activeLocalWorkerIds = null,
  }) {
    this.reconcileStaleRunning(activeLocalWorkerIds);

    return this._withImmediateTx(() => {
      const now = new Date().toISOString();

      // Check cross-process conflict by session_id (if known).
      if (sessionId) {
        const activeBySid = this.db
          .prepare("SELECT worker_id, instance_id, owner_pid, session_name FROM workers WHERE agent = ? AND session_id = ? AND status = 'running'")
          .get(agent, sessionId);
        if (activeBySid) {
          throw new Error(
            `Session "${sessionName || sessionId}" (${agent}) already has a running worker (${activeBySid.worker_id}) in process ${activeBySid.owner_pid}. Wait for it or stop it before starting another turn.`
          );
        }
      }

      if (!sessionName) return null;

      const key = makeSessionKey(agent, sessionName);
      const existing = rowToSession(this.db.prepare("SELECT * FROM sessions WHERE key = ?").get(key));

      if (existing && (existing.status === "running" || existing.active_worker_id)) {
        throw new Error(
          `Session "${sessionName}" (${agent}) already has a running worker (${existing.active_worker_id || existing.last_worker_id}) in process ${existing.owner_pid || "?"}. Wait for it or stop it before starting another turn.`
        );
      }

      if (resetSession || !existing) {
        const nextRecord = {
          key,
          binding_id: crypto.randomUUID(),
          session_name: sessionName,
          agent,
          session_id: resetSession ? null : sessionId || null,
          session_file: null,
          cwd,
          label: label ?? null,
          model: model ?? null,
          effort: effort ?? null,
          sandbox: sandbox ?? null,
          permission_mode: permissionMode ?? null,
          tools: tools ?? null,
          no_mcp: Boolean(noMcp),
          no_extensions: Boolean(noExtensions),
          skip_git_repo_check: skipGitRepoCheck !== false,
          status: "running",
          run_count: 1,
          last_worker_id: workerId,
          recent_worker_ids: [workerId],
          last_message_preview: "",
          last_error: null,
          native_synced: false,
          native_sync_detail: null,
          cli_commands: buildCliCommands(agent, {
            sessionId: resetSession ? null : sessionId || null,
            sessionName,
            sessionFile: null,
            cwd,
          }),
          owner_instance_id: this.instanceId,
          owner_pid: process.pid,
          active_worker_id: workerId,
          created_at: now,
          updated_at: now,
        };
        this._writeSessionRow(nextRecord);
        this._pruneTables();
        return nextRecord;
      }

      const prevIds = Array.isArray(existing.recent_worker_ids) ? existing.recent_worker_ids : [];
      const recentWorkerIds = prevIds.includes(workerId) ? prevIds : [...prevIds.slice(-19), workerId];
      const nextSessionId = sessionId || existing.session_id || null;

      const updated = {
        ...existing,
        binding_id: existing.binding_id || crypto.randomUUID(),
        session_id: nextSessionId,
        cwd: cwd || existing.cwd,
        label: label ?? existing.label,
        model: model ?? existing.model,
        effort: effort ?? existing.effort,
        sandbox: sandbox ?? existing.sandbox,
        permission_mode: permissionMode ?? existing.permission_mode ?? null,
        tools: tools ?? existing.tools,
        no_mcp: noMcp !== undefined ? Boolean(noMcp) : existing.no_mcp,
        no_extensions: noExtensions !== undefined ? Boolean(noExtensions) : existing.no_extensions,
        skip_git_repo_check:
          skipGitRepoCheck !== undefined ? skipGitRepoCheck !== false : existing.skip_git_repo_check,
        status: "running",
        run_count: (existing.run_count || 0) + 1,
        last_worker_id: workerId,
        recent_worker_ids: recentWorkerIds,
        last_error: null,
        cli_commands: buildCliCommands(agent, {
          sessionId: nextSessionId,
          sessionName,
          sessionFile: existing.session_file,
          cwd: cwd || existing.cwd,
        }),
        owner_instance_id: this.instanceId,
        owner_pid: process.pid,
        active_worker_id: workerId,
        updated_at: now,
      };
      this._writeSessionRow(updated);
      this._pruneTables();
      return updated;
    });
  }

  _writeSessionRow(rec) {
    this.db
      .prepare(
        `INSERT INTO sessions (
          key, binding_id, session_name, agent, session_id, session_file, cwd, label, model, effort,
          sandbox, permission_mode, tools, no_mcp, no_extensions, skip_git_repo_check, status, run_count,
          last_worker_id, recent_worker_ids, last_message_preview, last_error,
          native_synced, native_sync_detail, cli_commands,
          owner_instance_id, owner_pid, active_worker_id, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?, ?
        )
        ON CONFLICT(key) DO UPDATE SET
          binding_id = excluded.binding_id,
          session_name = excluded.session_name,
          agent = excluded.agent,
          session_id = excluded.session_id,
          session_file = excluded.session_file,
          cwd = excluded.cwd,
          label = excluded.label,
          model = excluded.model,
          effort = excluded.effort,
          sandbox = excluded.sandbox,
          permission_mode = excluded.permission_mode,
          tools = excluded.tools,
          no_mcp = excluded.no_mcp,
          no_extensions = excluded.no_extensions,
          skip_git_repo_check = excluded.skip_git_repo_check,
          status = excluded.status,
          run_count = excluded.run_count,
          last_worker_id = excluded.last_worker_id,
          recent_worker_ids = excluded.recent_worker_ids,
          last_message_preview = excluded.last_message_preview,
          last_error = excluded.last_error,
          native_synced = excluded.native_synced,
          native_sync_detail = excluded.native_sync_detail,
          cli_commands = excluded.cli_commands,
          owner_instance_id = excluded.owner_instance_id,
          owner_pid = excluded.owner_pid,
          active_worker_id = excluded.active_worker_id,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at`
      )
      .run(
        rec.key,
        rec.binding_id ?? null,
        rec.session_name,
        rec.agent,
        rec.session_id ?? null,
        rec.session_file ?? null,
        rec.cwd,
        rec.label ?? null,
        rec.model ?? null,
        rec.effort ?? null,
        rec.sandbox ?? null,
        rec.permission_mode ?? null,
        rec.tools ?? null,
        rec.no_mcp ? 1 : 0,
        rec.no_extensions ? 1 : 0,
        rec.skip_git_repo_check !== false ? 1 : 0,
        rec.status || "completed",
        Number(rec.run_count) || 1,
        rec.last_worker_id ?? null,
        JSON.stringify(Array.isArray(rec.recent_worker_ids) ? rec.recent_worker_ids : []),
        rec.last_message_preview || "",
        rec.last_error ?? null,
        rec.native_synced ? 1 : 0,
        rec.native_sync_detail ?? null,
        JSON.stringify(rec.cli_commands || {}),
        rec.owner_instance_id ?? null,
        rec.owner_pid ?? null,
        rec.active_worker_id ?? null,
        rec.created_at,
        rec.updated_at
      );
  }

  _pruneTables() {
    try {
      this.db.exec(`
        DELETE FROM sessions WHERE key IN (
          SELECT key FROM sessions
          WHERE status != 'running'
          ORDER BY updated_at DESC
          LIMIT -1 OFFSET ${MAX_STORED_SESSIONS}
        );
      `);
      this.db.exec(`
        DELETE FROM workers WHERE worker_id IN (
          SELECT worker_id FROM workers
          WHERE status != 'running'
          ORDER BY started_at DESC
          LIMIT -1 OFFSET ${MAX_STORED_WORKERS}
        );
      `);
    } catch {
      // ignore prune error
    }
  }

  get(agent, sessionName) {
    if (!agent || !sessionName || !this._ensureDb()) return null;
    const row = this.db.prepare("SELECT * FROM sessions WHERE key = ?").get(makeSessionKey(agent, sessionName));
    return rowToSession(row);
  }

  findByName(sessionName) {
    const target = normalizeSessionName(sessionName);
    if (!target || !this._ensureDb()) return [];
    const rows = this.db
      .prepare("SELECT * FROM sessions WHERE session_name = ? ORDER BY updated_at DESC")
      .all(target);
    return rows.map(rowToSession);
  }

  findBySessionId(agent, sessionId) {
    if (!sessionId || !this._ensureDb()) return null;
    const row = agent
      ? this.db
          .prepare("SELECT * FROM sessions WHERE agent = ? AND session_id = ? ORDER BY updated_at DESC LIMIT 1")
          .get(agent, sessionId)
      : this.db
          .prepare("SELECT * FROM sessions WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1")
          .get(sessionId);
    return rowToSession(row);
  }

  upsert(record) {
    return this._withImmediateTx(() => {
      const key = makeSessionKey(record.agent, record.session_name);
      const prev = rowToSession(this.db.prepare("SELECT * FROM sessions WHERE key = ?").get(key)) || {};
      const now = new Date().toISOString();
      const merged = {
        ...prev,
        ...record,
        key,
        created_at: record.created_at || prev.created_at || now,
        updated_at: now,
      };
      this._writeSessionRow(merged);
      this._pruneTables();
      return merged;
    });
  }

  delete(agent, sessionName) {
    if (!this._ensureDb()) return false;
    const res = this.db.prepare("DELETE FROM sessions WHERE key = ?").run(makeSessionKey(agent, sessionName));
    return res.changes > 0;
  }

  list({ agent, status, cwd, limit = 50 } = {}) {
    if (!this._ensureDb()) return [];
    const clauses = [];
    const params = [];
    if (agent) {
      clauses.push("agent = ?");
      params.push(agent);
    }
    if (status) {
      clauses.push("status = ?");
      params.push(status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM sessions ${where} ORDER BY updated_at DESC`)
      .all(...params)
      .map(rowToSession);

    let filtered = rows;
    if (cwd) {
      const targetCwd = normalizeCwdForCompare(cwd);
      filtered = filtered.filter((s) => s.cwd && normalizeCwdForCompare(s.cwd) === targetCwd);
    }
    return filtered.slice(0, Math.max(1, Math.min(200, limit)));
  }

  upsertWorker(workerSnapshot) {
    if (this._closed) return;
    this._openWritable();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO workers (
          worker_id, instance_id, owner_pid, agent, mode, session_name, reused_session, label,
          status, pid, cwd, model, effort, sandbox, permission_mode, tools,
          session_id, elapsed_sec, idle_sec, turns, event_count,
          active_tools, recent_tools, recent_events, last_message_preview, usage, error,
          started_at, ended_at, logs, cli_commands, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?
        )
        ON CONFLICT(worker_id) DO UPDATE SET
          status = excluded.status,
          pid = excluded.pid,
          model = excluded.model,
          effort = excluded.effort,
          sandbox = excluded.sandbox,
          permission_mode = excluded.permission_mode,
          tools = excluded.tools,
          session_id = excluded.session_id,
          elapsed_sec = excluded.elapsed_sec,
          idle_sec = excluded.idle_sec,
          turns = excluded.turns,
          event_count = excluded.event_count,
          active_tools = excluded.active_tools,
          recent_tools = excluded.recent_tools,
          recent_events = excluded.recent_events,
          last_message_preview = excluded.last_message_preview,
          usage = excluded.usage,
          error = excluded.error,
          ended_at = excluded.ended_at,
          logs = excluded.logs,
          cli_commands = excluded.cli_commands,
          updated_at = excluded.updated_at`
      )
      .run(
        workerSnapshot.worker_id,
        this.instanceId,
        process.pid,
        workerSnapshot.agent,
        workerSnapshot.mode,
        workerSnapshot.session_name ?? null,
        workerSnapshot.reused_session ? 1 : 0,
        workerSnapshot.label ?? null,
        workerSnapshot.status,
        workerSnapshot.pid ?? null,
        workerSnapshot.cwd,
        workerSnapshot.model ?? null,
        workerSnapshot.effort ?? null,
        workerSnapshot.sandbox ?? null,
        workerSnapshot.permission_mode ?? null,
        workerSnapshot.tools ?? null,
        workerSnapshot.session_id ?? null,
        Number(workerSnapshot.elapsed_sec) || 0,
        Number(workerSnapshot.idle_sec) || 0,
        Number(workerSnapshot.turns) || 0,
        Number(workerSnapshot.event_count) || 0,
        JSON.stringify(workerSnapshot.active_tools || []),
        JSON.stringify(workerSnapshot.recent_tools || []),
        JSON.stringify(workerSnapshot.recent_events || []),
        workerSnapshot.last_message_preview || "",
        workerSnapshot.usage ? JSON.stringify(workerSnapshot.usage) : null,
        workerSnapshot.error ?? null,
        workerSnapshot.started_at,
        workerSnapshot.ended_at ?? null,
        JSON.stringify(workerSnapshot.logs || {}),
        JSON.stringify(workerSnapshot.cli_commands || {}),
        now
      );
  }

  getWorker(workerId) {
    if (!workerId || !this._ensureDb()) return null;
    const row = this.db.prepare("SELECT * FROM workers WHERE worker_id = ?").get(workerId);
    return rowToWorker(row);
  }

  listWorkers({ status, agent, session_name, limit = 40 } = {}) {
    if (!this._ensureDb()) return [];
    const clauses = [];
    const params = [];
    if (status) {
      clauses.push("status = ?");
      params.push(status);
    }
    if (agent) {
      clauses.push("agent = ?");
      params.push(agent);
    }
    if (session_name) {
      clauses.push("session_name = ?");
      params.push(session_name);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const maxItems = Math.max(1, Math.min(200, limit));
    return this.db
      .prepare(`SELECT * FROM workers ${where} ORDER BY started_at DESC LIMIT ?`)
      .all(...params, maxItems)
      .map(rowToWorker);
  }

  getActiveRunningWorkerIds(activeLocalWorkerIds = null) {
    this.reconcileStaleRunning(activeLocalWorkerIds);
    const ids = new Set();
    if (!this._ensureDb()) return ids;
    try {
      const rows = this.db.prepare("SELECT worker_id FROM workers WHERE status = 'running'").all();
      for (const r of rows) {
        if (r?.worker_id) ids.add(r.worker_id);
      }
    } catch {
      // non-fatal
    }
    return ids;
  }

  requestStopWorker(workerId) {
    if (!workerId || this._closed) return { requested: false, worker: null };
    return this._withImmediateTx(() => {
      const now = new Date().toISOString();
      const info = this.db
        .prepare("UPDATE workers SET stop_requested = 1, updated_at = ? WHERE worker_id = ? AND status = 'running'")
        .run(now, workerId);
      const row = this.db.prepare("SELECT * FROM workers WHERE worker_id = ?").get(workerId);
      return {
        requested: Number(info?.changes || 0) > 0,
        worker: rowToWorker(row),
      };
    });
  }

  getStopRequestedIds(workerIds) {
    if (!Array.isArray(workerIds) || workerIds.length === 0 || !this._ensureDb()) return [];
    const placeholders = workerIds.map(() => "?").join(",");
    try {
      const rows = this.db
        .prepare(
          `SELECT worker_id FROM workers WHERE status = 'running' AND stop_requested = 1 AND worker_id IN (${placeholders})`
        )
        .all(...workerIds);
      return rows.map((r) => r.worker_id);
    } catch {
      return [];
    }
  }

  getLastUpdatedAt() {
    if (!this._ensureDb()) return null;
    const w = this.db.prepare("SELECT MAX(updated_at) AS ts FROM workers").get()?.ts || null;
    const s = this.db.prepare("SELECT MAX(updated_at) AS ts FROM sessions").get()?.ts || null;
    if (!w) return s;
    if (!s) return w;
    return w > s ? w : s;
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    try {
      this.db?.close();
    } catch {
      // ignore
    }
    this.db = null;
  }
}
