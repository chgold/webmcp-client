import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foldHebrew, rawTokens, forms, indexText, queryTerms, ftsMatch, nameKey } from '../src/index.js';

test('foldHebrew: niqqud, gershayim, final letters, case, NFKC', () => {
  assert.equal(foldHebrew('שָׁלוֹם'), 'שלומ');
  assert.equal(foldHebrew('ש"ח דו״ח'), 'שח דוח');
  assert.equal(foldHebrew('Invoice ＡＢＣ'), 'invoice abc');
  assert.equal(foldHebrew(null), '');
  assert.equal(foldHebrew('ךםןףץ'), 'כמנפצ');
});

test('forms: Hebrew prefixes are stripped up to two letters, never below 3 letters', () => {
  assert.deepEqual(forms('ובחשבונית'), ['ובחשבונית', 'בחשבונית', 'חשבונית']);
  assert.deepEqual(forms('בית'), ['בית']);
  assert.deepEqual(forms('shabbat'), ['shabbat']);
});

test('forms: light English stemming', () => {
  assert.ok(forms('invoices').includes('invoice'));
  assert.ok(forms('companies').includes('company'));
  assert.ok(forms('boxes').includes('box'));
  assert.deepEqual(forms('glass'), ['glass']);
});

test('indexText: every token with all its forms', () => {
  const idx = indexText('ובחשבונית של plumbers').split(' ');
  for (const w of ['ובחשבונית', 'בחשבונית', 'חשבונית', 'plumbers', 'plumber']) assert.ok(idx.includes(w), w);
  assert.equal(indexText('x'.repeat(41)), '');
});

test('queryTerms: stop words out, forms kept, Hebrew + English', () => {
  const q = queryTerms('כמה שילמתי על החשבונית?');
  assert.deepEqual(q.map((f) => f[0]), ['שילמתי', 'החשבונית']);
  assert.ok(q[1].includes('חשבונית'));
  assert.deepEqual(queryTerms('how much did I pay the plumbers').map((f) => f[0]), ['pay', 'plumbers']);
  assert.deepEqual(queryTerms('מה בשנה'), []);
  assert.deepEqual(queryTerms('12 plumber 12'), [['plumber']]);
  assert.ok(queryTerms('a b c d e f g h i j k l m n o p q r s t u v w x').length <= 16);
});

test('ftsMatch: forms OR-ed, words OR-ed, quotes removed', () => {
  assert.equal(ftsMatch([]), null);
  assert.equal(ftsMatch([['חשבונית', 'חשבונית'], ['a"b']]), '"חשבונית" OR "חשבונית" OR "ab"');
});

test('rawTokens and nameKey: company suffixes are dropped', () => {
  assert.deepEqual(rawTokens('Hello, שלום-עולם 42!'), ['hello', 'שלומ', 'עולמ', '42']);
  assert.equal(nameKey('ליסינג דרכים בע"מ'), nameKey('ליסינג דרכים'));
  assert.equal(nameKey('Acme Ltd'), 'acme');
});
