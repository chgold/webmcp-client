// Personal archive (phase 0): normalisation, importers, linking, commitments,
// search modes, encryption at rest, MCP tools. CI-safe: no network; the
// meaning index uses the deterministic HashEmbedder stand-in (the real model
// runs only in `node personal/archive/eval/run.js <dir> --embedder e5`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'path';
import { readFileSync, writeFileSync, statSync, mkdirSync } from 'fs';
import { sandbox, cleanup } from './personal-helpers.js';
import { openSecretStore } from '../lib/secret-store.js';
import { indexText, queryTerms, foldHebrew } from '../personal/archive/normalize.js';
import { amounts, deadline } from '../personal/archive/extract.js';
import { parseAddressList, parseMessage } from '../personal/archive/mail-parse.js';
import { openArchive, importAll, indexMeaning, HashEmbedder, archiveTools } from '../personal/archive/index.js';
import { importStatement, importMbox } from '../personal/archive/importers.js';
import { generate, NOW } from '../personal/archive/synth/generate.js';
import { buildQuestions } from '../personal/archive/eval/questions.js';
import { resolver } from '../personal/archive/eval/run.js';

const memSecrets = (dir) => openSecretStore({ dir, backend: 'memory' });

test('Hebrew normalisation: niqqud, gershayim, final letters, prefixes', () => {
  assert.equal(foldHebrew('שָׁלוֹם'), 'שלומ');
  assert.equal(foldHebrew('ש"ח דו״ח'), 'שח דוח');
  const idx = indexText('ובחשבונית').split(' ');
  assert.ok(idx.includes('ובחשבונית') && idx.includes('בחשבונית') && idx.includes('חשבונית'));
  const q = queryTerms('כמה שילמתי על החשבונית?');
  assert.deepEqual(q.map((f) => f[0]), ['שילמתי', 'החשבונית']);
  assert.ok(q[1].includes('חשבונית'));
  assert.deepEqual(queryTerms('how much did I pay the plumbers').map((f) => f[0]), ['pay', 'plumbers']);
});

test('amounts and deadlines are parsed in code', () => {
  assert.deepEqual(amounts('סה"כ לתשלום: 1,250.00 ₪ וגם $30').map((a) => [a.value, a.currency]), [[1250, 'ILS'], [30, 'USD']]);
  assert.equal(deadline('נא לשלם עד 15/03/2025.', '2025-03-01T10:00:00Z').slice(0, 10), '2025-03-15');
  assert.equal(deadline("I'll send you the brochure by March 12.", '2025-03-01T10:00:00Z').slice(0, 10), '2025-03-12');
  // Thursday after Monday 2025-03-03
  assert.equal(deadline('אשלח לך את זה עד יום חמישי', '2025-03-03T10:00:00Z').slice(0, 10), '2025-03-06');
});

test('mail parsing: encoded words, quotes in names, base64 body', () => {
  const name = `=?UTF-8?B?${Buffer.from('ליסינג דרכים בע"מ').toString('base64')}?=`;
  const raw = `From: ${name} <billing@x.example>\nTo: a@b.example, "Rowe, Ethan" <e@x.example>\nSubject: =?UTF-8?B?${Buffer.from('חשבונית').toString('base64')}?=\nDate: Mon, 06 Jan 2025 09:00:00 +0000\nContent-Transfer-Encoding: base64\nContent-Type: text/plain; charset=UTF-8\n\n${Buffer.from('שלום עולם').toString('base64')}\n`;
  const m = parseMessage(raw);
  assert.equal(parseAddressList(m.headers.from)[0].name, 'ליסינג דרכים בע"מ');
  assert.deepEqual(parseAddressList(m.headers.to).map((a) => a.email), ['a@b.example', 'e@x.example']);
  assert.equal(m.headers.subject, 'חשבונית');
  assert.equal(m.text, 'שלום עולם');
});

