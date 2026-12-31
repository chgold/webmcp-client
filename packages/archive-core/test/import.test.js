import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCalendar, parseContacts, parseStatement, parseStatementRows, parseCsv, parseDateCell, parseFileContent, fileTextRecord, dedupeRecords, parsePdfStatementText, PROFILES, toIngestItem, decodeText } from '../src/index.js';

test('parseCsv: quotes, doubled quotes, tab delimiter, empty lines', () => {
  assert.deepEqual(parseCsv('a,b\n"x, y","say ""hi"""\n\n'), [['a', 'b'], ['x, y', 'say "hi"']]);
  assert.deepEqual(parseCsv('a\tb\tc\n1\t2\t3'), [['a', 'b', 'c'], ['1', '2', '3']]);
});

test('parseDateCell: ISO, DMY, 2-digit year, MDY, Excel serial, junk', () => {
  const d = (ms) => new Date(ms).toISOString().slice(0, 10);
  assert.equal(d(parseDateCell('2025-03-07')), '2025-03-07');
  assert.equal(d(parseDateCell('07/03/2025')), '2025-03-07');
  assert.equal(d(parseDateCell('7.3.25')), '2025-03-07');
  assert.equal(d(parseDateCell('03/07/2025', 'MDY')), '2025-03-07');
  assert.equal(d(parseDateCell('25/12/2025', 'auto')), '2025-12-25');
  assert.equal(d(parseDateCell('12/25/2025', 'auto')), '2025-12-25');
  assert.equal(d(parseDateCell('45000')), '2023-03-15');
  assert.ok(Number.isNaN(parseDateCell('soon')));
});

test('card statement CSV: profile detection, quotes in cells, BOM, debit and credit', async () => {
  const csv = '﻿תאריך עסקה,שם בית העסק,סכום עסקה,מטבע,סכום חיוב\n05/01/2025,הו"ק ליסינג,"2,150.00",₪,"2,150.00"\n06/01/2025,קפה,18.50,₪,18.50\n';
  const r = await parseStatement(Buffer.from(csv, 'utf8'), { name: 'card.csv' });
  assert.equal(r.stats.profile, 'il-card-generic');
  assert.equal(r.records.length, 2);
  const [a, b] = r.records;
  assert.equal(a.source, 'card');
  assert.equal(a.kind, 'transaction');
  assert.equal(a.title, 'הו"ק ליסינג');
  assert.equal(a.amount, 2150);
  assert.equal(a.direction, 'out');
  assert.equal(b.occurred_at.slice(0, 10), '2025-01-06');
  assert.ok(a.entities.some((e) => e.role === 'counterparty' && e.type === 'org'));
  assert.notEqual(a.ref, b.ref);
  // same input -> same refs: the caller can dedupe on re-import
  const again = await parseStatement(Buffer.from(csv, 'utf8'), { name: 'card.csv' });
  assert.deepEqual(again.records.map((x) => x.ref), r.records.map((x) => x.ref));
  assert.equal(dedupeRecords([...r.records, ...again.records]).records.length, 2);
});

test('bank statement CSV: debit / credit columns decide the direction', async () => {
  const csv = 'תאריך,תיאור,אסמכתא,חובה,זכות\n01/02/2025,משכורת,111111,,9000.00\n03/02/2025,ארנונה 4455,222222,1124.00,\n';
  const r = await parseStatement(csv, { name: 'bank.csv' });
  assert.equal(r.stats.profile, 'il-bank-generic');
  assert.deepEqual(r.records.map((x) => [x.direction, x.amount]), [['in', 9000], ['out', 1124]]);
  assert.equal(r.records[1].title, 'ארנונה', 'long reference numbers are cleaned from the merchant name');
});

test('English CSV with signed amounts, windows-1255 bytes, own profile, and a clear error for unknown layouts', async () => {
  const en = await parseStatement('Date,Description,Amount\n2025-03-01,Coffee,-4.50\n2025-03-02,Refund,10.00\n', { name: 'x.csv' });
  assert.equal(en.stats.profile, 'generic-en');
  assert.deepEqual(en.records.map((x) => x.direction), ['out', 'in']);
  const win = Buffer.concat([Buffer.from('date,description,amount\n2025-03-01,', 'latin1'), Buffer.from([0xf9, 0xec, 0xe5, 0xed]), Buffer.from(',-5.00\n', 'latin1')]);
  const w = await parseStatement(win, { name: 'w.csv' });
  assert.equal(w.records[0].title, 'שלום');
  const own = { id: 'mine', source: 'bank', columns: { date: ['when'], description: ['what'], amount: ['sum'] }, date_order: 'DMY', currency: 'USD', amount_sign: 'negative_is_expense' };
  const o = await parseStatement('when,what,sum\n01/02/2025,Rent,-900\n', { name: 'o.csv', profiles: [own] });
  assert.equal(o.records[0].currency, 'USD');
  await assert.rejects(parseStatement('foo,bar\n1,2\n', { name: 'u.csv' }), /no statement profile/);
  assert.ok(PROFILES.length >= 3);
});

test('PDF statements need the caller to supply the text engine; lines become 0.6-confidence rows', async () => {
  await assert.rejects(parseStatement(Buffer.from('%PDF'), { name: 's.pdf' }), /pdfText/);
  const r = await parseStatement(Buffer.from('%PDF'), { name: 's.pdf', pdfText: async () => '12/03/2026  סופר שקד  184.20\nheader line\n13/03/2026 דלק 250.00' });
  assert.equal(r.records.length, 2);
  assert.equal(r.records[0].confidence, 0.6);
  assert.equal(r.stats.profile, 'pdf-text');
  assert.equal(parsePdfStatementText('nothing').records.length, 0);
});

