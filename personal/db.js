// Local memory DB (T09): SQLite via sql.js (WASM), whole file encrypted at
// rest with AES-256-GCM. The 256-bit master key lives in the secret store
// (OS keychain, or the encrypted-file fallback). deleteAll() destroys the key
// and the file, so any copy left in a backup can no longer be read.
//
// Memory is rows, not conversation: dates, counts and carry-over are computed
// here in code; the model only words the result.
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, chmodSync, unlinkSync, statSync, openSync, closeSync, writeSync, readSync } from 'fs';
import { join } from 'path';
import { createRequire } from 'module';
import { encrypt, decrypt, deriveKey, randomKey, sha256Hex, canonicalJson } from '../lib/crypto.js';

const require = createRequire(import.meta.url);
const IS_WINDOWS = process.platform === 'win32';
const KEY_ACCOUNT = 'personal:db-master-key';
// Head of the action-log chain (row count + last hash), kept in the secret
// store, outside the DB file: a truncated tail or an older copy of the file
// put back is detected by verifyAudit().
const HEAD_ACCOUNT = 'personal:audit-head';
const LOCK_WAIT_MS = 5000;
const LOCK_STALE_MS = 15000;
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const AAD = 'goldnat-personal-db-v1';
export const GENESIS_HASH = '0'.repeat(64);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS facts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('person','preference','project','account','style','other')),
  subject TEXT NOT NULL, value TEXT NOT NULL, source_ref TEXT,
  confidence REAL NOT NULL DEFAULT 1, confirmed_by_user INTEGER NOT NULL DEFAULT 1,
  private INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL, project TEXT, due_date TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','dropped','blocked')),
  origin TEXT NOT NULL DEFAULT 'user', origin_ref TEXT,
  carried_count INTEGER NOT NULL DEFAULT 0, last_carried_on TEXT,
  escalate_after INTEGER NOT NULL DEFAULT 3, next_action TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL, ts TEXT NOT NULL,
  action TEXT NOT NULL, before TEXT, after TEXT);
CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global','source','tool','project')),
  when_text TEXT, rule_text TEXT NOT NULL, from_correction_ref TEXT,
  active INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 1, supersedes INTEGER,
  created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS consents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('folder','output_folder','mailbox','calendar','cloud_copy','standing_permit')),
  target TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'cloud' CHECK (mode IN ('cloud','private')),
  granted_at TEXT NOT NULL, revoked_at TEXT, evidence TEXT, expires_at TEXT);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, tool TEXT NOT NULL, source TEXT,
  arg_fields TEXT, result_count INTEGER, decision TEXT NOT NULL,
  prev_hash TEXT NOT NULL, hash TEXT NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts4(kind, ref, body);
