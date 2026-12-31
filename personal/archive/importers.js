// Offline importers. Every importer only READS its source, is idempotent
// (the store skips what it already has, by source id or content hash) and can
// be run again on a newer export to add just the new items.
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, extname, basename, dirname } from 'path';
import { fileURLToPath } from 'url';
import { parseMessage, parseAddressList, mboxMessages } from './mail-parse.js';
import { amounts, parseNumber, currencyOf, INVOICE_RE } from './extract.js';
import { parseIcs, zonedToUtc } from '../calendar.js';
import { docxText, xlsxText } from '../zip.js';
import { pdfText } from '../pdf.js';
import { nameKey } from './normalize.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ORG_LOCAL = /^(billing|office|invoices?|no-?reply|info|service|accounts?|support|news(letter)?|hello|team|contact|admin|notifications?|mailer|sales|digital|heshbonit|kabala)$/i;
const ORG_WORDS = /בע"מ|בע״מ|בעמ|\bltd\b|\binc\b|שירותי|חברת|עיריית|עירית|בנק|ביטוח|ליסינג|סטודיו|משרד|בית ספר|ועד|מועצה|רשת|מרפאת|קופת|אינסטלציה|חשמל|labs?\b|studio|services|bank|insurance|school|municipality|clinic|group/i;
const WEBMAIL = /@(gmail|googlemail|walla|yahoo|hotmail|outlook|live|icloud|proton|example)\./i;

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

export function importMbox(store, path, { me = [] } = {}) {
  const mine = new Set(me.map((x) => x.toLowerCase()));
  const text = readFileSync(path, 'latin1');
  const stats = { read: 0, added: 0, skipped: 0, errors: 0 };
  store.tx(() => {
    for (const raw of mboxMessages(text)) {
      stats.read++;
      try {
        // headers and bodies are decoded per part from the raw bytes
        const msg = parseMessage(raw);
        const h = msg.headers;
        const from = parseAddressList(h.from)[0];
        const date = new Date(h.date);
        if (!from || Number.isNaN(date.getTime())) { stats.errors++; continue; }
        const to = [...parseAddressList(h.to), ...parseAddressList(h.cc)];
        const outgoing = mine.has(from.email);
        const msgId = (h['message-id'] || '').trim() || null;
        const refs = String(h.references || '').match(/<[^>]+>/g) || [];
        const irt = (String(h['in-reply-to'] || '').match(/<[^>]+>/) || [])[0];
        const threadKey = h['x-gm-thrid'] || refs[0] || irt || msgId || `subj:${nameKey(stripSubject(h.subject))}`;
        const body = msg.text;
        const subject = h.subject || '';
        const invoice = INVOICE_RE.test(`${subject}\n${body}`) && !outgoing;
        const amt = invoice ? mainAmount(`${subject}\n${body}`) : null;
        const entities = [
          { ...senderEntity(from, 'from'), is_me: outgoing },
          ...to.map((a) => ({ ...senderEntity(a, 'to'), is_me: mine.has(a.email) })),
        ];
        if (amt) entities.push({ type: 'amount', value: amt.value, currency: amt.currency, role: 'amount' });
        const r = store.addItem({
          source: 'mail', source_ref: msgId, kind: invoice && amt ? 'invoice' : 'mail', occurred_at: date,
          title: subject, body_text: body, thread_key: threadKey, thread_subject: stripSubject(subject),
          direction: outgoing ? 'out' : 'in', amount: amt?.value ?? null, currency: amt?.currency ?? null,
          meta: { from: from.email, to: to.map((a) => a.email), attachments: msg.attachments.map((a) => a.filename), refs: refs.length },
          entities,
        });
        if (r.inserted) stats.added++; else stats.skipped++;
      } catch {
        stats.errors++;
      }
    }
  });
  return stats;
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

export function importIcs(store, path, { tz = 'Asia/Jerusalem' } = {}) {
  const text = readFileSync(path, 'utf-8');
  const stats = { read: 0, added: 0, skipped: 0, errors: 0 };
  const parsed = parseIcs(text, tz);
  const extra = new Map(icsBlocks(text, 'VEVENT').map((p) => [p.UID, p]));
  store.tx(() => {
    for (const ev of parsed) {
      stats.read++;
      try {
        const at = zonedToUtc(ev.start.fields, ev.start.tz);
        const p = extra.get(ev.uid) || {};
        const body = [ev.location ? `מיקום · Location: ${ev.location}` : '', p.DESCRIPTION || '', ev.rrule ? `חוזר · Repeats: ${Object.entries(ev.rrule).map(([k, v]) => `${k}=${v}`).join(';')}` : ''].filter(Boolean).join('\n');
        const entities = [];
        for (const a of String(p.ATTENDEE || '').match(/mailto:[^\s;]+/gi) || []) entities.push({ type: 'person', email: a.slice(7), role: 'attendee' });
        const r = store.addItem({ source: 'calendar', source_ref: ev.uid ? `${ev.uid}` : null, kind: 'event', occurred_at: at, title: ev.summary || '', body_text: body, meta: { all_day: ev.start.allDay, recurring: Boolean(ev.rrule), location: ev.location || null }, entities });
        if (r.inserted) stats.added++; else stats.skipped++;
      } catch {
        stats.errors++;
      }
    }
    for (const t of icsBlocks(text, 'VTODO')) {
      stats.read++;
      const raw = t.DUE || t.DTSTART || t.CREATED || t.DTSTAMP;
      const m = String(raw || '').match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2}))?/);
      if (!m) { stats.errors++; continue; }
      const at = zonedToUtc({ y: +m[1], mo: +m[2], d: +m[3], h: +(m[4] || 9), mi: +(m[5] || 0) }, tz);
      const done = /COMPLETED/i.test(t.STATUS || '');
      const r = store.addItem({ source: 'reminders', source_ref: t.UID || null, kind: 'reminder', occurred_at: at, title: t.SUMMARY || '', body_text: `${t.DESCRIPTION || ''}${done ? '\n[בוצע · completed]' : ''}`, meta: { status: done ? 'done' : 'open', due: new Date(at).toISOString() } });
      if (r.inserted) stats.added++; else stats.skipped++;
    }
  });
  return stats;
}

