// Cross-linking and commitment detection - all in code, rules first. An
// optional model step is OFF by default and not part of this file.
//  - mentions: known people / organisations named in a text
//  - invoice mail <-> bank / card line: same amount (tolerance) + date window
//    + counterparty name; a confirmed link also teaches the archive that the
//    card's merchant name is that organisation (alias)
//  - calendar event <-> invoice of the same organisation (+-21 days)
//  - duplicates (same normalised body)
//  - commitments: promises I made, promises made to me, invoices to pay,
//    questions left unanswered
import { nameKey, rawTokens, forms, foldHebrew } from './normalize.js';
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
  // substring match helps with glued merchant names (GALMAYIM)
  const ka = nameKey(a).replace(/ /g, '');
  const kb = nameKey(b).replace(/ /g, '');
  const sub = ka.length >= 4 && kb.length >= 4 && (ka.includes(kb) || kb.includes(ka)) ? 1 : 0;
  return Math.max(hit / Math.min(A.size, Bs.size), sub);
}

function entityOf(store, itemId, roles, types = ['org', 'person']) {
  return store.all(`SELECT e.* FROM item_entities ie JOIN entities e ON e.id=ie.entity_id WHERE ie.item_id=? AND ie.role IN (${roles.map(() => '?').join(',')}) AND e.type IN (${types.map(() => '?').join(',')})`, [itemId, ...roles, ...types]);
}

function mergeEntity(store, fromId, intoId) {
  if (fromId === intoId) return;
  store.run('INSERT OR IGNORE INTO item_entities (item_id, entity_id, role) SELECT item_id, ?, role FROM item_entities WHERE entity_id=?', [intoId, fromId]);
  store.run('UPDATE OR IGNORE entity_aliases SET entity_id=? WHERE entity_id=?', [intoId, fromId]);
  store.entityCache.clear();
}

