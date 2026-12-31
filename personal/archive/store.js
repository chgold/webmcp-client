// The personal archive: one SQLite database (sql.js / WASM, no native code, so
// it runs on whatever Node the desktop client ships) holding every imported
// item - mails, bank / card lines, calendar events, reminders, contacts,
// files - cross-indexed by time (occurred_at), by words (FTS4 over normalised
// Hebrew/English text), by meaning (local embedding vectors), by entity
// (people, organisations, accounts, amounts) and by commitment.
//
// At rest the WHOLE database file is encrypted with AES-256-GCM (key from the
// OS keychain via the secret store, sub-key "archive"). This covers the word
// index and the vectors too, which per-field encryption would leave readable.
// SQLCipher would allow encryption without loading the file into memory, but
// it needs a native module per OS; see the design note in the report.
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, statSync, unlinkSync, chmodSync } from 'fs';
import { join } from 'path';
import { createRequire } from 'module';
import { encrypt, decrypt, deriveKey, randomKey, sha256Hex } from '../../lib/crypto.js';
import { indexText, queryTerms, ftsMatch, nameKey, foldHebrew, rawTokens } from './normalize.js';
import { quantise, dequantInto } from './embed.js';

const require = createRequire(import.meta.url);
const KEY_ACCOUNT = 'personal:archive-key';
const AAD = 'goldnat-personal-archive-v1';
// Reciprocal-rank fusion of the word ranking and the meaning ranking.
export const FUSION = { k: 10, wWords: 1, wVec: 2, vecOnlyDepth: 1000, center: true, coord: 2 };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS threads (
  id INTEGER PRIMARY KEY, source TEXT NOT NULL, key TEXT NOT NULL, subject TEXT,
  first_at TEXT, last_at TEXT, UNIQUE (source, key));
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY, source TEXT NOT NULL, source_ref TEXT, kind TEXT NOT NULL,
  occurred_at TEXT NOT NULL, ingested_at TEXT NOT NULL, title TEXT, body_text TEXT,
  hash TEXT NOT NULL UNIQUE, body_hash TEXT, thread_id INTEGER, direction TEXT,
  amount REAL, currency TEXT, confidence REAL NOT NULL DEFAULT 1, meta TEXT, context TEXT,
  UNIQUE (source, source_ref));
CREATE INDEX IF NOT EXISTS items_time ON items (occurred_at);
CREATE INDEX IF NOT EXISTS items_thread ON items (thread_id, occurred_at);
CREATE INDEX IF NOT EXISTS items_body ON items (body_hash);
CREATE TABLE IF NOT EXISTS entities (
  id INTEGER PRIMARY KEY, type TEXT NOT NULL CHECK (type IN ('person','org','account','amount')),
  name TEXT, email TEXT, value REAL, currency TEXT, is_me INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS entity_aliases (
  type TEXT NOT NULL, alias_key TEXT NOT NULL, entity_id INTEGER NOT NULL, PRIMARY KEY (type, alias_key));
CREATE TABLE IF NOT EXISTS item_entities (
  item_id INTEGER NOT NULL, entity_id INTEGER NOT NULL, role TEXT NOT NULL,
  PRIMARY KEY (item_id, entity_id, role));
CREATE INDEX IF NOT EXISTS ie_entity ON item_entities (entity_id);
CREATE TABLE IF NOT EXISTS links (
  id INTEGER PRIMARY KEY, a_item INTEGER NOT NULL, b_item INTEGER NOT NULL, kind TEXT NOT NULL,
  score REAL, reason TEXT, UNIQUE (a_item, b_item, kind));
CREATE TABLE IF NOT EXISTS commitments (
  id INTEGER PRIMARY KEY, who TEXT NOT NULL, to_whom TEXT, what TEXT NOT NULL, due_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('open','done','cancelled')),
  evidence TEXT NOT NULL, detected_by TEXT NOT NULL CHECK (detected_by IN ('code','model')),
  rule TEXT, confidence REAL NOT NULL, item_id INTEGER NOT NULL, closed_by INTEGER,
  created_at TEXT NOT NULL, UNIQUE (rule, item_id));
