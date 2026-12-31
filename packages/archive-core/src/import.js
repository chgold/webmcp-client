// Importers: bytes / text in memory -> derived records. No file, DB or network
// access anywhere in this file. The caller reads the source (file, IMAP, ...)
// and passes the content; PDF text extraction is supplied by the caller
// (`pdfText: async (bytes) => string`) because it needs an engine.
import { parseMessage, parseAddressList, mboxMessages } from './mail-parse.js';
import { amounts, parseNumber, currencyOf, INVOICE_RE } from './extract.js';
import { parseIcs, zonedToUtc } from './ics.js';
import { docxText, xlsxText } from './zip.js';
import { nameKey } from './normalize.js';
import { PROFILES } from './profiles.js';
import { parseNotification } from './notify.js';
import { makeRecord, decodeText, toBuffer, emptyStats, snippetOf } from './records.js';

const ORG_LOCAL = /^(billing|office|invoices?|no-?reply|info|service|accounts?|support|news(letter)?|hello|team|contact|admin|notifications?|mailer|sales|digital|heshbonit|kabala)$/i;
const ORG_WORDS = /בע"מ|בע״מ|בעמ|\bltd\b|\binc\b|שירותי|חברת|עיריית|עירית|בנק|ביטוח|ליסינג|סטודיו|משרד|בית ספר|ועד|מועצה|רשת|מרפאת|קופת|אינסטלציה|חשמל|labs?\b|studio|services|bank|insurance|school|municipality|clinic|group/i;

function senderEntity(addr, role) {
  const local = addr.email.split('@')[0];
  const isOrg = ORG_LOCAL.test(local) || ORG_WORDS.test(addr.name || '');
  return { type: isOrg ? 'org' : 'person', name: addr.name || (isOrg ? addr.email.split('@')[1] : local), email: addr.email, role };
}

const stripSubject = (s) => String(s || '').replace(/^\s*((re|fw|fwd|השב|הועבר|תשובה)\s*:\s*)+/i, '').trim();

// Main amount of an invoice / notice: the one next to "total / לתשלום", else the largest.
export function mainAmount(text) {
  const all = amounts(text);
  if (!all.length) return null;
  const s = String(text);
  for (const a of all) {
    const before = s.slice(Math.max(0, a.at - 40), a.at);
    if (/סה"כ|סה״כ|סך הכל|לתשלום|total|amount due|סכום/i.test(before)) return a;
  }
  return all.reduce((a, b) => (b.value > a.value ? b : a));
}

// A byte-string view of the input: parsers decode each MIME part from bytes.
function rawMailString(input) {
  return typeof input === 'string' ? Buffer.from(input, 'utf8').toString('latin1') : toBuffer(input).toString('latin1');
}

// One RFC 5322 message -> one record (or null when it has no usable From/Date).
export function parseMail(input, { me = [] } = {}) {
  const mine = new Set(me.map((x) => x.toLowerCase()));
  const msg = parseMessage(rawMailString(input));
  const h = msg.headers;
  const from = parseAddressList(h.from)[0];
  const date = new Date(h.date);
  if (!from || Number.isNaN(date.getTime())) return null;
  const to = [...parseAddressList(h.to), ...parseAddressList(h.cc)];
  const outgoing = mine.has(from.email);
  const msgId = (h['message-id'] || '').trim() || null;
  const refs = String(h.references || '').match(/<[^>]+>/g) || [];
  const irt = (String(h['in-reply-to'] || '').match(/<[^>]+>/) || [])[0];
  const threadKey = h['x-gm-thrid'] || refs[0] || irt || msgId || `subj:${nameKey(stripSubject(h.subject))}`;
  const body = msg.text;
  const subject = h.subject || '';
  const note = outgoing ? null : parseNotification({ subject, body, from: h.from, date });
  const invoice = INVOICE_RE.test(`${subject}\n${body}`) && !outgoing && !note;
  const amt = invoice ? mainAmount(`${subject}\n${body}`) : null;
  const entities = [
    { ...senderEntity(from, 'from'), is_me: outgoing },
    ...to.map((a) => ({ ...senderEntity(a, 'to'), is_me: mine.has(a.email) })),
  ];
  if (amt) entities.push({ type: 'amount', value: amt.value, currency: amt.currency, role: 'amount' });
  if (note?.amount) entities.push({ type: 'amount', value: note.amount, currency: note.currency, role: 'amount' });
  return makeRecord({
    source: 'mail', ref: msgId, kind: invoice && amt ? 'invoice' : 'mail', occurred_at: date,
    title: subject, text: body, thread_key: threadKey, thread_subject: stripSubject(subject),
    direction: outgoing ? 'out' : 'in', amount: amt?.value ?? note?.amount ?? null, currency: amt?.currency ?? note?.currency ?? null,
    meta: { from: from.email, to: to.map((a) => a.email), attachments: msg.attachments.map((a) => a.filename), refs: refs.length, ...(note ? { notification: note } : {}) },
    entities,
  });
}

// A whole mbox (Takeout, Thunderbird) -> records.
export function parseMbox(input, { me = [] } = {}) {
  const text = rawMailString(input);
  const stats = emptyStats();
  const records = [];
  for (const raw of mboxMessages(text)) {
    stats.read++;
    try {
      const r = parseMail(Buffer.from(raw, 'latin1'), { me });
      if (r) { records.push(r); stats.added++; } else stats.errors++;
    } catch {
      stats.errors++;
    }
  }
  return { records, stats };
}

function icsBlocks(text, type) {
  const unfolded = text.replace(/\r?\n[ \t]/g, '');
  const out = [];
  const re = new RegExp(`BEGIN:${type}\\r?\\n([\\s\\S]*?)END:${type}`, 'g');
  for (const m of unfolded.matchAll(re)) {
    const props = {};
    for (const line of m[1].split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i < 0) continue;
      const name = line.slice(0, i).split(';')[0].toUpperCase();
      props[name] ??= line.slice(i + 1).replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');
    }
    out.push(props);
  }
  return out;
}