export function importVcf(store, path) {
  const text = readFileSync(path, 'utf-8').replace(/\r?\n[ \t]/g, '');
  const stats = { read: 0, added: 0, skipped: 0, errors: 0 };
  store.tx(() => {
    for (const m of text.matchAll(/BEGIN:VCARD([\s\S]*?)END:VCARD/g)) {
      stats.read++;
      const get = (n) => [...m[1].matchAll(new RegExp(`^${n}[^:\\n]*:(.*)$`, 'gmi'))].map((x) => x[1].trim());
      const name = get('FN')[0] || get('N')[0]?.split(';').reverse().join(' ').trim();
      if (!name) { stats.errors++; continue; }
      const emails = get('EMAIL');
      const org = get('ORG')[0]?.replace(/;+$/, '');
      const nick = get('NICKNAME')[0];
      const entities = [{ type: 'person', name, email: emails[0] || null, role: 'contact' }];
      if (org) entities.push({ type: 'org', name: org, role: 'employer' });
      const r = store.addItem({ source: 'contacts', source_ref: get('UID')[0] || `vcf:${nameKey(name)}:${emails[0] || ''}`, kind: 'contact', occurred_at: '2000-01-01T00:00:00Z', title: name, body_text: [org && `ארגון · Org: ${org}`, ...emails.map((e) => `Email: ${e}`), ...get('TEL').map((t) => `Tel: ${t}`), nick && `כינוי · Nickname: ${nick}`, get('NOTE')[0]].filter(Boolean).join('\n'), entities });
      const pid = store.entity({ type: 'person', name, email: emails[0] || null });
      for (const e of emails.slice(1)) store.run('INSERT OR IGNORE INTO entity_aliases (type, alias_key, entity_id) VALUES (?, ?, ?)', ['person', `@${e.toLowerCase()}`, pid]);
      if (nick) store.addAlias('person', nick, pid);
      if (r.inserted) stats.added++; else stats.skipped++;
    }
  });
  return stats;
}

// ---------- statements ----------
export function loadProfiles(extraDir = null) {
  const dirs = [join(HERE, 'profiles'), extraDir].filter(Boolean);
  const out = [];
  for (const d of dirs) {
    for (const f of readdirSync(d)) if (f.endsWith('.json')) out.push(JSON.parse(readFileSync(join(d, f), 'utf-8')));
  }
  return out;
}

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

function readText(path) {
  const buf = readFileSync(path);
  const utf = new TextDecoder('utf-8', { fatal: false }).decode(buf).replace(/^﻿/, '');
  return utf.includes('�') ? new TextDecoder('windows-1255').decode(buf) : utf;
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

export async function importStatement(store, path, { profile = null, profilesDir = null } = {}) {
  const ext = extname(path).toLowerCase();
  const stats = { read: 0, added: 0, skipped: 0, errors: 0, profile: null, confidence: 1 };
  if (ext === '.pdf') return importStatementPdf(store, path, stats);
  // XLSX cells come as tab-separated lines; quotes in them are plain text
  const rows = ext === '.xlsx'
    ? xlsxText(readFileSync(path)).split('\n').filter((l) => !l.startsWith('# ') && l.trim()).map((l) => l.split('\t'))
    : parseCsv(readText(path));
  const profiles = loadProfiles(profilesDir).filter((p) => !profile || p.id === profile);
  let hi = -1;
  let m = null;
  for (let i = 0; i < Math.min(rows.length, 30) && !m; i++) {
    m = matchProfile(rows[i], profiles);
    if (m) hi = i;
  }
  if (!m) throw new Error(`no statement profile matches the columns of ${basename(path)}; add a profile file`);
  stats.profile = m.p.id;
  const cell = (r, f) => (m.map[f] != null ? r[m.map[f]] : undefined);
  store.tx(() => {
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
      const res = store.addItem({
        source: m.p.source, source_ref: `${m.p.id}:${basename(path)}:${new Date(at).toISOString().slice(0, 10)}:${ref}:${value}:${desc}:${n}`,
        kind: 'transaction', occurred_at: at, title: desc, body_text: `${out ? 'חיוב · debit' : 'זיכוי · credit'} ${value} ${currency}${details ? `\n${details}` : ''}`,
        direction: out ? 'out' : 'in', amount: value, currency,
        meta: { profile: m.p.id, ref: ref || null, file: basename(path) },
        entities: [{ type: 'org', name: desc, role: 'counterparty' }, { type: 'amount', value, currency, role: 'amount' }],
      });
      if (res.inserted) stats.added++; else stats.skipped++;
    });
  });
  return stats;
}

