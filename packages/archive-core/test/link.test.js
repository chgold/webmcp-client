import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkRecords, parseMail, parseStatement, parseCalendar, parseContacts, nameSimilarity, ownText, EntityIndex } from '../src/index.js';

const ME = 'noa@example.net';
const b64 = (s) => `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`;
let n = 0;
const mail = ({ from, to = ME, subject, body, date, id = `<t${++n}@x>`, irt, att }) => {
  const head = [`From: ${from}`, `To: ${to}`, `Subject: ${/^[\x20-\x7e]*$/.test(subject) ? subject : b64(subject)}`, `Date: ${new Date(date).toUTCString().replace('GMT', '+0000')}`, `Message-ID: ${id}`];
  if (irt) head.push(`In-Reply-To: ${irt}`, `References: ${irt}`);
  if (att) return parseMail([...head, 'Content-Type: multipart/mixed; boundary="B"', '', '--B', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', Buffer.from(body).toString('base64'), '--B', `Content-Type: application/pdf; name="${att}"`, `Content-Disposition: attachment; filename="${att}"`, '', 'AAAA', '--B--', ''].join('\n'), { me: [ME] });
  return parseMail([...head, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', Buffer.from(body).toString('base64'), ''].join('\n'), { me: [ME] });
};
const plumber = `${b64('גל-מים אינסטלציה')} <office@galmayim.example>`;
const NOW = '2025-06-30T12:00:00Z';

async function lines(csv) { return (await parseStatement(csv, { name: 'c.csv' })).records; }

test('invoice <-> card line: linked by amount, date window and name; card line learns the organisation', async () => {
  const inv = mail({ from: plumber, subject: 'חשבונית מס 10201', body: 'שלום,\nמצורפת חשבונית עבור תיקון נזילה במטבח.\nסה"כ לתשלום: 640.00 ₪\nנא לשלם עד 20/03/2025.', date: '2025-03-06T08:00:00Z' });
  const other = mail({ from: plumber, subject: 'חשבונית מס 10202', body: 'מצורפת חשבונית עבור ברז.\nסה"כ לתשלום: 310.00 ₪', date: '2025-03-07T08:00:00Z' });
  const tx = await lines('תאריך עסקה,שם בית העסק,סכום עסקה,מטבע,סכום חיוב\n12/03/2025,GAL MAYIM PLUMBING,640.00,₪,640.00\n13/03/2025,SUPER SHAKED,640.00,₪,640.00\n');
  const r = linkRecords([inv, other, ...tx], { now: NOW });
  const pay = r.links.filter((l) => l.kind === 'payment_of');
  assert.equal(pay.length, 1);
  assert.equal(pay[0].a, inv.ref);
  assert.equal(pay[0].b, tx[0].ref, 'the line with the matching merchant name wins over the other 640 line');
  assert.ok(pay[0].score >= 0.7);
  assert.match(r.context[tx[0].ref], /גל-מים אינסטלציה/);
  assert.match(r.context[tx[0].ref], /תיקון נזילה במטבח/);
  // the unpaid one stays an open commitment, the paid one is done
  const c = Object.fromEntries(r.commitments.filter((x) => x.rule === 'pay_invoice').map((x) => [x.item, x]));
  assert.equal(c[inv.ref].status, 'done');
  assert.equal(c[inv.ref].closed_by, tx[0].ref);
  assert.equal(c[other.ref].status, 'open');
  assert.equal(c[other.ref].overdue, true);
  assert.equal(r.counts.commitments.pay_invoice, 2);
});

test('payment: wrong amount, outside the window, or a refund line never link', async () => {
  const inv = mail({ from: plumber, subject: 'חשבונית 5', body: 'חשבונית.\nסה"כ לתשלום: 500.00 ₪', date: '2025-03-06T08:00:00Z' });
  const tx = await lines('תאריך עסקה,שם בית העסק,סכום עסקה,מטבע,סכום חיוב\n12/03/2025,GAL MAYIM,520.00,₪,520.00\n10/06/2025,GAL MAYIM,500.00,₪,500.00\n01/02/2025,GAL MAYIM,500.00,₪,500.00\n');
  assert.equal(linkRecords([inv, ...tx], { now: NOW }).links.filter((l) => l.kind === 'payment_of').length, 0);
});

test('payment: one line pays only one invoice', async () => {
  const a = mail({ from: plumber, subject: 'חשבונית 1', body: 'חשבונית.\nסה"כ לתשלום: 200.00 ₪', date: '2025-03-01T08:00:00Z' });
  const b = mail({ from: plumber, subject: 'חשבונית 2', body: 'חשבונית.\nסה"כ לתשלום: 200.00 ₪', date: '2025-03-02T08:00:00Z' });
  const tx = await lines('תאריך עסקה,שם בית העסק,סכום עסקה,מטבע,סכום חיוב\n05/03/2025,גל מים אינסטלציה,200.00,₪,200.00\n');
  assert.equal(linkRecords([a, b, ...tx], { now: NOW }).links.filter((l) => l.kind === 'payment_of').length, 1);
});

test('"paid in cash" later in the thread closes the invoice', () => {
  const inv = mail({ from: plumber, subject: 'חשבונית 9', body: 'חשבונית.\nסה"כ לתשלום: 300.00 ₪', date: '2025-03-01T08:00:00Z', id: '<inv9@x>' });
  const note = mail({ from: `${b64('נועה')} <${ME}>`, to: 'office@galmayim.example', subject: 'Re: חשבונית 9', body: 'שולם במזומן, תודה', date: '2025-03-03T08:00:00Z', irt: '<inv9@x>' });
  const c = linkRecords([inv, note], { now: NOW }).commitments.find((x) => x.rule === 'pay_invoice');
  assert.equal(c.status, 'done');
  assert.equal(c.closed_by, note.ref);
});

test('commitments I made: open / done by attachment / done by words / cancelled, with deadlines', () => {
  const dana = `${b64('דנה מזרחי')} <dana@example.com>`;
  const me = `${b64('נועה ברקת')} <${ME}>`;
  const m1 = mail({ from: me, to: dana, subject: 'לוגו', body: 'היי דנה, אשלח לך את הלוגו עד 20/03.', date: '2025-03-10T08:00:00Z', id: '<p1@x>' });
  const m1b = mail({ from: me, to: dana, subject: 'Re: לוגו', body: 'מצורף הלוגו.', date: '2025-03-12T08:00:00Z', irt: '<p1@x>' });
  const m2 = mail({ from: me, to: dana, subject: 'תפריט', body: "I'll send you the menu design by Friday.", date: '2025-03-10T09:00:00Z', id: '<p2@x>' });
  const m3 = mail({ from: me, to: dana, subject: 'שלט', body: 'אכין את השלט לחזית.', date: '2025-03-10T10:00:00Z', id: '<p3@x>' });
  const m3b = mail({ from: dana, to: ME, subject: 'Re: שלט', body: 'לא צריך יותר, בוטל.', date: '2025-03-11T10:00:00Z', irt: '<p3@x>' });
  const m4 = mail({ from: me, to: dana, subject: 'חשבון', body: 'אעביר לך את הקבצים ואחזור אליך.', date: '2025-03-10T11:00:00Z', id: '<p4@x>' });
  const m4b = mail({ from: me, to: dana, subject: 'Re: חשבון', body: 'הנה הקבצים כמובטח.', date: '2025-03-14T11:00:00Z', irt: '<p4@x>' });
  const r = linkRecords([m1, m1b, m2, m3, m3b, m4, m4b], { now: NOW });
  const by = Object.fromEntries(r.commitments.filter((c) => c.rule === 'promise_out').map((c) => [c.item, c]));
  assert.equal(by[m1.ref].status, 'done');
  assert.equal(by[m1.ref].closed_by, m1b.ref);
  assert.equal(by[m1.ref].due_at.slice(0, 10), '2025-03-20');
  assert.equal(by[m1.ref].to_whom, 'דנה מזרחי');
  assert.equal(by[m1.ref].who, 'נועה ברקת');
  assert.equal(by[m2.ref].status, 'open');
  assert.equal(by[m2.ref].due_at.slice(0, 10), '2025-03-14');
  assert.equal(by[m2.ref].overdue, true);
  assert.equal(by[m3.ref].status, 'cancelled');
  assert.equal(by[m4.ref].status, 'done');
  assert.deepEqual(by[m4.ref].evidence, [m4.ref, m4b.ref]);
});

test('a question in a promise sentence is not a promise; quoted history is ignored', () => {
  const me = `${b64('נועה')} <${ME}>`;
  const a = mail({ from: me, to: 'x@example.com', subject: 's', body: 'האם אשלח לך את זה?', date: '2025-03-10T08:00:00Z' });
  const b = mail({ from: me, to: 'x@example.com', subject: 's2', body: 'תודה רבה.\n> אשלח לך מחר את הכל\nOn Mon, X wrote:\nאשלח', date: '2025-03-10T08:00:00Z' });
  assert.equal(linkRecords([a, b], { now: NOW }).commitments.filter((c) => c.rule === 'promise_out').length, 0);
  assert.equal(ownText('new\n> old\nmore'), 'new');
  assert.equal(ownText('ok\nOn Tue, A wrote:\nold'), 'ok');
});

test('promises made to me: open until a later message in the thread arrives; newsletters skipped', () => {
  const sup = `${b64('אור-דרור חשמל')} <billing@or-dror.example>`;
  const a = mail({ from: sup, subject: 'הצעת מחיר', body: 'נשלח לך הצעת מחיר בימים הקרובים.', date: '2025-03-10T08:00:00Z', id: '<q1@x>' });
  const a2 = mail({ from: sup, subject: 'Re: הצעת מחיר', body: 'מצורפת ההצעה.', date: '2025-03-12T08:00:00Z', irt: '<q1@x>' });
  const b = mail({ from: sup, subject: 'מבצע חם', body: 'נשלח לך קופון בקרוב', date: '2025-03-10T08:00:00Z' });
  const c = mail({ from: sup, subject: 'Quote', body: 'We will send you the quote soon.', date: '2025-03-10T09:00:00Z' });
  const r = linkRecords([a, a2, b, c], { now: NOW });
  const by = Object.fromEntries(r.commitments.filter((x) => x.rule === 'promise_in').map((x) => [x.item, x]));
  assert.equal(by[a.ref].status, 'done');
  assert.equal(by[c.ref].status, 'open');
  assert.equal(by[b.ref], undefined);
});

test('unanswered question from a person: open after 7 days, done when I replied', () => {
  const friend = `${b64('מיכל אברהם')} <michal@example.com>`;
  const me = `${b64('נועה')} <${ME}>`;
  const q1 = mail({ from: friend, subject: 'מתי נפגשים?', body: 'היי, מתי נוח לך להיפגש?', date: '2025-06-01T08:00:00Z', id: '<u1@x>' });
  const q2 = mail({ from: friend, subject: 'שאלה', body: 'ראית את זה?', date: '2025-06-01T09:00:00Z', id: '<u2@x>' });
  const a2 = mail({ from: me, to: 'michal@example.com', subject: 'Re: שאלה', body: 'כן, ראיתי.', date: '2025-06-02T09:00:00Z', irt: '<u2@x>' });
  const q3 = mail({ from: friend, subject: 'חדש', body: 'מה שלומך?', date: '2025-06-29T08:00:00Z' });
  const r = linkRecords([q1, q2, a2, q3], { now: NOW });
  const by = Object.fromEntries(r.commitments.filter((x) => x.rule === 'unanswered').map((x) => [x.item, x]));
  assert.equal(by[q1.ref].status, 'open');
  assert.equal(by[q1.ref].overdue, true);
  assert.equal(by[q2.ref].status, 'done');
  assert.equal(by[q3.ref], undefined, 'too recent to count as unanswered');
});

test('calendar event <-> mail of the same person/organisation; mentions in text; duplicates', async () => {
  const cal = parseCalendar(['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:ev1@x', 'DTSTART:20250320T090000Z', 'SUMMARY:פגישה עם גל-מים אינסטלציה', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')).records;
  const inv = mail({ from: plumber, subject: 'חשבונית 3', body: 'חשבונית.\nסה"כ לתשלום: 100.00 ₪', date: '2025-03-10T08:00:00Z' });
  const far = mail({ from: plumber, subject: 'ישן', body: 'הודעה ישנה', date: '2024-01-10T08:00:00Z' });
  const long = 'זה גוף ארוך מאוד של הודעה שחוזרת על עצמה פעמיים כדי שיהיה מעל מאה ועשרים תווים ויזוהה כשכפול של אותה הודעה ממש. '.repeat(2);
  const d1 = mail({ from: `${b64('דנה')} <d@example.com>`, subject: 'תזכורת', body: long, date: '2025-03-01T08:00:00Z' });
  const d2 = mail({ from: `${b64('דנה')} <d@example.com>`, subject: 'Fwd: תזכורת', body: long, date: '2025-03-02T08:00:00Z' });
  const r = linkRecords([...cal, inv, far, d1, d2], { now: NOW });
  const ev = r.links.filter((l) => l.kind === 'event_of');
  assert.deepEqual(ev.map((l) => [l.a, l.b]), [[inv.ref, cal[0].ref]]);
  assert.ok(r.counts.mentions >= 1, 'the event title names a known organisation');
  assert.deepEqual(r.links.filter((l) => l.kind === 'duplicate_of').map((l) => [l.a, l.b]), [[d2.ref, d1.ref]]);
});

test('contacts give nicknames and extra e-mails as aliases (find by either)', () => {
  const contacts = parseContacts(['BEGIN:VCARD', 'FN:דנה מזרחי', 'EMAIL:dana@example.com', 'EMAIL:dana.work@example.com', 'NICKNAME:Dana Mizrahi', 'END:VCARD'].join('\r\n')).records;
  const r = linkRecords(contacts, { now: NOW });
  const a = r.findEntities('Dana');
  const b = r.findEntities('דנה');
  const c = r.findEntities('dana.work@example.com');
  assert.equal(a.length, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(a, c);
  assert.deepEqual(r.findEntities('nobody at all'), []);
});

test('EntityIndex: same e-mail or name resolves to one entity; amounts keyed by currency', () => {
  const idx = new EntityIndex();
  const a = idx.resolve({ type: 'person', name: 'Dana Mizrahi', email: 'Dana@Example.com' });
  const b = idx.resolve({ type: 'person', name: null, email: 'dana@example.com' });
  const c = idx.resolve({ type: 'person', name: 'dana mizrahi' });
  assert.equal(a, b);
  assert.equal(a, c);
  assert.notEqual(idx.resolve({ type: 'org', name: 'Dana Mizrahi' }), a);
  assert.equal(idx.resolve({ type: 'amount', value: 5, currency: 'ILS' }), idx.resolve({ type: 'amount', value: 5.0, currency: 'ILS' }));
  assert.notEqual(idx.resolve({ type: 'amount', value: 5, currency: 'USD' }), idx.resolve({ type: 'amount', value: 5, currency: 'ILS' }));
  assert.equal(idx.resolve({ type: 'person' }), null);
  idx.resolve({ type: 'person', name: 'Me', email: 'me@x.example', is_me: true });
  assert.equal(idx.me().email, 'me@x.example');
});

test('nameSimilarity: glued merchant names, prefixes, unrelated names', () => {
  assert.ok(nameSimilarity('GAL MAYIM PLUMBING', 'GALMAYIM') >= 1);
  assert.ok(nameSimilarity('גל-מים אינסטלציה', 'גל מים') >= 0.5);
  assert.equal(nameSimilarity('אור דרור', 'קפה הדס'), 0);
  assert.equal(nameSimilarity('', 'x'), 0);
});

test('linkRecords is pure: input untouched, output is JSON, same input = same output', async () => {
  const inv = mail({ from: plumber, subject: 'חשבונית 7', body: 'חשבונית.\nסה"כ לתשלום: 640.00 ₪', date: '2025-03-06T08:00:00Z' });
  const tx = await lines('תאריך עסקה,שם בית העסק,סכום עסקה,מטבע,סכום חיוב\n12/03/2025,GAL MAYIM,640.00,₪,640.00\n');
  const input = [inv, ...tx];
  const before = JSON.stringify(input);
  const r1 = linkRecords(input, { now: NOW });
  const r2 = linkRecords(input, { now: NOW });
  assert.equal(JSON.stringify(input), before);
  assert.equal(JSON.stringify(r1), JSON.stringify(r2));
  assert.deepEqual(JSON.parse(JSON.stringify(r1)), JSON.parse(JSON.stringify(r2)));
});