export function linkMentions(store) {
  const names = store.all("SELECT DISTINCT a.entity_id, a.alias_key FROM entity_aliases a JOIN entities e ON e.id=a.entity_id WHERE a.type IN ('person','org') AND a.alias_key NOT LIKE '@%' AND e.is_me=0");
  const usable = names.filter((n) => n.alias_key.includes(' ') ? n.alias_key.length >= 5 : n.alias_key.length >= 5);
  if (!usable.length) return 0;
  const byKey = new Map(usable.map((n) => [n.alias_key, n.entity_id]));
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^| )(${[...byKey.keys()].sort((a, b) => b.length - a.length).map(esc).join('|')})(?= |$)`, 'g');
  let n = 0;
  for (const it of store.all("SELECT id, title, body_text FROM items WHERE kind IN ('mail','invoice','event','file','reminder')")) {
    const text = ` ${rawTokens(`${it.title}\n${String(it.body_text).slice(0, 8000)}`).join(' ')} `;
    const seen = new Set();
    for (const m of text.matchAll(re)) {
      const id = byKey.get(m[1]);
      if (seen.has(id)) continue;
      seen.add(id);
      store.run('INSERT OR IGNORE INTO item_entities (item_id, entity_id, role) VALUES (?, ?, ?)', [it.id, id, 'mentioned']);
      n++;
    }
  }
  return n;
}

export function linkPayments(store, { tolerance = 0.01, windowBefore = 5, windowAfter = 60 } = {}) {
  const invoices = store.all("SELECT id, occurred_at, amount, currency, title, body_text FROM items WHERE kind='invoice' AND amount IS NOT NULL ORDER BY occurred_at");
  const used = new Set(store.all("SELECT b_item FROM links WHERE kind='payment_of'").map((r) => r.b_item));
  let linked = 0;
  for (const inv of invoices) {
    if (store.one("SELECT 1 AS x FROM links WHERE a_item=? AND kind='payment_of'", [inv.id])) continue;
    const t = Date.parse(inv.occurred_at);
    const tol = Math.max(1, inv.amount * tolerance);
    const cands = store.all("SELECT id, occurred_at, amount, title FROM items WHERE kind='transaction' AND direction='out' AND amount BETWEEN ? AND ? AND occurred_at BETWEEN ? AND ?",
      [inv.amount - tol, inv.amount + tol, new Date(t - windowBefore * DAY).toISOString(), new Date(t + windowAfter * DAY).toISOString()]).filter((c) => !used.has(c.id));
    if (!cands.length) continue;
    const orgs = entityOf(store, inv.id, ['from']);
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
    if (best.score >= 0.7 || (best.sim >= 0.5) || (unique && best.score >= 0.5)) {
      store.link(inv.id, best.c.id, 'payment_of', Number(best.score.toFixed(3)), `amount ${best.c.amount} vs ${inv.amount}, name ${best.sim.toFixed(2)}, ${Math.round((Date.parse(best.c.occurred_at) - t) / DAY)} d`);
      used.add(best.c.id);
      linked++;
      const what = (String(inv.body_text).match(/(?:עבור|for)\s+([^\n.]{3,80})/) || [])[1];
      store.addContext(best.c.id, `${orgs.find((o) => o.type === 'org')?.name || orgs[0]?.name || ''} ${inv.title}${what ? ` ${what}` : ''}`.trim());
      // learn: the merchant name on the card / bank line IS this organisation
      if (best.sim >= 0.5 || best.score >= 0.7) {
        const org = orgs.find((o) => o.type === 'org') || orgs[0];
        const cp = entityOf(store, best.c.id, ['counterparty'], ['org'])[0];
        if (org && cp) mergeEntity(store, cp.id, org.id);
      }
    }
  }
  return linked;
}

// Card / bank lines whose merchant name was learned to be an organisation get
// that organisation's name as context (GAL MAYIM PLUMBING -> גל-מים אינסטלציה).
export function enrichTransactions(store) {
  let n = 0;
  for (const r of store.all("SELECT ie.item_id, e.name FROM item_entities ie JOIN entities e ON e.id=ie.entity_id JOIN items i ON i.id=ie.item_id WHERE i.kind='transaction' AND ie.role='counterparty' AND e.type='org'")) {
    const it = store.one('SELECT title, context FROM items WHERE id=?', [r.item_id]);
    if (r.name && nameKey(r.name) !== nameKey(it.title) && !(it.context || '').includes(r.name)) { store.addContext(r.item_id, r.name); n++; }
  }
  return n;
}

export function linkEvents(store, { windowDays = 21 } = {}) {
  let n = 0;
  const events = store.all("SELECT id, occurred_at FROM items WHERE kind='event'");
  for (const ev of events) {
    const ents = store.all("SELECT ie.entity_id FROM item_entities ie JOIN entities e ON e.id=ie.entity_id WHERE ie.item_id=? AND ie.role IN ('mentioned','attendee') AND e.is_me=0", [ev.id]).map((r) => r.entity_id);
    if (!ents.length) continue;
    const t = Date.parse(ev.occurred_at);
    const rel = store.all(`SELECT DISTINCT i.id FROM items i JOIN item_entities ie ON ie.item_id=i.id WHERE ie.entity_id IN (${ents.join(',')}) AND i.kind IN ('invoice','mail') AND i.occurred_at BETWEEN ? AND ? ORDER BY ABS(julianday(i.occurred_at) - julianday(?)) LIMIT 3`,
      [new Date(t - windowDays * DAY).toISOString(), new Date(t + windowDays * DAY).toISOString(), ev.occurred_at]);
    for (const r of rel) { store.link(r.id, ev.id, 'event_of', 0.6, 'same organisation/person, within window'); n++; }
  }
  return n;
}

export function linkDuplicates(store) {
  const groups = store.all('SELECT body_hash, GROUP_CONCAT(id) AS ids FROM items WHERE body_hash IS NOT NULL GROUP BY body_hash HAVING COUNT(*) > 1');
  let n = 0;
  for (const g of groups) {
    const ids = g.ids.split(',').map(Number).sort((a, b) => a - b);
    for (const id of ids.slice(1)) { store.link(id, ids[0], 'duplicate_of', 1, 'same text'); n++; }
  }
  return n;
}

function firstMatch(text, re) {
  for (const s of sentences(text)) if (re.test(s)) return s;
  return null;
}

// Only the new part of a reply: quoted history ("> ...", "On .. wrote:") is cut.
export function ownText(body) {
  const lines = String(body || '').split('\n');
  const out = [];
  for (const l of lines) {
    if (/^\s*>/.test(l) || /^(On .* wrote:|ב-.* כתב|-----\s*Original Message|---------- Forwarded message)/i.test(l.trim())) break;
    out.push(l);
  }
  return out.join('\n');
}

export function detectCommitments(store, { now = new Date().toISOString(), unansweredDays = 7 } = {}) {
  const me = store.me();
  const counts = { promise_out: 0, promise_in: 0, pay_invoice: 0, unanswered: 0 };
  const later = (threadId, at, dir) => (threadId ? store.all('SELECT id, occurred_at, body_text, meta, direction FROM items WHERE thread_id=? AND occurred_at > ? AND direction=? ORDER BY occurred_at', [threadId, at, dir]) : []);
  const recipient = (id, role) => entityOf(store, id, [role])[0];
  const mails = store.all("SELECT id, occurred_at, title, body_text, thread_id, direction, meta FROM items WHERE source='mail' ORDER BY occurred_at");
  for (const m of mails) {
    const text = ownText(m.body_text);
    if (m.direction === 'out') {
      const s = firstMatch(text, PROMISE_HE) || firstMatch(text, PROMISE_EN);
      if (!s || QUESTION.test(s)) continue;
      const to = recipient(m.id, 'to');
      let status = 'open';
      let closedBy = null;
      for (const f of later(m.thread_id, m.occurred_at, 'out')) {
        const own = ownText(f.body_text);
        const att = JSON.parse(f.meta || '{}').attachments || [];
        if (CANCEL.test(own)) { status = 'cancelled'; closedBy = f.id; break; }
        if (FULFIL.test(own) || att.length) { status = 'done'; closedBy = f.id; break; }
      }
      if (status === 'open') for (const f of later(m.thread_id, m.occurred_at, 'in')) if (CANCEL.test(ownText(f.body_text))) { status = 'cancelled'; closedBy = f.id; break; }
      store.putCommitment({ who: me?.name || 'me', to_whom: to?.name || to?.email || null, what: s.slice(0, 240), due_at: deadline(s, m.occurred_at), status, evidence: [m.id, closedBy].filter(Boolean), rule: 'promise_out', confidence: 0.8, item_id: m.id, closed_by: closedBy });
      counts.promise_out++;
    } else {
      const s = firstMatch(text, PROMISE_IN);
      const from = recipient(m.id, 'from');
      if (s && m.title && !/newsletter|ניוזלטר|מבצע/i.test(m.title)) {
        const f = later(m.thread_id, m.occurred_at, 'in')[0];
        store.putCommitment({ who: from?.name || from?.email || 'sender', to_whom: me?.name || 'me', what: s.slice(0, 240), due_at: deadline(s, m.occurred_at), status: f ? 'done' : 'open', evidence: [m.id, f?.id].filter(Boolean), rule: 'promise_in', confidence: 0.6, item_id: m.id, closed_by: f?.id ?? null });
        counts.promise_in++;
      }
      // a direct question from a person, never answered
      if (from?.type === 'person' && QUESTION.test(text.slice(0, 800))) {
        const reply = later(m.thread_id, m.occurred_at, 'out')[0];
        const age = (Date.parse(now) - Date.parse(m.occurred_at)) / DAY;
        if (reply || age >= unansweredDays) {
          const q = firstMatch(text, QUESTION) || m.title;
          store.putCommitment({ who: me?.name || 'me', to_whom: from.name || from.email, what: `להשיב · reply: ${q.slice(0, 200)}`, due_at: new Date(Date.parse(m.occurred_at) + unansweredDays * DAY).toISOString(), status: reply ? 'done' : 'open', evidence: [m.id, reply?.id].filter(Boolean), rule: 'unanswered', confidence: 0.5, item_id: m.id, closed_by: reply?.id ?? null });
          counts.unanswered++;
        }
      }
    }
  }
  for (const inv of store.all("SELECT id, occurred_at, amount, currency, title, body_text FROM items WHERE kind='invoice'")) {
    const pay = store.one("SELECT b_item FROM links WHERE a_item=? AND kind='payment_of'", [inv.id]);
    const from = recipient(inv.id, 'from');
    const due = deadline(firstMatch(inv.body_text, /עד|due|by|לתשלום/i) || '', inv.occurred_at) || new Date(Date.parse(inv.occurred_at) + 30 * DAY).toISOString();
    // a note in the thread that it was paid another way (cash, cheque) closes it too
    const paidNote = store.one("SELECT id FROM items WHERE thread_id=(SELECT thread_id FROM items WHERE id=?) AND occurred_at > ? AND (body_text LIKE '%שולם במזומן%' OR body_text LIKE '%paid in cash%' OR body_text LIKE '%שולם בצ''ק%')", [inv.id, inv.occurred_at]);
    const closed = pay?.b_item ?? paidNote?.id ?? null;
    store.putCommitment({ who: me?.name || 'me', to_whom: from?.name || from?.email || null, what: `לשלם · pay ${inv.amount} ${inv.currency || ''}: ${inv.title}`.trim(), due_at: due, status: closed ? 'done' : 'open', evidence: [inv.id, closed].filter(Boolean), rule: 'pay_invoice', confidence: pay ? 0.9 : 0.7, item_id: inv.id, closed_by: closed });
    counts.pay_invoice++;
  }
  return counts;
}

export function linkAll(store, opts = {}) {
  return store.tx(() => ({
    mentions: linkMentions(store),
    payments: linkPayments(store, opts),
    enriched: enrichTransactions(store),
    events: linkEvents(store, opts),
    duplicates: linkDuplicates(store),
    commitments: detectCommitments(store, opts),
  }));
}

export { foldHebrew };