CREATE TRIGGER IF NOT EXISTS task_events_no_update BEFORE UPDATE ON task_events BEGIN SELECT RAISE(ABORT, 'task_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS task_events_no_delete BEFORE DELETE ON task_events BEGIN SELECT RAISE(ABORT, 'task_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
`;

const FACT_KINDS = ['person', 'preference', 'project', 'account', 'style', 'other'];
const TASK_STATUSES = ['open', 'done', 'dropped', 'blocked'];

let sqlPromise = null;
function loadSql() {
  if (!sqlPromise) {
    const initSqlJs = require('sql.js');
    const wasmDir = join(require.resolve('sql.js'), '..');
    sqlPromise = initSqlJs({ locateFile: (f) => join(wasmDir, f) });
  }
  return sqlPromise;
}

// The user's calendar date (YYYY-MM-DD) in their own time zone.
export function localDate(when = new Date(), timeZone = process.env.GOLDNAT_TZ || undefined) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(when);
}

// User words -> a safe FTS4 query: every token quoted, so FTS operators and
// quotes in the input cannot cause syntax errors.
export function ftsQuery(text) {
  const tokens = String(text).split(/[^\p{L}\p{N}_]+/u).filter(Boolean).slice(0, 12);
  return tokens.length ? tokens.map((t) => `"${t}"`).join(' ') : '""';
}

function nowIso() {
  return new Date().toISOString();
}

function auditRowHash(prevHash, row) {
  return sha256Hex(prevHash + canonicalJson({
    ts: row.ts, tool: row.tool, source: row.source ?? null, arg_fields: row.arg_fields ?? null,
    result_count: row.result_count ?? null, decision: row.decision,
  }));
}

export class PersonalDb {
  static async open({ dir, secrets }) {
    if (!secrets) throw new Error('a secret store is required for the personal DB key');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!IS_WINDOWS) chmodSync(dir, 0o700);
    const SQL = await loadSql();
    const path = join(dir, 'personal.db.enc');
    let master = secrets.get(KEY_ACCOUNT);
    if (!existsSync(path) && !master) {
      master = randomKey().toString('base64');
      secrets.set(KEY_ACCOUNT, master);
    }
    if (!master) throw new Error('the personal DB exists but its key is missing from the secret store; it cannot be read');
    const self = new PersonalDb(SQL, path, Buffer.from(master, 'base64'), secrets);
    self.withLock(() => self.db.exec(SCHEMA));
    return self;
  }

  constructor(SQL, path, master, secrets) {
    this.SQL = SQL;
    this.db = null;
    this.stamp = null;
    this.path = path;
    this.lockPath = `${path}.lock`;
    this.key = deriveKey(master, 'db');
    this.secrets = secrets;
    this.lockDepth = 0;
  }

  // Identifies one saved version of the file. File times tick coarsely (a few
  // ms), so the random IV + tag at the start of every saved blob is part of
  // it: a different copy put back in the same tick is still noticed.
  fileStamp() {
    try {
      const st = statSync(this.path);
      const head = Buffer.alloc(28);
      const fd = openSync(this.path, 'r');
      try {
        readSync(fd, head, 0, 28, 0);
      } finally {
        closeSync(fd);
      }
      return `${st.ino}:${st.size}:${st.mtimeMs}:${head.toString('hex')}`;
    } catch {
      return null;
    }
  }

  // Several processes (two MCP clients, the CLI) may use the same DB file.
  // Every write runs under an exclusive lock file and starts from the copy on
  // disk, so one process never overwrites what another wrote.
  refresh() {
    if (this.closed) return;
    const stamp = this.fileStamp();
    if (this.db && stamp === this.stamp) return;
    if (stamp === null) {
      if (this.db && this.stamp !== null) throw new Error('the personal data was deleted (by another window or the CLI); restart the personal module');
      this.db ||= new this.SQL.Database();
      return;
    }
    const next = new this.SQL.Database(decrypt(this.key, readFileSync(this.path), AAD));
    this.db?.close();
    this.db = next;
    this.stamp = stamp;
  }

  acquireLock() {
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        const fd = openSync(this.lockPath, 'wx', 0o600);
        writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
        closeSync(fd);
        return;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
      let stale = false;
      try {
        const info = JSON.parse(readFileSync(this.lockPath, 'utf-8') || '{}');
        const age = Date.now() - statSync(this.lockPath).mtimeMs;
        let alive = true;
        try {
          process.kill(info.pid, 0);
        } catch (err) {
          alive = err.code === 'EPERM';
        }
        stale = !alive || age > LOCK_STALE_MS;
      } catch {
        stale = false;
      }
      if (stale) {
        try {
          unlinkSync(this.lockPath);
        } catch {
          // another process took it first
        }
        continue;
      }
      if (Date.now() > deadline) throw Object.assign(new Error('the personal DB is busy (another Goldnat Personal is writing); try again'), { code: 'db_busy' });
      sleepMs(20);
    }
  }

  withLock(fn) {
    if (this.lockDepth > 0) return fn();
    this.acquireLock();
    this.lockDepth++;
    try {
      this.refresh();
      const out = fn();
      this.save();
      return out;
    } finally {
      this.lockDepth--;
      try {
        unlinkSync(this.lockPath);
      } catch {
        // already gone
      }
    }
  }

  save() {
    const blob = encrypt(this.key, Buffer.from(this.db.export()), AAD);
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, blob, { mode: 0o600 });
    renameSync(tmp, this.path);
    this.stamp = this.fileStamp();
  }

  all(sql, params = []) {
    const stmt = this.db.prepare(sql);
    try {
      stmt.bind(params);
      const rows = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      return rows;
    } finally {
      stmt.free();
    }
  }

  one(sql, params = []) {
    return this.all(sql, params)[0] || null;
  }

  run(sql, params = []) {
    this.db.run(sql, params);
    return this.one('SELECT last_insert_rowid() AS id, changes() AS n');
  }

  // Several statements as one unit, saved once at the end.
  tx(fn) {
    return this.withLock(() => {
      this.db.exec('BEGIN');
      try {
        const out = fn();
        this.db.exec('COMMIT');
        return out;
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    });
  }

  index(kind, ref, body) {
    this.run('DELETE FROM search_index WHERE kind = ? AND ref = ?', [kind, String(ref)]);
    if (body) this.run('INSERT INTO search_index (kind, ref, body) VALUES (?, ?, ?)', [kind, String(ref), body]);
  }

  // ---- facts ----
  addFact({ kind = 'other', subject, value, source_ref = null, confidence = 1, confirmed_by_user = true, private: isPrivate = false, expires_at = null }) {
    if (!FACT_KINDS.includes(kind)) throw new Error(`kind must be one of ${FACT_KINDS.join(', ')}`);
    if (!subject || !value) throw new Error('subject and value are required');
    const ts = nowIso();
    return this.tx(() => {
      const { id } = this.run(
        'INSERT INTO facts (kind, subject, value, source_ref, confidence, confirmed_by_user, private, created_at, updated_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [kind, String(subject), String(value), source_ref, Number(confidence), confirmed_by_user ? 1 : 0, isPrivate ? 1 : 0, ts, ts, expires_at]
      );
      if (!isPrivate) this.index('fact', id, `${subject} ${value}`);
      return this.getFact(id);
    });
  }

  getFact(id) {
    return this.one('SELECT * FROM facts WHERE id = ?', [Number(id)]);
  }

  listFacts({ kind = null, query = null, includeExpired = false } = {}) {
    const where = [];
    const params = [];
    if (kind) { where.push('kind = ?'); params.push(kind); }
    if (!includeExpired) { where.push('(expires_at IS NULL OR expires_at > ?)'); params.push(nowIso()); }
    if (query) {
      where.push("id IN (SELECT CAST(ref AS INTEGER) FROM search_index WHERE kind = 'fact' AND search_index MATCH ?)");
      params.push(ftsQuery(query));
    }
    return this.all(`SELECT * FROM facts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id`, params);
  }

  updateFact(id, changes) {
    const fact = this.getFact(id);
    if (!fact) throw new Error(`fact ${id} not found`);
    const next = { ...fact };
    for (const f of ['subject', 'value', 'kind', 'source_ref', 'expires_at']) if (changes[f] !== undefined) next[f] = changes[f];
    if (changes.private !== undefined) next.private = changes.private ? 1 : 0;
    if (changes.confirmed_by_user !== undefined) next.confirmed_by_user = changes.confirmed_by_user ? 1 : 0;
    if (!FACT_KINDS.includes(next.kind)) throw new Error(`kind must be one of ${FACT_KINDS.join(', ')}`);
    return this.tx(() => {
      this.run('UPDATE facts SET subject=?, value=?, kind=?, source_ref=?, expires_at=?, private=?, confirmed_by_user=?, updated_at=? WHERE id=?',
        [next.subject, next.value, next.kind, next.source_ref, next.expires_at, next.private, next.confirmed_by_user, nowIso(), fact.id]);
      this.index('fact', fact.id, next.private ? null : `${next.subject} ${next.value}`);
      return this.getFact(fact.id);
    });
  }

  deleteFact(id) {
    return this.tx(() => {
      const { n } = this.run('DELETE FROM facts WHERE id = ?', [Number(id)]);
      this.index('fact', Number(id), null);
      return n > 0;
    });
  }

  // ---- tasks ----
  taskEvent(taskId, action, before, after) {
    this.run('INSERT INTO task_events (task_id, ts, action, before, after) VALUES (?,?,?,?,?)',
      [taskId, nowIso(), action, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null]);
  }

  addTask({ title, project = null, due_date = null, origin = 'user', origin_ref = null, escalate_after = 3, next_action = null }) {
    if (!title) throw new Error('title is required');
    if (due_date && !/^\d{4}-\d{2}-\d{2}$/.test(due_date)) throw new Error('due_date must be YYYY-MM-DD');
    const ts = nowIso();
    return this.tx(() => {
      const { id } = this.run(
        'INSERT INTO tasks (title, project, due_date, origin, origin_ref, escalate_after, next_action, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
        [String(title), project, due_date || localDate(), origin, origin_ref, Number(escalate_after), next_action, ts, ts]
      );
      const task = this.getTask(id);
      this.taskEvent(id, 'create', null, task);
      this.index('task', id, `${title} ${project || ''}`);
      return task;
    });
  }

  getTask(id) {
    return this.one('SELECT * FROM tasks WHERE id = ?', [Number(id)]);
  }

  updateTask(id, changes) {
    const task = this.getTask(id);
    if (!task) throw new Error(`task ${id} not found`);
    const next = { ...task };
    for (const f of ['title', 'project', 'due_date', 'status', 'next_action', 'escalate_after']) if (changes[f] !== undefined) next[f] = changes[f];
    if (!TASK_STATUSES.includes(next.status)) throw new Error(`status must be one of ${TASK_STATUSES.join(', ')}`);
    if (next.due_date && !/^\d{4}-\d{2}-\d{2}$/.test(next.due_date)) throw new Error('due_date must be YYYY-MM-DD');
    return this.tx(() => {
      this.run('UPDATE tasks SET title=?, project=?, due_date=?, status=?, next_action=?, escalate_after=?, updated_at=? WHERE id=?',
        [next.title, next.project, next.due_date, next.status, next.next_action, Number(next.escalate_after), nowIso(), task.id]);
      const after = this.getTask(task.id);
      this.taskEvent(task.id, 'update', task, after);
      this.index('task', task.id, `${after.title} ${after.project || ''}`);
      return after;
    });
  }

  deleteTask(id) {
    const task = this.getTask(id);
    if (!task) return false;
    return this.tx(() => {
      this.run('DELETE FROM tasks WHERE id = ?', [task.id]);
      this.taskEvent(task.id, 'delete', task, null);
      this.index('task', task.id, null);
      return true;
    });
  }

  // Morning carry-over, in code: every open task due before `today` moves to
  // today and its counter goes up by one. Idempotent per day.
  rollover(today = localDate()) {
    return this.tx(() => {
      const due = this.all("SELECT * FROM tasks WHERE status = 'open' AND due_date < ? AND (last_carried_on IS NULL OR last_carried_on < ?)", [today, today]);
      for (const t of due) {
        this.run('UPDATE tasks SET due_date = ?, carried_count = carried_count + 1, last_carried_on = ?, updated_at = ? WHERE id = ?', [today, today, nowIso(), t.id]);
        this.taskEvent(t.id, 'rollover', { due_date: t.due_date, carried_count: t.carried_count }, { due_date: today, carried_count: t.carried_count + 1 });
      }
      return { date: today, carried: due.length, ids: due.map((t) => t.id) };
    });
  }

  listTasks({ status = null, date = null } = {}) {
    const where = [];
    const params = [];
    if (status) { where.push('status = ?'); params.push(status); }
    if (date) { where.push('due_date <= ?'); params.push(date); }
    return this.all(`SELECT * FROM tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY due_date, id`, params);
  }

  needsDecision() {
    return this.all("SELECT * FROM tasks WHERE status = 'open' AND carried_count >= escalate_after ORDER BY carried_count DESC, id");
  }

  taskEvents(taskId) {
    return this.all('SELECT * FROM task_events WHERE task_id = ? ORDER BY id', [Number(taskId)]);
  }

  // ---- rules (corrections become rules only after approval) ----
  addRule({ scope = 'global', when_text = null, rule_text, from_correction_ref = null }) {
    if (!rule_text) throw new Error('rule_text is required');
    return this.tx(() => {
      const { id } = this.run('INSERT INTO rules (scope, when_text, rule_text, from_correction_ref, created_at) VALUES (?,?,?,?,?)',
        [scope, when_text, String(rule_text), from_correction_ref, nowIso()]);
      return this.one('SELECT * FROM rules WHERE id = ?', [id]);
    });
  }

  // Deactivating writes a new version (active = 0); the old row stays.
  deactivateRule(id) {
    const rule = this.one('SELECT * FROM rules WHERE id = ?', [Number(id)]);
    if (!rule) throw new Error(`rule ${id} not found`);
    return this.tx(() => {
      this.run('UPDATE rules SET active = 0 WHERE id = ?', [rule.id]);
      const { id: nid } = this.run('INSERT INTO rules (scope, when_text, rule_text, from_correction_ref, active, version, supersedes, created_at) VALUES (?,?,?,?,0,?,?,?)',
        [rule.scope, rule.when_text, rule.rule_text, rule.from_correction_ref, rule.version + 1, rule.id, nowIso()]);
      return this.one('SELECT * FROM rules WHERE id = ?', [nid]);
    });
  }

  listRules({ activeOnly = true } = {}) {
    return this.all(`SELECT * FROM rules ${activeOnly ? 'WHERE active = 1' : ''} ORDER BY id`);
  }

  // ---- consents ----
  addConsent({ kind, target, mode = 'cloud', evidence = null, expires_at = null }) {
    return this.tx(() => {
      const { id } = this.run('INSERT INTO consents (kind, target, mode, granted_at, evidence, expires_at) VALUES (?,?,?,?,?,?)',
        [kind, target, mode, nowIso(), evidence, expires_at]);
      return this.one('SELECT * FROM consents WHERE id = ?', [id]);
    });
  }

  revokeConsent(id) {
    return this.tx(() => this.run('UPDATE consents SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', [nowIso(), Number(id)]).n > 0);
  }

  activeConsents(kind = null) {
    const params = [nowIso()];
    let sql = 'SELECT * FROM consents WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)';
    if (kind) { sql += ' AND kind = ?'; params.push(kind); }
    return this.all(`${sql} ORDER BY id`, params);
  }

  allConsents() {
    return this.all('SELECT * FROM consents ORDER BY id');
  }

  // ---- hash-chained action log (metadata only, never content) ----

  // Does the end of the log on disk equal the head kept in the keychain?
  // A mismatch means an older copy of the DB was put back (which would also
  // bring back revoked consents), the tail was cut, or the keychain head was
  // deleted. It is NOT healed silently: every append (and so every tool call)
  // is refused until the user checks it and runs `goldnat-personal audit-ack`.
  auditHeadState() {
    const { n } = this.one('SELECT COUNT(*) AS n FROM audit');
    const last = this.one('SELECT hash FROM audit ORDER BY id DESC LIMIT 1');
    let stored = null;
    try {
      stored = JSON.parse(this.secrets.get(HEAD_ACCOUNT) || 'null');
    } catch {
      return { ok: false, rows: n, reason: 'the log head in the keychain cannot be read' };
    }
    if (!stored) return n === 0 ? { ok: true, rows: 0 } : { ok: false, rows: n, reason: 'the log head is missing from the keychain' };
    if (n < stored.count) return { ok: false, rows: n, expected_rows: stored.count, reason: 'rows are missing at the end of the log (tail cut, or an older copy of the DB was put back)' };
    if (n > stored.count) return { ok: false, rows: n, expected_rows: stored.count, reason: 'the log has rows the keychain head does not know' };
    if ((last?.hash || GENESIS_HASH) !== stored.head) return { ok: false, rows: n, reason: 'the log does not match the head kept in the keychain' };
    return { ok: true, rows: n };
  }

  assertAuditHead() {
    const state = this.auditHeadState();
    if (!state.ok) {
      throw Object.assign(new Error(`the local action log does not match the copy kept in the keychain (${state.reason}). Nothing more is done until the user checks it on this computer and runs: goldnat-personal audit-ack`), { code: 'audit_chain_broken', state });
    }
  }

  // The user's explicit acknowledgement (CLI only, never a tool): writes a
  // visible "chain_break_acknowledged" row and re-anchors the head to it.
  acknowledgeAuditBreak() {
    return this.withLock(() => {
      const state = this.auditHeadState();
      if (state.ok) return { acknowledged: false, reason: 'the log matches the keychain head; nothing to acknowledge' };
      const hash = this.insertAudit({ tool: 'cli_audit_ack', source: 'audit', argFields: [`reason:${state.reason.split(' ').slice(0, 6).join('_')}`, `rows:${state.rows}`, `expected:${state.expected_rows ?? '-'}`], resultCount: state.rows, decision: 'chain_break_acknowledged' });
      return { acknowledged: true, was: state, head: hash };
    });
  }

  insertAudit({ tool, source = null, argFields = [], resultCount = null, decision }) {
    const last = this.one('SELECT hash FROM audit ORDER BY id DESC LIMIT 1');
    const row = { ts: nowIso(), tool, source, arg_fields: argFields.slice().sort().join(','), result_count: resultCount, decision };
    const prev = last?.hash || GENESIS_HASH;
    const hash = auditRowHash(prev, row);
    this.run('INSERT INTO audit (ts, tool, source, arg_fields, result_count, decision, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?)',
      [row.ts, row.tool, row.source, row.arg_fields, row.result_count, row.decision, prev, hash]);
    const { n } = this.one('SELECT COUNT(*) AS n FROM audit');
    this.secrets.set(HEAD_ACCOUNT, JSON.stringify({ count: n, head: hash }));
    return hash;
  }

  appendAudit({ tool, source = null, argFields = [], resultCount = null, decision }) {
    return this.withLock(() => {
      this.assertAuditHead();
      return this.insertAudit({ tool, source, argFields, resultCount, decision });
    });
  }

  listAudit(limit = 50) {
    return this.all('SELECT * FROM audit ORDER BY id DESC LIMIT ?', [Math.min(Math.max(Number(limit) || 50, 1), 1000)]);
  }

  verifyAudit() {
    const rows = this.all('SELECT * FROM audit ORDER BY id');
    let prev = GENESIS_HASH;
    for (const row of rows) {
      if (row.prev_hash !== prev) return { ok: false, rows: rows.length, broken_at: row.id, reason: 'prev_hash does not match the previous row (row removed or reordered)' };
      if (auditRowHash(prev, row) !== row.hash) return { ok: false, rows: rows.length, broken_at: row.id, reason: 'row content changed after it was written' };
      prev = row.hash;
    }
    let stored = null;
    try {
      stored = JSON.parse(this.secrets.get(HEAD_ACCOUNT) || 'null');
    } catch {
      stored = null;
    }
    if (stored) {
      if (rows.length < stored.count) return { ok: false, rows: rows.length, expected_rows: stored.count, reason: 'rows are missing at the end of the log (tail cut, or an older copy of the DB was put back)' };
      if (rows[stored.count - 1]?.hash !== stored.head) return { ok: false, rows: rows.length, broken_at: rows[stored.count - 1]?.id ?? null, reason: 'the log does not match the head kept in the keychain' };
      if (rows.length > stored.count) return { ok: false, rows: rows.length, expected_rows: stored.count, reason: 'rows were added that the keychain head does not know' };
    } else if (rows.length) return { ok: false, rows: rows.length, reason: 'the log head is missing from the keychain' };
    return { ok: true, rows: rows.length, head: prev };
  }

  exportAll() {
    return {
      exported_at: nowIso(),
      facts: this.all('SELECT * FROM facts ORDER BY id'),
      tasks: this.all('SELECT * FROM tasks ORDER BY id'),
      task_events: this.all('SELECT * FROM task_events ORDER BY id'),
      rules: this.all('SELECT * FROM rules ORDER BY id'),
      consents: this.allConsents(),
      audit: this.all('SELECT * FROM audit ORDER BY id'),
    };
  }

  // Destroys the key, then the file. A copy of the file made earlier can no
  // longer be decrypted.
  deleteAll() {
    this.acquireLock();
    try {
      this.secrets.delete(KEY_ACCOUNT);
      this.secrets.delete(HEAD_ACCOUNT);
      this.key.fill(0);
      this.db?.close();
      if (existsSync(this.path)) unlinkSync(this.path);
      this.closed = true;
    } finally {
      try {
        unlinkSync(this.lockPath);
      } catch {
        // gone
      }
    }
  }

  // Nothing to flush: every change was saved under the lock when it was made.
  close() {
    if (!this.closed) {
      this.db?.close();
      this.closed = true;
    }
  }
}
