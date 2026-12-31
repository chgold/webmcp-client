// Cross-linking and commitment detection over records held in memory. Rules
// only (no model). Input: an array of records (see import.js); output: a
// plain object of derived data. Nothing is stored and nothing is mutated.
//
//  - entities: people / organisations / amounts resolved across records
//  - mentions: known people / organisations named in a text
//  - payment_of: invoice mail <-> bank / card line (amount tolerance + date
//    window + counterparty name); a confirmed link also teaches that the
//    merchant name on the card IS that organisation, and adds context words
//  - event_of: calendar event <-> invoice / mail of the same organisation
//  - duplicate_of: same normalised body
//  - commitments: promises I made / were made to me, invoices to pay,
//    questions left unanswered
import { nameKey, rawTokens, forms } from './normalize.js';
import { deadline, sentences } from './extract.js';

const DAY = 86400000;
const B = '(?:^|[\\s,.;:!?()"\'״-])';
const PROMISE_HE = new RegExp(`${B}(אשלח|אעביר|אחזור אליך|אחזור אלייך|אחזור אליכם|אכין|אדאג|אגיש|אעדכן|אסיים|אתקן|אבדוק ואחזור|אשלם)(?=$|[\\s,.;:!?])`);
const PROMISE_EN = /\b(i will|i'll|i shall|i am going to|i'm going to)\s+(\w+\s+){0,3}?(send|get back|prepare|finish|deliver|update|submit|pay|fix|share|forward|check and)\b/i;
const PROMISE_IN = new RegExp(`${B}(נשלח לך|נשלח אליך|נחזור אליך|נחזור אלייך|אשלח לך|נעדכן אותך)|\\b(we will send|we'll send|we will get back|we'll get back|we will update you|i will send you)\\b`, 'i');
const FULFIL = /מצורף|מצורפת|מצורפים|מצ"ב|מצ״ב|שלחתי|הנה ה|כמובטח|העברתי|attached|please find|here is|here are|as promised|i've sent|i have sent|sent you|done:/i;
const CANCEL = /מבטל|מבוטל|לא רלוונטי|בוטל|לא צריך יותר|cancel|no longer needed|not needed anymore|drop it/i;
const QUESTION = /\?/;

function tokenSet(name) {
  const s = new Set();
  for (const t of rawTokens(name)) for (const f of forms(t)) if (f.length >= 3) s.add(f);
  return s;
}

export function nameSimilarity(a, b) {
  const A = tokenSet(a);
  const Bs = tokenSet(b);
  if (!A.size || !Bs.size) return 0;
  let hit = 0;
  for (const t of A) if (Bs.has(t)) hit++;
  const ka = nameKey(a).replace(/ /g, '');
  const kb = nameKey(b).replace(/ /g, '');
  const sub = ka.length >= 4 && kb.length >= 4 && (ka.includes(kb) || kb.includes(ka)) ? 1 : 0;
  return Math.max(hit / Math.min(A.size, Bs.size), sub);
}

// Only the new part of a reply: quoted history ("> ...", "On .. wrote:") is cut.
export function ownText(body) {
  const out = [];
  for (const l of String(body || '').split('\n')) {
    if (/^\s*>/.test(l) || /^(On .* wrote:|ב-.* כתב|-----\s*Original Message|---------- Forwarded message)/i.test(l.trim())) break;
    out.push(l);
  }
  return out.join('\n');
}

function firstMatch(text, re) {
  for (const s of sentences(text)) if (re.test(s)) return s;
  return null;
}

// Resolves people / organisations / amounts across records. Same keys as the
// desktop archive: e-mail address, normalised name, currency:amount.
export class EntityIndex {
  constructor() {
    this.entities = [];
    this.alias = new Map(); // `${type}|${key}` -> entity id
  }

