// Evaluation over the synthetic archive: words only vs hybrid (words + meaning).
//   node personal/archive/eval/run.js <work-dir> [--embedder e5|hash] [--seed 7] [--out report.json]
// Builds the dataset, imports it into a fresh encrypted archive (in-memory
// key), embeds every item, then asks the 200 questions in both modes.
import { rmSync, writeFileSync, statSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { generate, NOW } from '../synth/generate.js';
import { buildQuestions } from './questions.js';
import { openArchive, importAll, indexMeaning, E5Embedder, HashEmbedder } from '../index.js';
import { openSecretStore } from '../../../lib/secret-store.js';

const SOURCES = ['contacts.vcf', 'mail.mbox', 'calendar.ics', 'reminders.ics', 'card-2025.csv', 'card-2026.csv', 'bank-2025.csv', 'bank-2026.xlsx', 'files'];

export function resolver(store) {
  const mail = new Map(store.all("SELECT id, source_ref FROM items WHERE source='mail'").map((r) => [r.source_ref, r.id]));
  const cal = new Map(store.all("SELECT id, source_ref FROM items WHERE source IN ('calendar','reminders')").map((r) => [r.source_ref, r.id]));
  const files = new Map(store.all("SELECT id, meta FROM items WHERE source='files'").map((r) => [JSON.parse(r.meta).path, r.id]));
  const tx = new Map();
  for (const r of store.all("SELECT id, occurred_at, amount, title FROM items WHERE kind='transaction'")) {
    const k = `txn:${r.occurred_at.slice(0, 10)}:${r.amount.toFixed(2)}:${r.title}`;
    if (!tx.has(k)) tx.set(k, []);
    tx.get(k).push(r.id);
  }
  return (key) => {
    if (key.startsWith('file:')) return [files.get(key.slice(5))].filter(Boolean);
    if (key.startsWith('txn:')) return tx.get(key) || [];
    if (key.startsWith('<')) return [mail.get(key)].filter(Boolean);
    return [cal.get(key)].filter(Boolean);
  };
}

function pct(n, d) { return d ? Math.round((1000 * n) / d) / 10 : null; }

export async function answer(store, q, embedder, mode, ids) {
  const goldIds = new Set((q.gold.items || []).flatMap(ids));
  const a = q.call.args;
  const r = { id: q.id, type: q.type, lang: q.lang, mode };
  const t0 = performance.now();
  if (q.call.tool === 'search' || q.call.tool === 'payments') {
    const s = await store.search({ ...a, limit: 5, mode, embedder });
    r.hit5 = s.hits.some((h) => goldIds.has(h.id));
    r.rank = s.hits.findIndex((h) => goldIds.has(h.id)) + 1 || null;
    if (q.call.tool === 'payments') {
      // two steps, as a client model would: find the supplier, then sum its lines
      const top = s.hits.find((h) => h.kind === 'transaction' || h.kind === 'invoice');
      let sum = null;
      if (top) {
        const ent = store.one("SELECT e.name FROM item_entities ie JOIN entities e ON e.id=ie.entity_id WHERE ie.item_id=? AND ie.role IN ('counterparty','from') AND e.type IN ('org','person') AND e.is_me=0 LIMIT 1", [top.id]);
        if (ent) {
          const t = await store.timeline({ organisation: ent.name, from: a.from, to: a.to, limit: 500, mode, embedder });
          sum = t.events.filter((e) => e.kind === 'transaction' && e.direction === 'out').reduce((x, e) => x + e.amount, 0);
        }
      }
      r.sum = sum == null ? null : Math.round(sum * 100) / 100;
      r.sum_ok = sum != null && Math.abs(sum - q.gold.sum) <= 1.0;
    }
  } else if (q.call.tool === 'timeline') {
    const t = await store.timeline({ ...a, mode, embedder, limit: 200 });
    const got = t.events.map((e) => e.id);
    const found = [...goldIds].filter((id) => got.includes(id));
    r.recall = goldIds.size ? found.length / goldIds.size : 0;
    const order = got.filter((id) => goldIds.has(id));
    const dates = order.map((id) => t.events.find((e) => e.id === id).occurred_at);
    r.order_ok = dates.every((d, i) => i === 0 || dates[i - 1] <= d);
    r.precision = got.length ? found.length / got.length : 0;
    const s = await store.search({ query: a.topic, limit: 5, mode, embedder });
    r.hit5 = s.hits.some((h) => goldIds.has(h.id));
  } else if (q.call.tool === 'commitments') {
    const item = ids(q.gold.item)[0];
    const rows = store.commitments({ ...a, now: NOW, limit: 500 });
    const c = rows.find((x) => x.item_id === item);
    r.found = Boolean(c);
    r.status_ok = Boolean(c) && c.status === q.gold.status;
    r.got_status = c?.status || null;
    r.gold_status = q.gold.status;
  } else if (q.call.tool === 'unpaid') {
    const rows = store.commitments({ status: 'open', person: a.person, now: NOW, limit: 1000 }).filter((c) => c.rule === 'pay_invoice');
    const got = new Set(rows.map((c) => c.item_id));
    const tp = [...goldIds].filter((id) => got.has(id)).length;
    r.precision = got.size ? tp / got.size : 0;
    r.recall = goldIds.size ? tp / goldIds.size : 0;
    r.exact = tp === goldIds.size && got.size === goldIds.size;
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
    o.ms_p95 = Math.round(ms[Math.floor(ms.length * 0.95)] * 10) / 10;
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

export async function runEval({ work, embedderKind = 'hash', seed = 7, log = console.error }) {
  rmSync(join(work, 'db'), { recursive: true, force: true });
  const gold = generate(join(work, 'synth'), { seed });
  const questions = buildQuestions(gold);
  const secrets = openSecretStore({ dir: join(work, 'db'), backend: 'memory' });
  const store = await openArchive({ dir: join(work, 'db'), secrets });
  let t0 = performance.now();
  const imp = await importAll(store, SOURCES.map((f) => join(work, 'synth', f)), { me: [gold.me.email], now: NOW });
  const importMs = performance.now() - t0;
  const sizeWords = store.fileSize();
  const embedder = embedderKind === 'e5' ? new E5Embedder({ threads: 2, cacheDir: process.env.GOLDNAT_MODEL_CACHE || null }) : new HashEmbedder();
  t0 = performance.now();
  const emb = await indexMeaning(store, embedder, { onProgress: (n, t) => { if (n % 640 === 0 || n === t) log(`embedded ${n}/${t}`); } });
  const embedMs = performance.now() - t0;
  store.save();
  const sizeAll = store.fileSize();
  const ids = resolver(store);
  const missing = questions.flatMap((q) => [...(q.gold.items || []), q.gold.item].filter(Boolean)).filter((k) => !ids(k).length);
  const results = { words: [], hybrid: [] };
  results.meaning = [];
  for (const q of questions) {
    results.words.push(await answer(store, q, null, 'words', ids));
    results.hybrid.push(await answer(store, q, embedder, 'hybrid', ids));
    results.meaning.push(await answer(store, q, embedder, 'vector', ids));
  }
  const stats = store.stats();
  const pay = gold.invoices.filter((i) => i.txn);
  const payIds = new Map(store.all("SELECT a_item, b_item FROM links WHERE kind='payment_of'").map((l) => [l.a_item, l.b_item]));
  const payOk = pay.filter((i) => ids(i.txn).includes(payIds.get(ids(i.msg)[0]))).length;
  const wrongLinks = [...payIds.keys()].filter((inv) => !pay.some((i) => ids(i.msg)[0] === inv)).length;
  const report = {
    dataset: gold.counts, items: stats.items, questions: questions.length, missing_gold: missing.length,
    embedder: embedder.id, import_ms: Math.round(importMs), embed_ms: Math.round(embedMs), embedded: emb.embedded,
    embed_items_per_s: Math.round((emb.embedded / embedMs) * 1000 * 10) / 10,
    size_bytes_words_only: sizeWords, size_bytes_with_vectors: sizeAll,
    size_per_10k_items_mb: { words_only: Math.round((sizeWords / stats.items) * 10000 / 1e5) / 10, with_vectors: Math.round((sizeAll / stats.items) * 10000 / 1e5) / 10 },
    payment_links: { invoices_paid_by_line: pay.length, linked_correctly: payOk, links_on_unpaid_or_cash: wrongLinks },
    links: imp.links,
    words: summarise(results.words), hybrid: summarise(results.hybrid), meaning_only: summarise(results.meaning),
    misses_hybrid: results.hybrid.filter((r) => r.hit5 === false || r.status_ok === false).map((r) => ({ id: r.id, type: r.type, ...(r.got_status ? { got: r.got_status, want: r.gold_status } : {}), text: questions.find((q) => q.id === r.id).text })).slice(0, 40),
  };
  store.close();
  return { report, results };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const work = process.argv[2];
  const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
  const { report, results } = await runEval({ work, embedderKind: arg('--embedder', 'hash'), seed: Number(arg('--seed', 7)) });
  const out = arg('--out', join(work, `eval-${report.embedder.replace(/[^\w.-]+/g, '_')}.json`));
  writeFileSync(out, JSON.stringify({ report, results }, null, 1));
  console.log(JSON.stringify(report, null, 1));
  console.error(`written ${out} (${statSync(out).size} bytes)`);
}
