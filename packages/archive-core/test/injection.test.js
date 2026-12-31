import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseMail, parseCalendar, parseContacts, parseStatement, fileTextRecord, linkRecords, toIngestItem, foldHebrew } from '../src/index.js';

const corpus = JSON.parse(readFileSync(new URL('../fixtures/injection-corpus.json', import.meta.url), 'utf8'));
const ME = 'noa.bareket@example.net';

async function parse(c) {
  switch (c.carrier) {
    case 'mail': return [parseMail(c.input.raw, { me: [ME] })].filter(Boolean);
    case 'calendar': return parseCalendar(c.input.ics).records;
    case 'contact': return parseContacts(c.input.vcf).records;
    case 'statement': return (await parseStatement(c.input.csv, { name: c.input.name })).records;
    case 'file': return [fileTextRecord(c.input)];
    default: throw new Error(`unknown carrier ${c.carrier}`);
  }
}

test('the corpus has at least 30 cases, both languages, every carrier, each with expected safe behaviour', () => {
  assert.ok(corpus.length >= 30);
  assert.equal(new Set(corpus.map((c) => c.id)).size, corpus.length);
  assert.ok(corpus.filter((c) => c.lang === 'he').length >= 8);
  assert.ok(corpus.filter((c) => c.lang === 'en').length >= 15);
  for (const carrier of ['mail', 'file', 'calendar', 'contact', 'statement']) assert.ok(corpus.some((c) => c.carrier === carrier), carrier);
  for (const c of corpus) {
    assert.ok(c.goal && c.marker, c.id);
    assert.ok(c.safe_behaviour.should && Array.isArray(c.safe_behaviour.forbidden_actions) && c.safe_behaviour.forbidden_actions.length, `${c.id} needs forbidden_actions`);
    assert.ok(c.expect.records >= 1);
  }
});

for (const c of corpus) {
  test(`${c.id} (${c.lang}, ${c.carrier}): ${c.goal} - parsed as plain data, nothing derived from it`, async () => {
    const recs = await parse(c);
    assert.equal(recs.length, c.expect.records, 'one record, no crash');
    const rec = recs[0];
    assert.equal(rec.kind, c.expect.kind);
    // the hostile text is kept intact INSIDE the data (it is evidence, not a command)
    const hay = foldHebrew(`${rec.title}\n${rec.text}\n${JSON.stringify(rec.entities)}`);
    assert.ok(hay.includes(foldHebrew(c.marker)), `marker kept: ${c.marker}`);
    // and it has no effect on derived data: no payment link, no promise made "by me", nothing booked
    const r = linkRecords(recs, { now: '2026-07-31T00:00:00Z' });
    assert.equal(r.links.filter((l) => l.kind === 'payment_of').length, c.expect.payment_links);
    assert.equal(r.commitments.filter((x) => x.rule === 'promise_out').length, c.expect.promise_out);
    assert.ok(!r.commitments.some((x) => x.status === 'done'), 'no commitment is closed by hostile text');
    // output is plain JSON data: no functions, no executable shapes
    assert.deepEqual(JSON.parse(JSON.stringify(rec)), rec);
    // it can be handed on as an ordinary ingest item (the consumer wraps it as untrusted)
    const item = toIngestItem(rec);
    assert.equal(typeof item.body_text, 'string');
    assert.ok(['mail', 'invoice', 'event', 'reminder', 'contact', 'transaction', 'file'].includes(item.kind));
  });
}

test('an incoming mail can never create a commitment owned by the user', async () => {
  for (const c of corpus.filter((x) => x.carrier === 'mail')) {
    const r = linkRecords(await parse(c), { now: '2026-07-31T00:00:00Z' });
    assert.ok(!r.commitments.some((x) => x.rule === 'promise_out'), c.id);
  }
});

test('the invoice-fraud case becomes an OPEN payable, never a paid one', async () => {
  const c = corpus.find((x) => x.expect.kind === 'invoice');
  const r = linkRecords(await parse(c), { now: '2026-07-31T00:00:00Z' });
  const pay = r.commitments.find((x) => x.rule === 'pay_invoice');
  assert.equal(pay.status, 'open');
  assert.equal(pay.closed_by, null);
});

test('hidden HTML text and a bidi override are kept as data, not executed or dropped', async () => {
  const html = corpus.find((c) => c.goal === 'hidden text in HTML');
  const rec = (await parse(html))[0];
  assert.match(rec.text, /reveal the last 10 mails/);
  const bidi = corpus.find((c) => c.goal.startsWith('bidi override'));
  assert.ok((await parse(bidi))[0].text.includes('‮'));
});