// Calendar events and to-dos (ICS) -> records. Recurrence is kept as text.
export function parseCalendar(input, { tz = 'Asia/Jerusalem' } = {}) {
  const text = decodeText(input);
  const stats = emptyStats();
  const records = [];
  for (const e of parseIcs(text, tz)) {
    stats.read++;
    try {
      if (e.type === 'event') {
        if (e.start == null) { stats.errors++; continue; }
        const body = [e.location ? `מיקום · Location: ${e.location}` : '', e.description || '', e.rrule ? `חוזר · Repeats: ${Object.entries(e.rrule).map(([k, v]) => `${k}=${v}`).join(';')}` : ''].filter(Boolean).join('\n');
        records.push(makeRecord({
          source: 'calendar', ref: e.uid, kind: 'event', occurred_at: e.start, title: e.summary, text: body,
          meta: { all_day: e.all_day, recurring: Boolean(e.rrule), location: e.location },
          entities: e.attendees.map((a) => ({ type: 'person', email: a, role: 'attendee' })),
        }));
      } else {
        if (e.start == null) { stats.errors++; continue; }
        const at = e.all_day ? zonedToUtc({ ...e.start_fields, h: 9, mi: 0, s: 0 }, e.start_tz) : e.start;
        records.push(makeRecord({
          source: 'reminders', ref: e.uid, kind: 'reminder', occurred_at: at, title: e.summary,
          text: `${e.description || ''}${e.done ? '\n[בוצע · completed]' : ''}`, meta: { status: e.done ? 'done' : 'open', due: new Date(at).toISOString() },
        }));
      }
      stats.added++;
    } catch {
      stats.errors++;
    }
  }
  return { records, stats };
}

// Contacts (VCF) -> records.
export function parseContacts(input) {
  const text = decodeText(input).replace(/\r?\n[ \t]/g, '');
  const stats = emptyStats();
  const records = [];
  for (const m of text.matchAll(/BEGIN:VCARD([\s\S]*?)END:VCARD/g)) {
    stats.read++;
    const get = (n) => [...m[1].matchAll(new RegExp(`^${n}[^:\\n]*:(.*)$`, 'gmi'))].map((x) => x[1].trim());
    const name = get('FN')[0] || get('N')[0]?.split(';').reverse().join(' ').trim();
    if (!name) { stats.errors++; continue; }
    const emails = get('EMAIL');
    const org = get('ORG')[0]?.replace(/;+$/, '');
    const nick = get('NICKNAME')[0];
    const entities = [{ type: 'person', name, email: emails[0] || null, role: 'contact', aliases: nick ? [nick] : [], other_emails: emails.slice(1) }];
    if (org) entities.push({ type: 'org', name: org, role: 'employer' });
    records.push(makeRecord({
      source: 'contacts', ref: get('UID')[0] || `vcf:${nameKey(name)}:${emails[0] || ''}`, kind: 'contact', occurred_at: '2000-01-01T00:00:00Z', title: name,
      text: [org && `ארגון · Org: ${org}`, ...emails.map((e) => `Email: ${e}`), ...get('TEL').map((t) => `Tel: ${t}`), nick && `כינוי · Nickname: ${nick}`, get('NOTE')[0]].filter(Boolean).join('\n'),
      entities, meta: { emails, nickname: nick || null },
    }));
    stats.added++;
  }
  return { records, stats };
}