test('statement import: profile detection, quotes inside cells, idempotent', async () => {
  const dir = sandbox('arch-');
  try {
    const st = await openArchive({ dir: join(dir, 'db'), secrets: memSecrets(join(dir, 'db')) });
    const csv = join(dir, 'card.csv');
    writeFileSync(csv, '﻿תאריך עסקה,שם בית העסק,סכום עסקה,מטבע,סכום חיוב\n05/01/2025,הו"ק ליסינג,"2,150.00",₪,"2,150.00"\n06/01/2025,קפה,18.50,₪,18.50\n');
    const r1 = await importStatement(st, csv);
    assert.equal(r1.profile, 'il-card-generic');
    assert.equal(r1.added, 2);
    const r2 = await importStatement(st, csv);
    assert.equal(r2.added, 0);
    assert.equal(r2.skipped, 2);
    const row = st.one("SELECT title, amount, direction FROM items WHERE kind='transaction' ORDER BY occurred_at LIMIT 1");
    assert.deepEqual(row, { title: 'הו"ק ליסינג', amount: 2150, direction: 'out' });
    st.close();
  } finally {
    cleanup(dir);
  }
});

test('synthetic archive end to end (hash embedder): links, commitments, search, tools, encryption', async () => {
  const dir = sandbox('arch-');
  try {
    const gold = generate(join(dir, 'synth'), { seed: 3 });
    assert.ok(gold.counts.mails > 2500 && gold.counts.transactions > 1000 && gold.counts.events > 250 && gold.counts.files >= 190);
    const before = readFileSync(join(dir, 'synth', 'mail.mbox'));
    const dbDir = join(dir, 'db');
    const secrets = memSecrets(dbDir);
    const st = await openArchive({ dir: dbDir, secrets });
    const srcs = ['contacts.vcf', 'mail.mbox', 'calendar.ics', 'reminders.ics', 'card-2025.csv', 'card-2026.csv', 'bank-2025.csv', 'bank-2026.xlsx', 'files'].map((f) => join(dir, 'synth', f));
    const r = await importAll(st, srcs, { me: [gold.me.email], now: NOW });
    assert.ok(readFileSync(join(dir, 'synth', 'mail.mbox')).equals(before), 'the source is never changed');
    const mbox = r.results.find((x) => x.kind === 'mbox');
    assert.ok(mbox.skipped >= 25, 'exported-twice mails are stored once');
    const ids = resolver(st);
    // every invoice paid by a card / bank line is linked to exactly that line
    const paid = gold.invoices.filter((i) => i.txn);
    const links = new Map(st.all("SELECT a_item, b_item FROM links WHERE kind='payment_of'").map((l) => [l.a_item, l.b_item]));
    const ok = paid.filter((i) => ids(i.txn).includes(links.get(ids(i.msg)[0]))).length;
    assert.ok(ok / paid.length >= 0.95, `payment links ${ok}/${paid.length}`);
    // unpaid invoices = open pay_invoice commitments
    const open = new Set(st.commitments({ status: 'open', now: NOW, limit: 1000 }).filter((c) => c.rule === 'pay_invoice').map((c) => c.item_id));
    assert.deepEqual([...open].sort(), gold.unpaid.flatMap(ids).sort());
    // promises I made: status (done / open / cancelled) from the thread
    const outs = gold.promises.filter((p) => !p.inbound);
    const rows = new Map(st.commitments({ now: NOW, limit: 5000 }).filter((c) => c.rule === 'promise_out').map((c) => [c.item_id, c.status]));
    const right = outs.filter((p) => rows.get(ids(p.msg)[0]) === p.status).length;
    assert.ok(right / outs.length >= 0.9, `promise status ${right}/${outs.length}`);
    // words search finds the arnona appeal; time filter applies
    const s = await st.search({ query: 'השגה על הארנונה', limit: 5, mode: 'words' });
    assert.ok(s.hits.some((h) => h.title.includes('השגה')));
    assert.ok(s.hits.every((h) => h.source && h.date && 'snippet' in h));
    const s2 = await st.search({ query: 'השגה על הארנונה', from: '2026-01-01', to: '2026-12-31', mode: 'words' });
    assert.ok(s2.hits.every((h) => h.date >= '2026-01-01'));
    // meaning index (stand-in model) and hybrid mode run
    const emb = new HashEmbedder();
    const e = await indexMeaning(st, emb);
    assert.equal(e.embedded, st.stats().items);
    const h = await st.search({ query: 'הסכם ליסינג', mode: 'hybrid', embedder: emb, limit: 5 });
    assert.equal(h.mode, 'hybrid');
    assert.ok(h.hits.length === 5);
    // timeline of an organisation sums its lines
    const t = await st.timeline({ organisation: 'רשת-נט תקשורת', from: '2025-01-01', to: '2025-12-31' });
    assert.ok(t.events.length > 10 && t.transaction_sum.ILS > 1000);
    st.save();
    const count = st.stats().items;
    // encrypted at rest: no plain text from the archive in the file
    const blob = readFileSync(join(dbDir, 'archive.db.enc'));
    assert.ok(!blob.includes(Buffer.from('ארנונה')) && !blob.includes(Buffer.from('SQLite format')));
    st.close();
    // reopen with the same key: everything is there; wrong key: refused
    const st2 = await openArchive({ dir: dbDir, secrets });
    assert.equal(st2.stats().items, count);
    st2.close();
    await assert.rejects(openArchive({ dir: dbDir, secrets: memSecrets(join(dir, 'other')) }), /key is missing/);
    // eval questions: 200, every gold item resolves
    const st3 = await openArchive({ dir: dbDir, secrets });
    const qs = buildQuestions(gold);
    assert.equal(qs.length, 200);
    const ids3 = resolver(st3);
    assert.equal(qs.flatMap((q) => [...(q.gold.items || []), q.gold.item].filter(Boolean)).filter((k) => !ids3(k).length).length, 0);
    // MCP tools: read-only, results wrapped as untrusted data
    const tools = archiveTools();
    assert.deepEqual(tools.map((x) => x.name), ['local_archive_search', 'local_archive_timeline', 'local_archive_commitments', 'local_archive_item', 'local_archive_stats']);
    assert.ok(tools.every((x) => x.write === false));
    const ctx = { dir: dbDir, secrets, _archive: st3, _archiveEmbedder: null };
    const out = await tools[0].run({ query: 'ארנונה', limit: 3 }, ctx);
    assert.ok(out.hits[0].title.startsWith('<untrusted source="archive:'));
    const item = await tools[3].run({ id: out.hits[0].id }, ctx);
    assert.ok(item._content.startsWith('<untrusted'));
    const com = await tools[2].run({ status: 'open' }, ctx);
    assert.ok(com._count > 0);
    st3.close();
  } finally {
    cleanup(dir);
  }
});