CREATE TABLE IF NOT EXISTS vectors (item_id INTEGER PRIMARY KEY, model TEXT NOT NULL, vec BLOB NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts4(tokens, tokenize=simple);
CREATE VIEW IF NOT EXISTS timeline AS
  SELECT i.id, i.occurred_at, i.source, i.kind, i.title, i.thread_id FROM items i ORDER BY i.occurred_at;
`;

let sqlPromise = null;
function loadSql() {
  if (!sqlPromise) {
    const initSqlJs = require('sql.js');
    const wasmDir = join(require.resolve('sql.js'), '..');
    sqlPromise = initSqlJs({ locateFile: (f) => join(wasmDir, f) });
  }
  return sqlPromise;
}

// BM25 over FTS4 matchinfo('pcnalx'). Query words are groups of alternative
// forms; a word scores the best of its forms, so a prefixed form and its stem
// in one document are not counted twice.
let currentGroups = null;
function bm25(blob) {
  const m = new Uint32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4);
  const p = m[0];
  const N = m[2];
  const avg = m[3] || 1;
  const len = m[4];
  const k1 = 1.2;
  const b = 0.75;
  const per = [];
  for (let i = 0; i < p; i++) {
    const tf = m[5 + i * 3];
    const df = m[5 + i * 3 + 2];
    if (!tf) { per.push(0); continue; }
    const idf = Math.log((N - df + 0.5) / (df + 0.5) + 1);
    per.push(idf * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * len / avg)));
  }
  if (!currentGroups) return per.reduce((a, x) => a + x, 0);
  let s = 0;
  let at = 0;
  let matched = 0;
  for (const n of currentGroups) {
    const best = Math.max(0, ...per.slice(at, at + n));
    if (best > 0) matched++;
    s += best;
    at += n;
  }
  // coordination: a text that has more of the question's words ranks higher
  return s * (matched / currentGroups.length) ** FUSION.coord;
}

const nowIso = () => new Date().toISOString();

export class ArchiveStore {
  static async open({ dir, secrets, file = 'archive.db.enc' }) {
    if (!secrets) throw new Error('a secret store is required for the archive key');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const SQL = await loadSql();
    const path = join(dir, file);
    let master = secrets.get(KEY_ACCOUNT);
    if (!existsSync(path) && !master) {
      master = randomKey().toString('base64');
      secrets.set(KEY_ACCOUNT, master);
    }
    if (!master) throw new Error('the archive exists but its key is missing from the secret store; it cannot be read');
    const key = deriveKey(Buffer.from(master, 'base64'), 'archive');
    const db = existsSync(path) ? new SQL.Database(decrypt(key, readFileSync(path), AAD)) : new SQL.Database();
    const store = new ArchiveStore(db, path, key);
    db.exec(SCHEMA);
    db.create_function('bm25', bm25);
    return store;
  }

  constructor(db, path, key) {
    this.db = db;
    this.path = path;
    this.key = key;
    this.vecCache = null;
    this.entityCache = new Map();
  }

  // ---------- low level ----------
  all(sql, params = []) {
    const st = this.db.prepare(sql);
    try {
      st.bind(params);
      const out = [];
      while (st.step()) out.push(st.getAsObject());
      return out;
    } finally {
      st.free();
    }
  }
  one(sql, params = []) { return this.all(sql, params)[0] || null; }
  run(sql, params = []) { this.db.run(sql, params); }
  lastId() { return this.one('SELECT last_insert_rowid() AS id').id; }
  tx(fn) {
    this.db.exec('BEGIN');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  save() {
    const blob = encrypt(this.key, Buffer.from(this.db.export()), AAD);
    // export() resets custom functions in sql.js: register again
    this.db.create_function('bm25', bm25);
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, blob, { mode: 0o600 });
    renameSync(tmp, this.path);
    if (process.platform !== 'win32') chmodSync(this.path, 0o600);
    return blob.length;
  }
  fileSize() { return existsSync(this.path) ? statSync(this.path).size : 0; }
  close() { this.db.close(); }
  destroy() {
    this.db.close();
    if (existsSync(this.path)) unlinkSync(this.path);
  }
  getMeta(k) { return this.one('SELECT v FROM meta WHERE k=?', [k])?.v ?? null; }
  setMeta(k, v) { this.run('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', [k, String(v)]); }

  // ---------- entities ----------
  entity({ type, name = null, email = null, value = null, currency = null, is_me = false }) {
    const keys = [];
    if (type === 'amount') keys.push(`${currency || '?'}:${Number(value).toFixed(2)}`);
    else {
      if (email) keys.push(`@${String(email).toLowerCase().trim()}`);
      const nk = nameKey(name);
      if (nk) keys.push(nk);
    }
    if (!keys.length) return null;
    let id = null;
    for (const k of keys) {
      const c = this.entityCache.get(`${type}|${k}`);
      if (c) { id = c; break; }
      const row = this.one('SELECT entity_id FROM entity_aliases WHERE type=? AND alias_key=?', [type, k]);
      if (row) { id = row.entity_id; break; }
    }
    if (!id) {
      this.run('INSERT INTO entities (type, name, email, value, currency, is_me) VALUES (?, ?, ?, ?, ?, ?)', [type, name, email ? String(email).toLowerCase() : null, value, currency, is_me ? 1 : 0]);
      id = this.lastId();
    } else {
      if (name || email) this.run('UPDATE entities SET name=COALESCE(name, ?), email=COALESCE(email, ?), is_me=MAX(is_me, ?) WHERE id=?', [name, email ? String(email).toLowerCase() : null, is_me ? 1 : 0, id]);
    }
    for (const k of keys) {
      this.run('INSERT OR IGNORE INTO entity_aliases (type, alias_key, entity_id) VALUES (?, ?, ?)', [type, k, id]);
      this.entityCache.set(`${type}|${k}`, id);
    }
    return id;
  }

  addAlias(type, alias, entityId) {
    const k = nameKey(alias);
    if (k) this.run('INSERT OR IGNORE INTO entity_aliases (type, alias_key, entity_id) VALUES (?, ?, ?)', [type, k, entityId]);
  }

  // People / orgs whose name, email or alias contains the words given.
  findEntities(text, types = ['person', 'org']) {
    const k = nameKey(text);
    if (!k) return [];
    const words = k.split(' ');
    const rows = this.all(`SELECT DISTINCT entity_id FROM entity_aliases WHERE type IN (${types.map(() => '?').join(',')}) AND ${words.map(() => 'alias_key LIKE ?').join(' AND ')}`,
      [...types, ...words.map((w) => `%${w}%`)]);
    if (rows.length) return rows.map((r) => r.entity_id);
    const email = String(text).toLowerCase().trim();
    return this.all("SELECT entity_id FROM entity_aliases WHERE alias_key = ?", [`@${email}`]).map((r) => r.entity_id);
  }

  me() { return this.one('SELECT * FROM entities WHERE is_me=1 ORDER BY id LIMIT 1'); }

  // ---------- items ----------
  thread(source, key, subject, at) {
    if (!key) return null;
    let row = this.one('SELECT id, first_at, last_at FROM threads WHERE source=? AND key=?', [source, key]);
    if (!row) {
      this.run('INSERT INTO threads (source, key, subject, first_at, last_at) VALUES (?, ?, ?, ?, ?)', [source, key, subject, at, at]);
      return this.lastId();
    }
    if (at < row.first_at) this.run('UPDATE threads SET first_at=? WHERE id=?', [at, row.id]);
    if (at > row.last_at) this.run('UPDATE threads SET last_at=? WHERE id=?', [at, row.id]);
    return row.id;
  }

  // Idempotent: the same source_ref (Message-ID, UID, statement line id) or
  // the same content is stored once. Returns { id, inserted }.
  addItem(it) {
    const occurred = new Date(it.occurred_at).toISOString();
    const body = String(it.body_text ?? '');
    const title = String(it.title ?? '');
    const hash = sha256Hex(`${it.source}|${it.kind}|${occurred}|${title}|${body}`);
    const existing = this.one('SELECT id FROM items WHERE hash=? OR (source=? AND source_ref=?)', [hash, it.source, it.source_ref ?? '\u0000none']);
    if (existing) return { id: existing.id, inserted: false };
    const bodyHash = body.length > 120 ? sha256Hex(foldHebrew(`${title.replace(/^\s*((re|fw|fwd)\s*:\s*)+/i, '')}\n${body}`).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()) : null;
    const threadId = it.thread_key ? this.thread(it.source, it.thread_key, it.thread_subject || title, occurred) : null;
    this.run(`INSERT INTO items (source, source_ref, kind, occurred_at, ingested_at, title, body_text, hash, body_hash, thread_id, direction, amount, currency, confidence, meta)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [it.source, it.source_ref ?? null, it.kind, occurred, nowIso(), title, body, hash, bodyHash, threadId, it.direction ?? null,
      it.amount ?? null, it.currency ?? null, it.confidence ?? 1, it.meta ? JSON.stringify(it.meta) : null]);
    const id = this.lastId();
    this.run('INSERT INTO items_fts (docid, tokens) VALUES (?, ?)', [id, `${indexText(title)} ${indexText(title)} ${indexText(body.slice(0, 20000))}`]);
    for (const e of it.entities || []) {
      const eid = this.entity(e);
      if (eid) this.run('INSERT OR IGNORE INTO item_entities (item_id, entity_id, role) VALUES (?, ?, ?)', [id, eid, e.role || 'mentioned']);
    }
    this.vecCache = null;
    return { id, inserted: true };
  }

  item(id) {
    const it = this.one('SELECT * FROM items WHERE id=?', [id]);
    if (!it) return null;
    it.meta = it.meta ? JSON.parse(it.meta) : null;
    it.entities = this.all('SELECT e.id, e.type, e.name, e.email, e.value, e.currency, ie.role FROM item_entities ie JOIN entities e ON e.id=ie.entity_id WHERE ie.item_id=?', [id]);
    it.links = this.all('SELECT kind, a_item, b_item, score, reason FROM links WHERE a_item=? OR b_item=?', [id, id]);
    it.thread_items = it.thread_id ? this.all('SELECT id, occurred_at, title, direction FROM items WHERE thread_id=? ORDER BY occurred_at', [it.thread_id]) : [];
    it.commitments = this.all('SELECT * FROM commitments WHERE item_id=? OR closed_by=?', [id, id]);
    return it;
  }

  // Words learned from links (the organisation behind a card line, the
  // invoice it paid) are added to the item's word index; its vector is
  // dropped so the next meaning pass embeds the new context too.
  addContext(id, text) {
    const cur = this.one('SELECT context FROM items WHERE id=?', [id]);
    if (!cur || (cur.context || '').includes(text)) return;
    this.run('UPDATE items SET context=? WHERE id=?', [`${cur.context ? `${cur.context} · ` : ''}${text}`, id]);
    this.run("UPDATE items_fts SET tokens = tokens || ' ' || ? WHERE docid=?", [indexText(text), id]);
    this.run('DELETE FROM vectors WHERE item_id=?', [id]);
    this.vecCache = null;
  }

  link(a, b, kind, score, reason) {
    this.run('INSERT OR IGNORE INTO links (a_item, b_item, kind, score, reason) VALUES (?, ?, ?, ?, ?)', [a, b, kind, score, reason]);
  }

  // ---------- vectors ----------
  itemsWithoutVectors(model, limit = 100000) {
    return this.all('SELECT i.id, i.title, i.body_text, i.context FROM items i LEFT JOIN vectors v ON v.item_id=i.id AND v.model=? WHERE v.item_id IS NULL ORDER BY i.id LIMIT ?', [model, limit]);
  }
  putVector(id, model, vec) {
    this.run('INSERT OR REPLACE INTO vectors (item_id, model, vec) VALUES (?, ?, ?)', [id, model, quantise(vec)]);
    this.vecCache = null;
  }
  loadVectors(model) {
    if (this.vecCache?.model === model) return this.vecCache;
    const rows = this.all('SELECT item_id, vec FROM vectors WHERE model=? ORDER BY item_id', [model]);
    const dim = rows.length ? rows[0].vec.length : 0;
    const mat = new Float32Array(rows.length * dim);
    const ids = new Int32Array(rows.length);
    rows.forEach((r, i) => {
      ids[i] = r.item_id;
      dequantInto(Buffer.from(r.vec), mat, i * dim);
    });
    // Centre the vectors (subtract the mean, renormalise): embedding spaces
    // are anisotropic, and short generic texts (newsletters, "your cart is
    // waiting") otherwise sit close to every query.
    const mean = new Float32Array(dim);
    if (FUSION.center && rows.length) {
      for (let i = 0; i < rows.length; i++) for (let j = 0; j < dim; j++) mean[j] += mat[i * dim + j] / rows.length;
      for (let i = 0; i < rows.length; i++) {
        let n = 0;
        for (let j = 0; j < dim; j++) { mat[i * dim + j] -= mean[j]; n += mat[i * dim + j] ** 2; }
        n = Math.sqrt(n) || 1;
        for (let j = 0; j < dim; j++) mat[i * dim + j] /= n;
      }
    }
    this.vecCache = { model, dim, ids, mat, mean };
    return this.vecCache;
  }
  vectorSearch(model, q0, allowed, k = 100) {
    const { dim, ids, mat, mean } = this.loadVectors(model);
    if (!dim) return [];
    const q = Float32Array.from(q0, (x, j) => x - mean[j]);
    const best = [];
    for (let i = 0; i < ids.length; i++) {
      if (allowed && !allowed.has(ids[i])) continue;
      let s = 0;
      const o = i * dim;
      for (let j = 0; j < dim; j++) s += mat[o + j] * q[j];
      if (best.length < k) {
        best.push([ids[i], s]);
        if (best.length === k) best.sort((a, b) => b[1] - a[1]);
      } else if (s > best[k - 1][1]) {
        best[k - 1] = [ids[i], s];
        best.sort((a, b) => b[1] - a[1]);
      }
    }
    return best.sort((a, b) => b[1] - a[1]);
  }

  // ---------- search ----------
  filterIds({ from, to, source, kind, person }) {
    const where = [];
    const params = [];
    if (from) { where.push('occurred_at >= ?'); params.push(new Date(from).toISOString()); }
    if (to) { where.push('occurred_at <= ?'); params.push(new Date(`${to}`.length === 10 ? `${to}T23:59:59Z` : to).toISOString()); }
    if (source) { where.push('source = ?'); params.push(source); }
    if (kind) { where.push('kind = ?'); params.push(kind); }
    if (person) {
      const ents = this.findEntities(person);
      if (!ents.length) return new Set();
      where.push(`id IN (SELECT item_id FROM item_entities WHERE entity_id IN (${ents.join(',')}))`);
    }
    if (!where.length) return null;
    return new Set(this.all(`SELECT id FROM items WHERE ${where.join(' AND ')}`, params).map((r) => r.id));
  }

  ftsSearch(query, allowed, k = 100) {
    const terms = queryTerms(query);
    const match = ftsMatch(terms);
    if (!match) return [];
    currentGroups = terms.map((t) => t.length);
    try {
      const rows = this.all('SELECT docid, bm25(matchinfo(items_fts, \'pcnalx\')) AS s FROM items_fts WHERE items_fts MATCH ? ORDER BY s DESC', [match]);
      const out = [];
      for (const r of rows) {
        if (allowed && !allowed.has(r.docid)) continue;
        out.push([r.docid, r.s]);
        if (out.length >= k) break;
      }
      return out;
    } finally {
      currentGroups = null;
    }
  }

  async search({ query = '', from, to, source, kind, person, limit = 10, mode = 'hybrid', embedder = null }) {
    const t0 = performance.now();
    const allowed = this.filterIds({ from, to, source, kind, person });
    const fts = query && mode !== 'vector' ? this.ftsSearch(query, allowed) : [];
    let vec = [];
    const useVec = (mode === 'hybrid' || mode === 'vector') && embedder && query;
    if (useVec) vec = this.vectorSearch(embedder.id, await embedder.embedQuery(query), allowed);
    const score = new Map();
    const why = new Map();
    fts.forEach(([id], r) => { score.set(id, (score.get(id) || 0) + FUSION.wWords / (FUSION.k + r + 1)); why.set(id, { fts_rank: r + 1 }); });
    vec.forEach(([id, s], r) => {
      // weak vector matches only count when the words agree too
      if (mode === 'hybrid' && r >= FUSION.vecOnlyDepth && !why.has(id)) return;
      score.set(id, (score.get(id) || 0) + FUSION.wVec / (FUSION.k + r + 1));
      why.set(id, { ...(why.get(id) || {}), vec_rank: r + 1, cosine: Number(s.toFixed(3)) });
    });
    let ranked = [...score.entries()].sort((a, b) => b[1] - a[1]);
    if (!query && allowed) ranked = [...allowed].map((id) => [id, 0]);
    const ids = ranked.slice(0, limit).map(([id]) => id);
    const items = ids.length ? this.all(`SELECT id, source, kind, occurred_at, title, body_text, amount, currency, thread_id, context FROM items WHERE id IN (${ids.join(',')})`) : [];
    const byId = new Map(items.map((i) => [i.id, i]));
    const terms = queryTerms(query).flat();
    let hits = ids.map((id) => byId.get(id)).filter(Boolean).map((i) => ({
      id: i.id, source: i.source, kind: i.kind, date: i.occurred_at, title: i.title,
      snippet: snippet(i.body_text, terms), context: i.context || undefined, amount: i.amount, currency: i.currency, thread_id: i.thread_id,
      score: Number((score.get(i.id) || 0).toFixed(5)), match: why.get(i.id) || {},
    }));
    if (!query) hits = hits.sort((a, b) => b.date.localeCompare(a.date));
    return { hits, total_candidates: score.size || (allowed ? allowed.size : 0), mode: useVec ? 'hybrid' : 'words', ms: Number((performance.now() - t0).toFixed(1)) };
  }

  // ---------- timeline ----------
  async timeline({ person, organisation, topic, from, to, limit = 50, embedder = null, mode = 'hybrid' }) {
    let ids = [];
    let subject = null;
    if (person || organisation) {
      const ents = this.findEntities(person || organisation, person ? ['person'] : ['org', 'person']);
      subject = ents.length ? this.all(`SELECT id, type, name, email FROM entities WHERE id IN (${ents.join(',')})`) : [];
      if (ents.length) ids = this.all(`SELECT DISTINCT item_id AS id FROM item_entities WHERE entity_id IN (${ents.join(',')})`).map((r) => r.id);
    }
    if (topic) {
      const r = await this.search({ query: topic, from, to, limit: 12, mode, embedder });
      const top = r.hits.filter((h) => h.score >= (r.hits[0]?.score || 0) * 0.5);
      const threadIds = [...new Set(top.map((h) => h.thread_id).filter(Boolean))];
      const extra = threadIds.length ? this.all(`SELECT id FROM items WHERE thread_id IN (${threadIds.join(',')})`).map((x) => x.id) : [];
      const linked = top.length ? this.all(`SELECT a_item, b_item FROM links WHERE a_item IN (${top.map((h) => h.id).join(',')}) OR b_item IN (${top.map((h) => h.id).join(',')})`).flatMap((l) => [l.a_item, l.b_item]) : [];
      const topicIds = new Set([...top.map((h) => h.id), ...extra, ...linked]);
      ids = ids.length ? ids.filter((id) => topicIds.has(id)) : [...topicIds];
    }
    const allowed = this.filterIds({ from, to });
    if (allowed) ids = ids.filter((id) => allowed.has(id));
    if (!ids.length) return { subject, events: [], total: 0 };
    const rows = this.all(`SELECT id, occurred_at, source, kind, title, amount, currency, direction, thread_id FROM items WHERE id IN (${ids.join(',')}) ORDER BY occurred_at`);
    const sum = {};
    for (const r of rows) if (r.amount != null && (r.kind === 'transaction')) sum[r.currency || '?'] = Number(((sum[r.currency || '?'] || 0) + r.amount).toFixed(2));
    return { subject, total: rows.length, transaction_sum: sum, events: rows.slice(-limit) };
  }

  // ---------- commitments ----------
  putCommitment(c) {
    this.run(`INSERT INTO commitments (who, to_whom, what, due_at, status, evidence, detected_by, rule, confidence, item_id, closed_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rule, item_id) DO UPDATE SET status=excluded.status, closed_by=excluded.closed_by, due_at=excluded.due_at, evidence=excluded.evidence, confidence=excluded.confidence`,
    [c.who, c.to_whom ?? null, c.what, c.due_at ?? null, c.status, JSON.stringify(c.evidence), c.detected_by || 'code', c.rule, c.confidence, c.item_id, c.closed_by ?? null, nowIso()]);
  }

  commitments({ status, due_before, person, from, to, now = new Date().toISOString(), limit = 100 } = {}) {
    const where = [];
    const params = [];
    if (status === 'overdue') { where.push("status='open' AND due_at IS NOT NULL AND due_at < ?"); params.push(now); }
    else if (status) { where.push('status=?'); params.push(status); }
    if (due_before) { where.push('due_at IS NOT NULL AND due_at <= ?'); params.push(new Date(due_before).toISOString()); }
    if (from || to) {
      where.push('item_id IN (SELECT id FROM items WHERE occurred_at >= ? AND occurred_at <= ?)');
      params.push(from ? new Date(from).toISOString() : '0000', to ? new Date(`${to}`.length === 10 ? `${to}T23:59:59Z` : to).toISOString() : '9999');
    }
    if (person) {
      const ents = this.findEntities(person);
      if (!ents.length) return [];
      where.push(`item_id IN (SELECT item_id FROM item_entities WHERE entity_id IN (${ents.join(',')}))`);
    }
    const rows = this.all(`SELECT c.*, i.occurred_at AS said_at, i.title AS item_title FROM commitments c JOIN items i ON i.id=c.item_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY COALESCE(c.due_at, i.occurred_at) LIMIT ?`, [...params, limit]);
    return rows.map((r) => ({ ...r, evidence: JSON.parse(r.evidence), overdue: r.status === 'open' && r.due_at != null && r.due_at < now }));
  }

  stats() {
    const bySource = this.all('SELECT source, kind, COUNT(*) AS n, MIN(occurred_at) AS first, MAX(occurred_at) AS last FROM items GROUP BY source, kind ORDER BY source, kind');
    return {
      items: this.one('SELECT COUNT(*) AS n FROM items').n,
      by_source: bySource,
      entities: this.all('SELECT type, COUNT(*) AS n FROM entities GROUP BY type'),
      links: this.all('SELECT kind, COUNT(*) AS n FROM links GROUP BY kind'),
      commitments: this.all('SELECT status, COUNT(*) AS n FROM commitments GROUP BY status'),
      threads: this.one('SELECT COUNT(*) AS n FROM threads').n,
      vectors: this.all('SELECT model, COUNT(*) AS n FROM vectors GROUP BY model'),
      file_bytes: this.fileSize(),
    };
  }
}

function snippet(body, terms, width = 220) {
  const text = String(body || '').replace(/\s+/g, ' ').trim();
  if (text.length <= width) return text;
  const folded = foldHebrew(text);
  let at = -1;
  for (const t of terms) {
    const i = folded.indexOf(t);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  const start = Math.max(0, at - 60);
  return `${start > 0 ? '…' : ''}${text.slice(start, start + width)}…`;
}

export { rawTokens };