// ---------- statements ----------
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let q = false;
  const delim = (text.split('\n')[0].match(/\t/g) || []).length > (text.split('\n')[0].match(/,/g) || []).length ? '\t' : ',';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"' && cell === '') q = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}

const norm = (s) => String(s || '').replace(/[\s"'״׳.:]/g, '').toLowerCase();

function matchProfile(header, profiles) {
  let best = null;
  for (const p of profiles) {
    const map = {};
    let hits = 0;
    for (const [field, aliases] of Object.entries(p.columns)) {
      const idx = header.findIndex((h) => aliases.some((a) => norm(h) === norm(a)));
      if (idx >= 0) { map[field] = idx; hits++; }
    }
    if (map.date != null && map.description != null && (map.amount != null || map.debit != null || map.credit != null) && (!best || hits > best.hits)) best = { p, map, hits };
  }
  return best;
}

export function parseDateCell(s, order = 'DMY') {
  const t = String(s || '').trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], 10);
  m = t.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/);
  if (m) {
    let [a, b, y] = [+m[1], +m[2], +m[3]];
    if (y < 100) y += 2000;
    const [d, mo] = order === 'MDY' || (order === 'auto' && b > 12) ? [b, a] : [a, b];
    return Date.UTC(y, mo - 1, d, 10);
  }
  if (/^\d{5}$/.test(t)) return Date.UTC(1899, 11, 30) + Number(t) * 86400000 + 36000000; // Excel serial
  return NaN;
}

const cleanMerchant = (s) => String(s || '').replace(/\b\d{3,}\b/g, ' ').replace(/\s+/g, ' ').trim();

// Bank / card statement rows -> transaction records. `rows` is an array of
// string arrays (header first). Profiles: built-in PROFILES or the caller's.
export function parseStatementRows(rows, { fileName = 'statement', profile = null, profiles = null } = {}) {
  const stats = { ...emptyStats(), profile: null, confidence: 1 };
  const list = (profiles || PROFILES).filter((p) => !profile || p.id === profile);
  let hi = -1;
  let m = null;
  for (let i = 0; i < Math.min(rows.length, 30) && !m; i++) {
    m = matchProfile(rows[i], list);
    if (m) hi = i;
  }
  if (!m) throw new Error(`no statement profile matches the columns of ${fileName}; pass a profile`);
  stats.profile = m.p.id;
  const cell = (r, f) => (m.map[f] != null ? r[m.map[f]] : undefined);
  const records = [];
  rows.slice(hi + 1).forEach((r, n) => {
    const at = parseDateCell(cell(r, 'date'), m.p.date_order);
    const desc = cleanMerchant(cell(r, 'description'));
    if (Number.isNaN(at) || !desc) return;
    stats.read++;
    let out = null;
    let value = null;
    if (m.map.debit != null || m.map.credit != null) {
      const d = parseNumber(cell(r, 'debit'));
      const c = parseNumber(cell(r, 'credit'));
      if (d) { out = true; value = Math.abs(d); } else if (c) { out = false; value = Math.abs(c); }
    }
    if (value == null && m.map.amount != null) {
      const a = parseNumber(cell(r, 'amount'));
      if (a == null) { stats.errors++; return; }
      out = m.p.amount_sign === 'negative_is_expense' ? a < 0 : a > 0;
      value = Math.abs(a);
    }
    if (value == null) { stats.errors++; return; }
    const currency = currencyOf(cell(r, 'currency') || '') || m.p.currency || 'ILS';
    const details = [cell(r, 'details'), cell(r, 'notes'), cell(r, 'category')].filter(Boolean).join(' · ');
    const ref = cell(r, 'ref') || '';
    records.push(makeRecord({
      source: m.p.source, ref: `${m.p.id}:${fileName}:${new Date(at).toISOString().slice(0, 10)}:${ref}:${value}:${desc}:${n}`,
      kind: 'transaction', occurred_at: at, title: desc, text: `${out ? 'חיוב · debit' : 'זיכוי · credit'} ${value} ${currency}${details ? `\n${details}` : ''}`,
      direction: out ? 'out' : 'in', amount: value, currency,
      meta: { profile: m.p.id, ref: ref || null, file: fileName },
      entities: [{ type: 'org', name: desc, role: 'counterparty' }, { type: 'amount', value, currency, role: 'amount' }],
    }));
    stats.added++;
  });
  return { records, stats };
}