  resolve({ type, name = null, email = null, value = null, currency = null, is_me = false, aliases = [], other_emails = [] }) {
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
      const c = this.alias.get(`${type}|${k}`);
      if (c != null) { id = c; break; }
    }
    if (id == null) {
      id = this.entities.length + 1;
      this.entities.push({ id, type, name, email: email ? String(email).toLowerCase() : null, value, currency, is_me: Boolean(is_me) });
    } else {
      const e = this.entities[id - 1];
      e.name ??= name;
      e.email ??= email ? String(email).toLowerCase() : null;
      e.is_me = e.is_me || Boolean(is_me);
    }
    for (const k of keys) if (!this.alias.has(`${type}|${k}`)) this.alias.set(`${type}|${k}`, id);
    // extra names / e-mail addresses of the same person (contacts)
    for (const a of aliases) { const k = nameKey(a); if (k && !this.alias.has(`${type}|${k}`)) this.alias.set(`${type}|${k}`, id); }
    for (const e of other_emails) { const k = `@${String(e).toLowerCase()}`; if (!this.alias.has(`${type}|${k}`)) this.alias.set(`${type}|${k}`, id); }
    return id;
  }

  get(id) { return this.entities[id - 1]; }
  me() { return this.entities.find((e) => e.is_me) || null; }

  merge(fromId, intoId) {
    if (fromId === intoId) return;
    for (const [k, v] of this.alias) if (v === fromId) this.alias.set(k, intoId);
  }

  // People / organisations whose name, e-mail or alias contains the words given.
  find(text, types = ['person', 'org']) {
    const k = nameKey(text);
    if (!k) return [];
    const words = k.split(' ');
    const ids = new Set();
    for (const [key, id] of this.alias) {
      const type = key.slice(0, key.indexOf('|'));
      const alias = key.slice(key.indexOf('|') + 1);
      if (types.includes(type) && words.every((w) => alias.includes(w))) ids.add(id);
    }
    if (ids.size) return [...ids];
    const email = String(text).toLowerCase().trim();
    const id = [...this.alias].find(([key]) => key.endsWith(`|@${email}`))?.[1];
    return id != null ? [id] : [];
  }
}

