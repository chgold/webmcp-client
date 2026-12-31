// Evaluation runner for the 200 synthetic questions. It does not know any
// storage: the caller supplies a search adapter.
//
//   const adapter = {
//     async search({ query, from, to, limit })   -> [{ key, kind, counterparty? }]
//     async timeline({ person, organisation, topic, from, to, limit })
//                                                -> { events: [{ key, kind, direction, amount, occurred_at }] }
//     async commitments({ person, status, from, to, now, limit })
//                                                -> [{ item: key, status, rule }]
//   }
//
// `key` identifies an item the way the gold answers do: goldKey(record).
import { buildQuestions } from './questions.js';
import { generate, NOW } from './generate.js';

export { buildQuestions, generate, NOW };

// Key of a record in the gold answers: mail = Message-ID, calendar / reminder
// = UID, file = "file:<relative path>", bank / card line = "txn:<date>:<amount>:<title>".
export function goldKey(rec) {
  if (rec.kind === 'file') return `file:${rec.meta?.path}`;
  if (rec.kind === 'transaction') return `txn:${rec.occurred_at.slice(0, 10)}:${Number(rec.amount).toFixed(2)}:${rec.title}`;
  return rec.ref;
}

const pct = (n, d) => (d ? Math.round((1000 * n) / d) / 10 : null);

export async function answer(adapter, q, { now = NOW } = {}) {
  const gold = new Set(q.gold.items || []);
  const a = q.call.args;
  const r = { id: q.id, type: q.type, lang: q.lang };
  const t0 = performance.now();
  if (q.call.tool === 'search' || q.call.tool === 'payments') {
    const hits = await adapter.search({ ...a, limit: 5 });
    r.hit5 = hits.some((h) => gold.has(h.key));
    r.rank = hits.findIndex((h) => gold.has(h.key)) + 1 || null;
    if (q.call.tool === 'payments') {
      // two steps, as a client model would: find the supplier, then sum its lines
      const top = hits.find((h) => h.kind === 'transaction' || h.kind === 'invoice');
      let sum = null;
      if (top?.counterparty) {
        const t = await adapter.timeline({ organisation: top.counterparty, from: a.from, to: a.to, limit: 500 });
        sum = t.events.filter((e) => e.kind === 'transaction' && e.direction === 'out').reduce((x, e) => x + e.amount, 0);
      }
      r.sum = sum == null ? null : Math.round(sum * 100) / 100;
      r.sum_ok = sum != null && Math.abs(sum - q.gold.sum) <= 1.0;
    }
  } else if (q.call.tool === 'timeline') {
    const t = await adapter.timeline({ ...a, limit: 200 });
    const got = t.events.map((e) => e.key);
    const found = [...gold].filter((k) => got.includes(k));
    r.recall = gold.size ? found.length / gold.size : 0;
    const dates = t.events.filter((e) => gold.has(e.key)).map((e) => e.occurred_at);
    r.order_ok = dates.every((d, i) => i === 0 || dates[i - 1] <= d);
    r.precision = got.length ? found.length / got.length : 0;
    const s = await adapter.search({ query: a.topic, limit: 5 });
    r.hit5 = s.some((h) => gold.has(h.key));
  } else if (q.call.tool === 'commitments') {
    const rows = await adapter.commitments({ ...a, now, limit: 500 });
    const c = rows.find((x) => x.item === q.gold.item);
    r.found = Boolean(c);
    r.status_ok = Boolean(c) && c.status === q.gold.status;
    r.got_status = c?.status || null;
    r.gold_status = q.gold.status;
  } else if (q.call.tool === 'unpaid') {
    const rows = (await adapter.commitments({ status: 'open', person: a.person, now, limit: 1000 })).filter((c) => c.rule === 'pay_invoice');
    const got = new Set(rows.map((c) => c.item));
    const tp = [...gold].filter((k) => got.has(k)).length;
    r.precision = got.size ? tp / got.size : 0;
    r.recall = gold.size ? tp / gold.size : 0;
    r.exact = tp === gold.size && got.size === gold.size;
  }
  r.ms = performance.now() - t0;
  return r;
}

export function summarise(results) {
  const by = {};
  for (const r of results) (by[r.type] ||= []).push(r);
  const out = {};
  for (const [type, rs] of Object.entries(by)) {
    const o = { n: rs.length };
    if (rs[0].hit5 !== undefined) o.hit5_pct = pct(rs.filter((r) => r.hit5).length, rs.length);
    if (rs[0].sum_ok !== undefined) o.sum_ok_pct = pct(rs.filter((r) => r.sum_ok).length, rs.length);
    if (rs[0].recall !== undefined) o.recall_pct = pct(rs.reduce((a, r) => a + r.recall, 0), rs.length);
    if (rs[0].precision !== undefined) o.precision_pct = pct(rs.reduce((a, r) => a + r.precision, 0), rs.length);
    if (rs[0].order_ok !== undefined) o.order_ok_pct = pct(rs.filter((r) => r.order_ok).length, rs.length);
    if (rs[0].status_ok !== undefined) { o.found_pct = pct(rs.filter((r) => r.found).length, rs.length); o.status_ok_pct = pct(rs.filter((r) => r.status_ok).length, rs.length); }
    if (rs[0].exact !== undefined) o.exact_pct = pct(rs.filter((r) => r.exact).length, rs.length);
    const ms = rs.map((r) => r.ms).sort((a, b) => a - b);
    o.ms_avg = Math.round((ms.reduce((a, x) => a + x, 0) / ms.length) * 10) / 10;
    out[type] = o;
  }
  const searchable = results.filter((r) => r.hit5 !== undefined);
  out.ALL_search = { n: searchable.length, hit5_pct: pct(searchable.filter((r) => r.hit5).length, searchable.length) };
  for (const lang of ['he', 'en']) {
    const s = searchable.filter((r) => r.lang === lang);
    out[`ALL_search_${lang}`] = { n: s.length, hit5_pct: pct(s.filter((r) => r.hit5).length, s.length) };
  }
  return out;
}

// questions: array from buildQuestions(gold); adapter: see above.
export async function runQuestions({ questions, adapter, now = NOW }) {
  const results = [];
  for (const q of questions) results.push(await answer(adapter, q, { now }));
  return { results, summary: summarise(results) };
}