// PDF statements: text lines "date  description  amount". Layout varies, so
// these lines carry confidence 0.6.
export function parsePdfStatementText(text, { fileName = 'statement.pdf' } = {}) {
  const stats = { ...emptyStats(), profile: 'pdf-text', confidence: 0.6 };
  const records = [];
  String(text || '').split(/\n/).forEach((line, n) => {
    const m = line.match(/(\d{1,2}[./]\d{1,2}[./]\d{2,4})\s+(.+?)\s+(-?[\d,]+\.\d{2})\s*(-)?\s*$/);
    if (!m) return;
    stats.read++;
    const at = parseDateCell(m[1]);
    const value = Math.abs(parseNumber(m[3]));
    if (Number.isNaN(at) || !value) { stats.errors++; return; }
    const desc = cleanMerchant(m[2]);
    records.push(makeRecord({ source: 'bank', ref: `pdf:${fileName}:${n}:${m[0]}`, kind: 'transaction', occurred_at: at, title: desc, text: `${value} ILS (PDF)`, direction: 'out', amount: value, currency: 'ILS', confidence: 0.6, meta: { file: fileName, from_pdf: true }, entities: [{ type: 'org', name: desc, role: 'counterparty' }, { type: 'amount', value, currency: 'ILS', role: 'amount' }] }));
    stats.added++;
  });
  return { records, stats };
}

const extOf = (name) => (String(name).match(/\.[^./\\]+$/)?.[0] || '').toLowerCase();
const baseName = (name) => String(name).split(/[\\/]/).pop();

// A statement file (csv / tsv / xlsx / pdf) -> transaction records.
export async function parseStatement(input, { name = 'statement.csv', profile = null, profiles = null, pdfText = null } = {}) {
  const ext = extOf(name);
  const fileName = baseName(name);
  if (ext === '.pdf') {
    if (!pdfText) throw new Error('a PDF statement needs the pdfText option: async (bytes) => string');
    const r = await pdfText(toBuffer(input));
    return parsePdfStatementText(String(r?.text ?? r), { fileName });
  }
  const rows = ext === '.xlsx'
    ? xlsxText(toBuffer(input)).split('\n').filter((l) => !l.startsWith('# ') && l.trim()).map((l) => l.split('\t'))
    : parseCsv(decodeText(input));
  return parseStatementRows(rows, { fileName, profile, profiles });
}

// ---------- plain files (a folder the user pointed at) ----------
export const TEXT_EXT = new Set(['.txt', '.md', '.csv', '.json', '.eml']);
export const FILE_EXT = new Set([...TEXT_EXT, '.pdf', '.docx', '.xlsx']);

// One file's bytes -> one record of kind 'file'. `path` is relative to the
// folder; `modified` (ms or ISO) is the file's modification time.
export async function parseFileContent(input, { path, modified = 0, pdfText = null } = {}) {
  if (!path) throw new Error('path is required');
  const ext = extOf(path);
  if (!FILE_EXT.has(ext)) return null;
  const buf = toBuffer(input);
  let text;
  let confidence = 1;
  if (ext === '.pdf') {
    if (!pdfText) throw new Error('a PDF file needs the pdfText option: async (bytes) => string');
    const r = await pdfText(buf);
    text = String(r?.text ?? r);
    confidence = 0.8;
  } else if (ext === '.docx') text = docxText(buf);
  else if (ext === '.xlsx') text = xlsxText(buf);
  else text = decodeText(buf);
  const mtime = typeof modified === 'string' ? Date.parse(modified) : Number(modified);
  return makeRecord({ source: 'files', ref: `${path}:${buf.length}:${Math.floor(mtime)}`, kind: 'file', occurred_at: mtime, title: baseName(path), text, confidence, meta: { path, bytes: buf.length } });
}

// Text the user's own app already extracted (the "folder text to archive"
// message of the connector protocol) -> a record of kind 'file'.
export function fileTextRecord({ path, text, modified = 0, bytes = null, confidence = 1 }) {
  if (!path) throw new Error('path is required');
  const mtime = typeof modified === 'string' ? Date.parse(modified) : Number(modified);
  return makeRecord({ source: 'files', ref: `${path}:${bytes ?? String(text).length}:${Math.floor(mtime)}`, kind: 'file', occurred_at: mtime, title: baseName(path), text: String(text ?? ''), confidence, meta: { path, bytes } });
}

export { snippetOf };