// records -> { entities, item_entities, links, context, commitments, counts }
//  item_entities: { [ref]: [{ entity_id, role }] }
//  links: [{ kind, a, b, score, reason }]  (a, b are record refs)
//  context: { [ref]: words learned from links }
//  commitments: [{ rule, item, who, to_whom, what, due_at, status, evidence[], confidence, closed_by, overdue }]
export function linkRecords(records, { now = new Date().toISOString(), tolerance = 0.01, windowBefore = 5, windowAfter = 60, windowDays = 21, unansweredDays = 7 } = {}) {
  const idx = new EntityIndex();
  const byRef = new Map();
  const order = new Map();
  records.forEach((r, i) => { byRef.set(r.ref, r); order.set(r.ref, i); });
  const ie = new Map(records.map((r) => [r.ref, []]));
  const addIE = (ref, entityId, role) => {
    const list = ie.get(ref);
    if (!list.some((x) => x.entity_id === entityId && x.role === role)) list.push({ entity_id: entityId, role });
  };
  for (const r of records) {
    for (const e of r.entities || []) {
      const id = idx.resolve(e);
      if (id != null) addIE(r.ref, id, e.role || 'mentioned');
    }
  }
  const entityOf = (ref, roles, types = ['org', 'person']) => ie.get(ref).filter((x) => roles.includes(x.role)).map((x) => idx.get(x.entity_id)).filter((e) => types.includes(e.type));
  const links = [];
  const linkKeys = new Set();
  const link = (a, b, kind, score, reason) => {
    const k = `${a}|${b}|${kind}`;
    if (linkKeys.has(k)) return;
    linkKeys.add(k);
    links.push({ kind, a, b, score, reason });
  };
  const context = new Map();
  const addContext = (ref, text) => {
    const cur = context.get(ref) || '';
    if (cur.includes(text)) return;
    context.set(ref, `${cur ? `${cur} · ` : ''}${text}`);
  };
  const mergeEntity = (fromId, intoId) => {
    if (fromId === intoId) return;
    for (const [ref, list] of ie) for (const x of [...list]) if (x.entity_id === fromId) addIE(ref, intoId, x.role);
    idx.merge(fromId, intoId);
  };
  const counts = { mentions: 0, payments: 0, enriched: 0, events: 0, duplicates: 0, commitments: {} };

  // mentions
  {
    const names = [];
    const seen = new Set();
    for (const [key, id] of idx.alias) {
      const type = key.slice(0, key.indexOf('|'));
      const alias = key.slice(key.indexOf('|') + 1);
      if ((type === 'person' || type === 'org') && !alias.startsWith('@') && !idx.get(id).is_me && alias.length >= 5 && !seen.has(alias)) { seen.add(alias); names.push([alias, id]); }
    }
    if (names.length) {
      const byKey = new Map(names);
      const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?:^| )(${[...byKey.keys()].sort((a, b) => b.length - a.length).map(esc).join('|')})(?= |$)`, 'g');
      for (const it of records) {
        if (!['mail', 'invoice', 'event', 'file', 'reminder'].includes(it.kind)) continue;
        const text = ` ${rawTokens(`${it.title}\n${String(it.text).slice(0, 8000)}`).join(' ')} `;
        const got = new Set();
        for (const m of text.matchAll(re)) {
          const id = byKey.get(m[1]);
          if (got.has(id)) continue;
          got.add(id);
          addIE(it.ref, id, 'mentioned');
          counts.mentions++;
        }
      }
    }
  }

  // payments
  {
    const invoices = records.filter((r) => r.kind === 'invoice' && r.amount != null).sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
    const txns = records.filter((r) => r.kind === 'transaction' && r.direction === 'out' && r.amount != null);
    const used = new Set();
    const paid = new Set();
    for (const inv of invoices) {
      if (paid.has(inv.ref)) continue;
      const t = Date.parse(inv.occurred_at);
      const tol = Math.max(1, inv.amount * tolerance);
      const lo = new Date(t - windowBefore * DAY).toISOString();
      const hi = new Date(t + windowAfter * DAY).toISOString();
      const cands = txns.filter((c) => c.amount >= inv.amount - tol && c.amount <= inv.amount + tol && c.occurred_at >= lo && c.occurred_at <= hi && !used.has(c.ref));
      if (!cands.length) continue;
      const orgs = entityOf(inv.ref, ['from']);
      const orgNames = orgs.flatMap((o) => [o.name, o.email?.split('@')[1]?.split('.')[0]]).filter(Boolean);
      const scored = cands.map((c) => {
        const sim = Math.max(0, ...orgNames.map((n) => nameSimilarity(n, c.title)), nameSimilarity(inv.title, c.title) * 0.8);
        const exact = Math.abs(c.amount - inv.amount) < 0.005 ? 1 : 0.5;
        const days = Math.abs(Date.parse(c.occurred_at) - t) / DAY;
        const score = 0.45 * exact + 0.4 * sim + 0.15 * Math.max(0, 1 - days / windowAfter);
        return { c, sim, score };
      }).sort((a, b) => b.score - a.score);
      const best = scored[0];
      const unique = scored.length === 1 || best.score - scored[1].score > 0.1;
      if (best.score >= 0.7 || best.sim >= 0.5 || (unique && best.score >= 0.5)) {
        link(inv.ref, best.c.ref, 'payment_of', Number(best.score.toFixed(3)), `amount ${best.c.amount} vs ${inv.amount}, name ${best.sim.toFixed(2)}, ${Math.round((Date.parse(best.c.occurred_at) - t) / DAY)} d`);
        used.add(best.c.ref);
        paid.add(inv.ref);
        counts.payments++;
        const what = (String(inv.text).match(/(?:עבור|for)\s+([^\n.]{3,80})/) || [])[1];
        addContext(best.c.ref, `${orgs.find((o) => o.type === 'org')?.name || orgs[0]?.name || ''} ${inv.title}${what ? ` ${what}` : ''}`.trim());
        if (best.sim >= 0.5 || best.score >= 0.7) {
          const org = orgs.find((o) => o.type === 'org') || orgs[0];
          const cp = entityOf(best.c.ref, ['counterparty'], ['org'])[0];
          if (org && cp) mergeEntity(cp.id, org.id);
        }
      }
    }
  }

  // enrich transactions with the organisation behind the merchant name
  for (const r of records) {
    if (r.kind !== 'transaction') continue;
    for (const x of ie.get(r.ref)) {
      const e = idx.get(x.entity_id);
      if (x.role !== 'counterparty' || e.type !== 'org') continue;
      if (e.name && nameKey(e.name) !== nameKey(r.title) && !(context.get(r.ref) || '').includes(e.name)) { addContext(r.ref, e.name); counts.enriched++; }
    }
  }

  // events
  for (const ev of records.filter((r) => r.kind === 'event')) {
    const ents = new Set(ie.get(ev.ref).filter((x) => ['mentioned', 'attendee'].includes(x.role) && !idx.get(x.entity_id).is_me).map((x) => x.entity_id));
    if (!ents.size) continue;
    const t = Date.parse(ev.occurred_at);
    const lo = new Date(t - windowDays * DAY).toISOString();
    const hi = new Date(t + windowDays * DAY).toISOString();
    const rel = records
      .filter((i) => ['invoice', 'mail'].includes(i.kind) && i.occurred_at >= lo && i.occurred_at <= hi && ie.get(i.ref).some((x) => ents.has(x.entity_id)))
      .sort((a, b) => Math.abs(Date.parse(a.occurred_at) - t) - Math.abs(Date.parse(b.occurred_at) - t))
      .slice(0, 3);
    for (const r of rel) { link(r.ref, ev.ref, 'event_of', 0.6, 'same organisation/person, within window'); counts.events++; }
  }

  // duplicates
  {
    const groups = new Map();
    for (const r of records) if (r.body_hash) { if (!groups.has(r.body_hash)) groups.set(r.body_hash, []); groups.get(r.body_hash).push(r.ref); }
    for (const refs of groups.values()) {
      if (refs.length < 2) continue;
      for (const ref of refs.slice(1)) { link(ref, refs[0], 'duplicate_of', 1, 'same text'); counts.duplicates++; }
    }
  }

  // commitments
  const commitments = [];
  {
    const me = idx.me();
    const threads = new Map();
    for (const r of records) {
      if (!r.thread_key) continue;
      const k = `${r.source}|${r.thread_key}`;
      if (!threads.has(k)) threads.set(k, []);
      threads.get(k).push(r);
    }
    for (const list of threads.values()) list.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at) || order.get(a.ref) - order.get(b.ref));
    const later = (m, dir) => (m.thread_key ? threads.get(`${m.source}|${m.thread_key}`).filter((x) => x.occurred_at > m.occurred_at && x.direction === dir) : []);
    const recipient = (ref, role) => entityOf(ref, [role])[0];
    const c = counts.commitments;
    c.promise_out = c.promise_in = c.pay_invoice = c.unanswered = 0;
    const put = (x) => commitments.push({ ...x, overdue: x.status === 'open' && x.due_at != null && x.due_at < now });
    const mails = records.filter((r) => r.source === 'mail').sort((a, b) => a.occurred_at.localeCompare(b.occurred_at) || order.get(a.ref) - order.get(b.ref));
    for (const m of mails) {
      const text = ownText(m.text);
      if (m.direction === 'out') {
        const s = firstMatch(text, PROMISE_HE) || firstMatch(text, PROMISE_EN);
        if (!s || QUESTION.test(s)) continue;
        const to = recipient(m.ref, 'to');
        let status = 'open';
        let closedBy = null;
        for (const f of later(m, 'out')) {
          const own = ownText(f.text);
          const att = f.meta?.attachments || [];
          if (CANCEL.test(own)) { status = 'cancelled'; closedBy = f.ref; break; }
          if (FULFIL.test(own) || att.length) { status = 'done'; closedBy = f.ref; break; }
        }
        if (status === 'open') for (const f of later(m, 'in')) if (CANCEL.test(ownText(f.text))) { status = 'cancelled'; closedBy = f.ref; break; }
        put({ rule: 'promise_out', item: m.ref, who: me?.name || 'me', to_whom: to?.name || to?.email || null, what: s.slice(0, 240), due_at: deadline(s, m.occurred_at), status, evidence: [m.ref, closedBy].filter(Boolean), confidence: 0.8, closed_by: closedBy });
        c.promise_out++;
      } else {
        const s = firstMatch(text, PROMISE_IN);
        const from = recipient(m.ref, 'from');
        if (s && m.title && !/newsletter|ניוזלטר|מבצע/i.test(m.title)) {
          const f = later(m, 'in')[0];
          put({ rule: 'promise_in', item: m.ref, who: from?.name || from?.email || 'sender', to_whom: me?.name || 'me', what: s.slice(0, 240), due_at: deadline(s, m.occurred_at), status: f ? 'done' : 'open', evidence: [m.ref, f?.ref].filter(Boolean), confidence: 0.6, closed_by: f?.ref ?? null });
          c.promise_in++;
        }
        if (from?.type === 'person' && QUESTION.test(text.slice(0, 800))) {
          const reply = later(m, 'out')[0];
          const age = (Date.parse(now) - Date.parse(m.occurred_at)) / DAY;
          if (reply || age >= unansweredDays) {
            const q = firstMatch(text, QUESTION) || m.title;
            put({ rule: 'unanswered', item: m.ref, who: me?.name || 'me', to_whom: from.name || from.email, what: `להשיב · reply: ${q.slice(0, 200)}`, due_at: new Date(Date.parse(m.occurred_at) + unansweredDays * DAY).toISOString(), status: reply ? 'done' : 'open', evidence: [m.ref, reply?.ref].filter(Boolean), confidence: 0.5, closed_by: reply?.ref ?? null });
            c.unanswered++;
          }
        }
      }
    }
    const payOf = new Map(links.filter((l) => l.kind === 'payment_of').map((l) => [l.a, l.b]));
    for (const inv of records.filter((r) => r.kind === 'invoice')) {
      const pay = payOf.get(inv.ref);
      const from = recipient(inv.ref, 'from');
      const due = deadline(firstMatch(inv.text, /עד|due|by|לתשלום/i) || '', inv.occurred_at) || new Date(Date.parse(inv.occurred_at) + 30 * DAY).toISOString();
      const paidNote = inv.thread_key ? (threads.get(`${inv.source}|${inv.thread_key}`) || []).find((x) => x.occurred_at > inv.occurred_at && /שולם במזומן|paid in cash|שולם בצ'ק/i.test(x.text)) : null;
      const closed = pay ?? paidNote?.ref ?? null;
      put({ rule: 'pay_invoice', item: inv.ref, who: me?.name || 'me', to_whom: from?.name || from?.email || null, what: `לשלם · pay ${inv.amount} ${inv.currency || ''}: ${inv.title}`.trim(), due_at: due, status: closed ? 'done' : 'open', evidence: [inv.ref, closed].filter(Boolean), confidence: pay ? 0.9 : 0.7, closed_by: closed });
      c.pay_invoice++;
    }
  }

  const item_entities = {};
  for (const [ref, list] of ie) item_entities[ref] = list;
  const result = { entities: idx.entities.map((e) => ({ ...e })), item_entities, links, context: Object.fromEntries(context), commitments, counts };
  // lookup helper (not part of the JSON result): entity ids for a name / e-mail
  Object.defineProperty(result, 'findEntities', { value: (text, types) => idx.find(text, types), enumerable: false });
  return result;
}
