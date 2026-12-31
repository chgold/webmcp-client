import { test } from 'node:test';
import assert from 'node:assert/strict';
import { amounts, parseNumber, currencyOf, deadline, sentences, INVOICE_RE, RECEIPT_RE } from '../src/index.js';

test('parseNumber: thousands, European format, negatives, junk', () => {
  assert.equal(parseNumber('1,250.00'), 1250);
  assert.equal(parseNumber('1.250,50'), 1250.5);
  assert.equal(parseNumber('₪ 99'), 99);
  assert.equal(parseNumber('(40.00)'), -40);
  assert.equal(parseNumber('-12.5'), -12.5);
  assert.equal(parseNumber(''), null);
  assert.equal(parseNumber('abc'), null);
  assert.equal(parseNumber(null), null);
});

test('currencyOf: shekel spellings, dollar, euro', () => {
  for (const s of ['₪', 'ש"ח', 'NIS', 'שקלים']) assert.equal(currencyOf(s), 'ILS', s);
  assert.equal(currencyOf('$'), 'USD');
  assert.equal(currencyOf('דולר'), 'USD');
  assert.equal(currencyOf('€'), 'EUR');
  assert.equal(currencyOf('xyz'), null);
});

test('amounts: Hebrew and English forms with currency', () => {
  assert.deepEqual(amounts('סה"כ לתשלום: 1,250.00 ₪ וגם $30').map((a) => [a.value, a.currency]), [[1250, 'ILS'], [30, 'USD']]);
  assert.deepEqual(amounts('Total due: ₪89.90 / 12 EUR').map((a) => [a.value, a.currency]), [[89.9, 'ILS'], [12, 'EUR']]);
  assert.deepEqual(amounts('אין כאן סכום 2026'), []);
  assert.deepEqual(amounts('0 ₪'), []);
});

test('deadline: dates, weekdays, relative words, rolled to next year when past', () => {
  assert.equal(deadline('נא לשלם עד 15/03/2025.', '2025-03-01T10:00:00Z').slice(0, 10), '2025-03-15');
  assert.equal(deadline('נא לשלם עד 15/03.', '2025-03-20T10:00:00Z').slice(0, 10), '2026-03-15');
  assert.equal(deadline("I'll send you the brochure by March 12.", '2025-03-01T10:00:00Z').slice(0, 10), '2025-03-12');
  assert.equal(deadline('due 2025-05-09', '2025-03-01T10:00:00Z').slice(0, 10), '2025-05-09');
  assert.equal(deadline('אשלח לך את זה עד יום חמישי', '2025-03-03T10:00:00Z').slice(0, 10), '2025-03-06');
  assert.equal(deadline('אשלח מחר', '2025-03-03T10:00:00Z').slice(0, 10), '2025-03-04');
  assert.equal(deadline('by the end of the month', '2025-03-03T10:00:00Z').slice(0, 10), '2025-03-31');
  assert.equal(deadline('nothing here', '2025-03-01T10:00:00Z'), null);
});

test('invoice and receipt markers; sentences', () => {
  assert.ok(INVOICE_RE.test('חשבונית מס 123'));
  assert.ok(INVOICE_RE.test('Invocie 55 (typo)'));
  assert.ok(!INVOICE_RE.test('hello'));
  assert.ok(RECEIPT_RE.test('התשלום התקבל, תודה'));
  assert.deepEqual(sentences('שלום. מה קורה?\nטוב!'), ['שלום.', 'מה קורה?', 'טוב!']);
});