// PDF statements: text lines "date  description  amount". Layout varies, so
// these lines are kept with confidence 0.6 and marked as such.
async function importStatementPdf(store, path, stats) {
  const r = await pdfText(readFileSync(path));
  stats.confidence = 0.6;
  stats.profile = 'pdf-text';
  const lines = String(r.text || r).split(/\n/);
  store.tx(() => {
    lines.forEach((line, n) => {
      const m = line.match(/(\d{1,2}[./]\d{1,2}[./]\d{2,4})\s+(.+?)\s+(-?[\d,]+\.\d{2})\s*(-)?\s*$/);
      if (!m) return;
      stats.read++;
      const at = parseDateCell(m[1]);
      const value = Math.abs(parseNumber(m[3]));
      if (Number.isNaN(at) || !value) { stats.errors++; return; }
      const desc = cleanMerchant(m[2]);
      const res = store.addItem({ source: 'bank', source_ref: `pdf:${basename(path)}:${n}:${m[0]}`, kind: 'transaction', occurred_at: at, title: desc, body_text: `${value} ILS (PDF)`, direction: 'out', amount: value, currency: 'ILS', confidence: 0.6, meta: { file: basename(path), from_pdf: true }, entities: [{ type: 'org', name: desc, role: 'counterparty' }, { type: 'amount', value, currency: 'ILS', role: 'amount' }] });
      if (res.inserted) stats.added++; else stats.skipped++;
    });
  });
  return stats;
}

// ---------- files folder ----------
const TEXT_EXT = new Set(['.txt', '.md', '.csv', '.json', '.eml']);
export async function importFolder(store, dir, { maxBytes = 10 * 1024 * 1024 } = {}) {
  const stats = { read: 0, added: 0, skipped: 0, errors: 0 };
  const walk = (d, depth = 0) => (depth > 12 ? [] : readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    if (e.name.startsWith('.')) return [];
    const p = join(d, e.name);
    return e.isDirectory() ? walk(p, depth + 1) : e.isFile() ? [p] : [];
  }));
  for (const p of walk(dir)) {
    const ext = extname(p).toLowerCase();
    if (!TEXT_EXT.has(ext) && !['.pdf', '.docx', '.xlsx'].includes(ext)) continue;
    const st = statSync(p);
    if (st.size > maxBytes) { stats.errors++; continue; }
    stats.read++;
    try {
      const buf = readFileSync(p);
      let text;
      let confidence = 1;
      if (ext === '.pdf') { const r = await pdfText(buf); text = String(r.text ?? r); confidence = 0.8; }
      else if (ext === '.docx') text = docxText(buf);
      else if (ext === '.xlsx') text = xlsxText(buf);
      else text = readText(p);
      const rel = p.slice(dir.length + 1);
      const res = store.addItem({ source: 'files', source_ref: `${rel}:${st.size}:${Math.floor(st.mtimeMs)}`, kind: 'file', occurred_at: st.mtime, title: basename(p), body_text: text, confidence, meta: { path: rel, bytes: st.size } });
      if (res.inserted) stats.added++; else stats.skipped++;
    } catch {
      stats.errors++;
    }
  }
  return stats;
}

// Picks the importer by file type.
export async function importPath(store, path, opts = {}) {
  const st = statSync(path);
  if (st.isDirectory()) return { kind: 'folder', ...(await importFolder(store, path, opts)) };
  const ext = extname(path).toLowerCase();
  if (ext === '.mbox' || ext === '.mbx') return { kind: 'mbox', ...importMbox(store, path, opts) };
  if (ext === '.ics') return { kind: 'ics', ...importIcs(store, path, opts) };
  if (ext === '.vcf') return { kind: 'vcf', ...importVcf(store, path) };
  if (['.csv', '.xlsx', '.pdf', '.tsv'].includes(ext)) return { kind: 'statement', ...(await importStatement(store, path, opts)) };
  throw new Error(`unknown file type: ${basename(path)}`);
}