test('archive tools appear only when an archive exists', async () => {
  const dir = sandbox('arch-');
  try {
    const { openContext } = await import('../personal/server.js');
    const secrets = memSecrets(dir);
    const ctx = await openContext({ dir, secrets });
    assert.ok(![...ctx.tools.keys()].some((n) => n.startsWith('local_archive_')));
    ctx.close();
    const st = await openArchive({ dir, secrets });
    st.save();
    st.close();
    const ctx2 = await openContext({ dir, secrets });
    assert.ok(ctx2.tools.has('local_archive_search'));
    const r = await ctx2.call('local_archive_stats', {});
    assert.equal(r.ok, true);
    assert.equal(r.data.items, 0);
    ctx2.close();
  } finally {
    cleanup(dir);
  }
});

test('mbox import never throws on a broken message and counts it', async () => {
  const dir = sandbox('arch-');
  try {
    const st = await openArchive({ dir: join(dir, 'db'), secrets: memSecrets(join(dir, 'db')) });
    const p = join(dir, 'x.mbox');
    writeFileSync(p, 'From a Mon Jan  6 09:00:00 2025\nSubject: no from\n\nbody\n\nFrom b Mon Jan  6 09:00:00 2025\nFrom: A <a@x.example>\nDate: Mon, 06 Jan 2025 09:00:00 +0000\nSubject: ok\n\nfine\n');
    const r = importMbox(st, p, { me: [] });
    assert.deepEqual([r.read, r.added, r.errors], [2, 1, 1]);
    st.close();
  } finally {
    cleanup(dir);
  }
});
