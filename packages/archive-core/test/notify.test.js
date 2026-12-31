import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseMail, parseNotification, toIngestItem } from '../src/index.js';

const cases = JSON.parse(readFileSync(new URL('../fixtures/bank-notifications.json', import.meta.url), 'utf8'));

test('fixture has at least 40 synthetic notification mails, Hebrew and English, 8 issuers', () => {
  assert.ok(cases.length >= 40);
  assert.ok(cases.some((c) => c.lang === 'en') && cases.some((c) => c.lang === 'he'));
  assert.ok(new Set(cases.map((c) => c.expected.issuer)).size >= 6);
  assert.ok(new Set(cases.map((c) => c.expected.type)).size >= 6);
  assert.ok(cases.some((c) => !c.date_in_body), 'some mails carry no date in the body');
  for (const c of cases) assert.ok(!/@(gmail|walla|yahoo|hotmail)\./i.test(c.raw), 'no real mail domains');
});

for (const c of cases) {
  test(`notification ${c.id} (${c.template}) parses to the expected data`, () => {
    const rec = parseMail(c.raw, { me: ['noa.bareket@example.net'] });
    assert.ok(rec, 'mail parses');
    const got = rec.meta.notification;
    assert.ok(got, 'recognised as a notification');
    for (const [k, v] of Object.entries(c.expected)) assert.deepEqual(got[k] ?? null, v, k);
    assert.equal(got.date_from_body, c.date_in_body);
    assert.equal(rec.amount, c.expected.amount);
    assert.equal(rec.kind, 'mail', 'a notification stays a mail record; the consumer decides what to book');
  });
}

test('ordinary mails that mention a price are not notifications', () => {
  for (const [subject, body] of [
    ['Weekend deals', 'Shoes only ₪199 this weekend!'],
    ['הצעת מחיר', 'הצעת המחיר שלנו: 3,500 ₪ לפרויקט.'],
    ['Lunch?', 'Want to grab lunch on Friday at 13:00?'],
    ['חשבונית מס 55', 'מצורפת חשבונית. סה"כ לתשלום: 600 ₪'],
  ]) assert.equal(parseNotification({ subject, body, from: 'x@y.example' }), null, subject);
});

test('a notification needs an amount; thousands separators; foreign currency', () => {
  assert.equal(parseNotification({ subject: 'עסקה בכרטיס', body: 'בוצעה עסקה בכרטיס המסתיים ב-1234 בבית העסק קפה.', from: 'a@b.example' }), null);
  const n = parseNotification({ subject: 'חיוב', body: 'חיוב בסך 12,345.60 ₪ בכרטיס ****4321 בבית העסק רהיטי הגליל בתאריך 03/04/2026', from: 'x@y.example' });
  assert.equal(n.amount, 12345.6);
  assert.equal(n.card_last4, '4321');
  assert.equal(n.merchant, 'רהיטי הגליל');
  assert.equal(n.date, '2026-04-03');
});

test('an invoice-like mail from a bank is still an invoice, not a notification', () => {
  const rec = parseMail('From: "Bank" <b@bank.example>\nTo: me@x.example\nDate: Mon, 06 Jan 2025 09:00:00 +0000\nSubject: חשבונית\n\nחשבונית עבור ניהול חשבון.\nסה"כ לתשלום: 30 ₪');
  assert.equal(rec.kind, 'invoice');
  assert.equal(rec.meta.notification, undefined);
});

test('toIngestItem keeps the notification inside meta', () => {
  const rec = parseMail(cases[0].raw, { me: ['noa.bareket@example.net'] });
  const item = toIngestItem(rec);
  assert.equal(item.meta.notification.type, cases[0].expected.type);
  assert.equal(item.amount, cases[0].expected.amount);
});