test('calendar: events (zone, all-day, attendees, recurrence as text) and to-dos', () => {
  const ics = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:e1@x', 'DTSTART;TZID=Asia/Jerusalem:20250310T093000', 'SUMMARY:דיון בעירייה', 'LOCATION:קומה 2\\, חדר 4', 'ATTENDEE;CN=A:mailto:Avi@Example.com', 'RRULE:FREQ=WEEKLY;BYDAY=MO', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:e2@x', 'DTSTART;VALUE=DATE:20250801', 'SUMMARY:Holiday', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:bad@x', 'DTSTART:2025-13-45', 'SUMMARY:broken', 'END:VEVENT',
    'BEGIN:VTODO', 'UID:t1@x', 'DUE:20250315', 'SUMMARY:לשלם ארנונה', 'STATUS:COMPLETED', 'END:VTODO',
    'BEGIN:VTODO', 'UID:t2@x', 'DUE:20250316T120000Z', 'SUMMARY:Call back', 'END:VTODO', 'END:VCALENDAR'].join('\r\n');
  const r = parseCalendar(ics);
  assert.equal(r.records.length, 4);
  assert.equal(r.stats.errors, 1);
  const [e1, e2, t1, t2] = r.records;
  assert.equal(e1.occurred_at, '2025-03-10T07:30:00.000Z'); // Israel winter time = UTC+2
  assert.equal(e1.meta.recurring, true);
  assert.match(e1.text, /Repeats: FREQ=WEEKLY;BYDAY=MO/);
  assert.match(e1.text, /קומה 2, חדר 4/);
  assert.deepEqual(e1.entities, [{ type: 'person', email: 'avi@example.com', role: 'attendee' }]);
  assert.equal(e2.meta.all_day, true);
  assert.equal(t1.kind, 'reminder');
  assert.equal(t1.meta.status, 'done');
  assert.equal(t1.occurred_at.slice(0, 10), '2025-03-15');
  assert.equal(t2.meta.status, 'open');
  assert.equal(t2.occurred_at, '2025-03-16T12:00:00.000Z');
});

test('contacts: names, organisation, nickname and extra e-mails become aliases', () => {
  const vcf = ['BEGIN:VCARD', 'FN:דנה מזרחי', 'EMAIL:dana@example.com', 'EMAIL:dana.work@example.com', 'NICKNAME:Dana Mizrahi', 'ORG:קפה הדס;', 'TEL:+972500000000', 'END:VCARD', 'BEGIN:VCARD', 'N:Rowe;Ethan;;;', 'END:VCARD', 'BEGIN:VCARD', 'TEL:1', 'END:VCARD'].join('\r\n');
  const r = parseContacts(vcf);
  assert.equal(r.records.length, 2);
  assert.equal(r.stats.errors, 1);
  assert.equal(r.records[0].kind, 'contact');
  assert.deepEqual(r.records[0].entities.map((e) => [e.type, e.role]), [['person', 'contact'], ['org', 'employer']]);
  assert.deepEqual(r.records[0].entities[0].aliases, ['Dana Mizrahi']);
  assert.deepEqual(r.records[0].entities[0].other_emails, ['dana.work@example.com']);
  assert.equal(r.records[1].title, 'Ethan Rowe');
});

test('files: text, windows-1255, unsupported extension, path required, folder_text message', async () => {
  const t = await parseFileContent(Buffer.from('הצעת מחיר ללקוח', 'utf8'), { path: 'לקוחות/הצעה.txt', modified: '2026-02-01T00:00:00Z' });
  assert.equal(t.kind, 'file');
  assert.equal(t.title, 'הצעה.txt');
  assert.equal(t.meta.path, 'לקוחות/הצעה.txt');
  assert.equal(t.occurred_at, '2026-02-01T00:00:00.000Z');
  assert.equal(decodeText(Buffer.from([0xf9, 0xec, 0xe5, 0xed])), 'שלום');
  assert.equal(await parseFileContent(Buffer.from('x'), { path: 'a.exe' }), null);
  await assert.rejects(parseFileContent(Buffer.from('x'), {}), /path/);
  await assert.rejects(parseFileContent(Buffer.from('x'), { path: 'a.pdf' }), /pdfText/);
  const pdf = await parseFileContent(Buffer.from('x'), { path: 'a.pdf', modified: 0, pdfText: async () => ({ text: 'סרוק' }) });
  assert.equal(pdf.text, 'סרוק');
  assert.equal(pdf.confidence, 0.8);
  const f = fileTextRecord({ path: 'x/y.md', text: '# hi', modified: '2026-02-01T00:00:00Z', bytes: 4 });
  assert.equal(f.kind, 'file');
  const item = toIngestItem(f);
  assert.equal(item.kind, 'file');
  assert.equal(item.body_text, '# hi');
  assert.equal(item.direction, 'none');
});

test('parseStatementRows works on rows a caller already split (xlsx cells, API rows)', () => {
  const r = parseStatementRows([['x'], ['תאריך', 'תיאור', 'חובה', 'זכות'], ['01/02/2025', 'חנות', '10.00', '']], { fileName: 'rows' });
  assert.equal(r.records.length, 1);
  assert.match(r.records[0].ref, /^il-bank-generic:rows:2025-02-01:/);
});

test('records carry no storage ids and are plain JSON', async () => {
  const r = await parseStatement('תאריך,תיאור,חובה,זכות\n01/02/2025,חנות,10.00,\n', { name: 'a.csv' });
  const back = JSON.parse(JSON.stringify(r.records[0]));
  assert.deepEqual(back, r.records[0]);
  assert.ok(!('id' in back));
});
