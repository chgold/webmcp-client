// End-to-end: generated synthetic dataset -> archive-core importers -> link ->
// the 200 questions through the in-memory reference adapter. The numbers are
// the words-only baseline of the desktop archive (45% top-5); they must not drop.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generate, buildQuestions, runQuestions, NOW } from '../fixtures/eval.js';
import { ReferenceArchive } from '../fixtures/reference-adapter.js';
import { loadSynthetic } from '../fixtures/eval-reference.js';
import { parseMbox, parseCalendar, parseContacts, parseStatement, linkRecords, toIngestItem } from '../src/index.js';

let dir;
let gold;
let records;
let archive;
let questions;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ac-eval-'));
  gold = generate(dir, { seed: 7 });
  records = await loadSynthetic(dir, gold);
  archive = new ReferenceArchive(records, { now: NOW });
  questions = buildQuestions(gold);
});
test.after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

test('dataset: 200 questions, all gold keys exist in the parsed records', () => {
  assert.equal(questions.length, 200);
  assert.ok(records.length > 4900);
  const keys = new Set(records.map((r) => (r.kind === 'file' ? `file:${r.meta.path}` : r.kind === 'transaction' ? `txn:${r.occurred_at.slice(0, 10)}:${r.amount.toFixed(2)}:${r.title}` : r.ref)));
  const missing = questions.flatMap((q) => [...(q.gold.items || []), q.gold.item].filter(Boolean)).filter((k) => !keys.has(k) && !k.includes('invoice-scan.pdf'));
  assert.deepEqual(missing, []);
});

test('the generator is deterministic per seed', () => {
  const d2 = mkdtempSync(join(tmpdir(), 'ac-eval2-'));
  try {
    const g2 = generate(d2, { seed: 7 });
    assert.deepEqual(g2.counts, gold.counts);
    assert.equal(readFileSync(join(d2, 'mail.mbox'), 'utf8'), readFileSync(join(dir, 'mail.mbox'), 'utf8'));
  } finally { rmSync(d2, { recursive: true, force: true }); }
});

test('payment links: every invoice paid by a line is linked to the right line', () => {
  const byRef = new Map(records.map((r) => [r.ref, r]));
  const key = (t) => `txn:${t.occurred_at.slice(0, 10)}:${t.amount.toFixed(2)}:${t.title}`;
  const pay = new Map(archive.linked.links.filter((l) => l.kind === 'payment_of').map((l) => [l.a, key(byRef.get(l.b))]));
  const paid = gold.invoices.filter((i) => i.txn);
  const ok = paid.filter((i) => pay.get(i.msg) === i.txn).length;
  assert.equal(paid.length, 134);
  assert.equal(ok, 134);
  assert.equal(pay.size, 135, 'one extra link: a cash-paid invoice matching a line (known)');
});

test('questions: words-only baseline does not drop (45% search top-5, commitments and unpaid exact)', async () => {
  const { summary } = await runQuestions({ questions, adapter: archive });
  assert.ok(summary.ALL_search.hit5_pct >= 44, `search top-5 ${summary.ALL_search.hit5_pct}`);
  assert.ok(summary.ALL_search_he.hit5_pct >= 68);
  assert.equal(summary.commitment.found_pct, 100);
  assert.equal(summary.commitment.status_ok_pct, 100);
  assert.ok(summary.commitment_in.status_ok_pct >= 80);
  assert.equal(summary.unpaid_all.exact_pct, 100);
  assert.equal(summary.unpaid_supplier.exact_pct, 100);
  assert.equal(summary.story.order_ok_pct, 100);
  assert.ok(summary.payments.hit5_pct >= 43);
});

test('the runner only needs the three adapter functions (a caller-supplied search)', async () => {
  const calls = { search: 0, timeline: 0, commitments: 0 };
  const stub = {
    async search() { calls.search++; return []; },
    async timeline() { calls.timeline++; return { events: [] }; },
    async commitments() { calls.commitments++; return []; },
  };
  const { summary, results } = await runQuestions({ questions, adapter: stub });
  assert.equal(results.length, 200);
  assert.ok(calls.search > 100 && calls.commitments > 50 && calls.timeline > 10);
  assert.equal(summary.ALL_search.hit5_pct, 0);
  assert.equal(summary.commitment.found_pct, 0);
});

test('the committed sample parses and links without errors', async () => {
  const sample = new URL('../fixtures/sample/', import.meta.url).pathname;
  const mail = parseMbox(readFileSync(join(sample, 'mail.mbox')), { me: ['noa.bareket@example.net'] });
  assert.ok(mail.records.length > 300);
  assert.equal(mail.stats.errors, 0);
  const cal = parseCalendar(readFileSync(join(sample, 'calendar.ics')));
  const rem = parseCalendar(readFileSync(join(sample, 'reminders.ics')));
  const con = parseContacts(readFileSync(join(sample, 'contacts.vcf')));
  const card = await parseStatement(readFileSync(join(sample, 'card-2025-q1.csv')), { name: 'card-2025-q1.csv' });
  const bank = await parseStatement(readFileSync(join(sample, 'bank-2025-q1.csv')), { name: 'bank-2025-q1.csv' });
  const all = [...mail.records, ...cal.records, ...rem.records, ...con.records, ...card.records, ...bank.records];
  assert.ok(cal.records.length > 0 && card.records.length > 0 && bank.records.length > 0);
  const r = linkRecords(all, { now: '2025-04-01T00:00:00Z' });
  assert.ok(r.links.some((l) => l.kind === 'payment_of'));
  assert.ok(r.commitments.length > 20);
  for (const rec of all.slice(0, 50)) assert.ok(toIngestItem(rec).source_ref);
  assert.ok(readdirSync(join(sample, 'files')).length > 0);
});
