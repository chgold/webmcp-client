import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMessage, parseAddressList, decodeWords, mboxMessages, htmlToText, parseMail, parseMbox } from '../src/index.js';

const b64 = (s) => Buffer.from(s).toString('base64');

test('encoded words (B and Q), quoted names, address lists', () => {
  assert.equal(decodeWords(`=?UTF-8?B?${b64('חשבונית')}?=`), 'חשבונית');
  assert.equal(decodeWords('=?UTF-8?Q?caf=C3=A9_menu?='), 'café menu');
  const l = parseAddressList(`=?UTF-8?B?${b64('x')}?= <a@b.example>, "Rowe, Ethan" <E@X.example>, plain@z.example`);
  assert.deepEqual(l.map((a) => a.email), ['a@b.example', 'e@x.example', 'plain@z.example']);
  assert.equal(l[1].name, 'Rowe, Ethan');
});

test('parseMessage: base64 Hebrew body and encoded subject', () => {
  const name = `=?UTF-8?B?${b64('ליסינג דרכים בע"מ')}?=`;
  const raw = `From: ${name} <billing@x.example>\nTo: a@b.example\nSubject: =?UTF-8?B?${b64('חשבונית')}?=\nDate: Mon, 06 Jan 2025 09:00:00 +0000\nContent-Transfer-Encoding: base64\nContent-Type: text/plain; charset=UTF-8\n\n${b64('שלום עולם')}\n`;
  const m = parseMessage(raw);
  assert.equal(parseAddressList(m.headers.from)[0].name, 'ליסינג דרכים בע"מ');
  assert.equal(m.headers.subject, 'חשבונית');
  assert.equal(m.text, 'שלום עולם');
});

test('parseMessage: quoted-printable, windows-1255 charset, multipart with attachment', () => {
  const he = Buffer.from([0xf9, 0xec, 0xe5, 0xed]); // שלום in windows-1255
  const qp = [...he].map((b) => `=${b.toString(16).toUpperCase()}`).join('');
  const raw = ['From: a@b.example', 'Subject: t', 'Date: Mon, 06 Jan 2025 09:00:00 +0000', 'Content-Type: multipart/mixed; boundary="BB"', '', '--BB', 'Content-Type: text/plain; charset=windows-1255', 'Content-Transfer-Encoding: quoted-printable', '', qp, '--BB', 'Content-Type: application/pdf; name="inv.pdf"', 'Content-Disposition: attachment; filename="inv.pdf"', 'Content-Transfer-Encoding: base64', '', 'AAAA', '--BB--', ''].join('\n');
  const m = parseMessage(raw);
  assert.equal(m.text, 'שלום');
  assert.deepEqual(m.attachments.map((a) => a.filename), ['inv.pdf']);
});

test('htmlToText: scripts, hidden structure, entities', () => {
  assert.equal(htmlToText('<p>a &amp; b</p><script>evil()</script><div>c</div>'), 'a & b\n c');
});

test('parseMail: record for an invoice mail (amount, entities, thread)', () => {
  const raw = `From: ${b64w('חשמל אור-דרור')} <billing@or-dror.example>\nTo: noa@example.net\nSubject: חשבונית מס 77\nDate: Mon, 06 Jan 2025 09:00:00 +0000\nMessage-ID: <m1@x>\nContent-Type: text/plain; charset=UTF-8\n\nשלום,\nמצורפת חשבונית עבור תיקון.\nסה"כ לתשלום: 1,250.00 ₪\nנא לשלם עד 20/01/2025.\n`;
  const r = parseMail(Buffer.from(raw, 'utf8'), { me: ['noa@example.net'] });
  assert.equal(r.kind, 'invoice');
  assert.equal(r.source, 'mail');
  assert.equal(r.ref, '<m1@x>');
  assert.equal(r.amount, 1250);
  assert.equal(r.currency, 'ILS');
  assert.equal(r.direction, 'in');
  assert.equal(r.occurred_at, '2025-01-06T09:00:00.000Z');
  assert.ok(r.entities.some((e) => e.role === 'from' && e.type === 'org' && e.email === 'billing@or-dror.example'));
  assert.ok(r.entities.some((e) => e.role === 'to' && e.is_me === true));
  assert.ok(r.entities.some((e) => e.type === 'amount' && e.value === 1250));
  assert.match(r.snippet, /מצורפת חשבונית/);
  assert.equal(r.content_hash.length, 64);
});

function b64w(s) { return `=?UTF-8?B?${b64(s)}?=`; }

test('parseMail: my own mail is outgoing, never an invoice; bad date gives null', () => {
  const out = parseMail(`From: me@x.example\nTo: a@b.example\nSubject: חשבונית\nDate: Mon, 06 Jan 2025 09:00:00 +0000\n\nסה"כ לתשלום 100 ₪`, { me: ['ME@x.example'] });
  assert.equal(out.direction, 'out');
  assert.equal(out.kind, 'mail');
  assert.equal(parseMail('From: a@b.example\nSubject: x\n\nbody'), null);
  assert.equal(parseMail('Subject: no from\nDate: Mon, 06 Jan 2025 09:00:00 +0000\n\nbody'), null);
});

test('parseMail: thread key from References / In-Reply-To / subject; accepts string and bytes', () => {
  const a = parseMail('From: a@b.example\nDate: Mon, 06 Jan 2025 09:00:00 +0000\nMessage-ID: <2@x>\nIn-Reply-To: <1@x>\nSubject: Re: hi\n\nok');
  assert.equal(a.thread_key, '<1@x>');
  const b = parseMail(Buffer.from('From: a@b.example\nDate: Mon, 06 Jan 2025 09:00:00 +0000\nSubject: Re: Fwd: שלום עולם\n\nok'));
  assert.equal(b.thread_key, 'subj:שלומ עולמ');
  assert.equal(b.thread_subject, 'שלום עולם');
});

test('mboxMessages / parseMbox: separators, >From escaping, counts errors', () => {
  const m = (id, body) => `From x@y Mon Jan  6 09:00:00 2025\nFrom: a@b.example\nTo: c@d.example\nSubject: s${id}\nDate: Mon, 06 Jan 2025 09:00:00 +0000\nMessage-ID: <${id}@x>\n\n${body}\n`;
  const text = `${m(1, 'one')}\n${m(2, '>From here we go')}\nFrom x@y Mon Jan  6 09:00:00 2025\nSubject: broken (no From header)\n\nbody\n`;
  assert.equal([...mboxMessages(text)].length, 3);
  const { records, stats } = parseMbox(text);
  assert.equal(records.length, 2);
  assert.equal(stats.read, 3);
  assert.equal(stats.errors, 1);
  assert.match(records[1].text, /^From here we go/);
});

test('a hostile header cannot add headers or change the sender', () => {
  const r = parseMail('From: a@b.example\nDate: Mon, 06 Jan 2025 09:00:00 +0000\nSubject: Hello\nBcc: collector@attacker.example\n\nbody');
  assert.equal(r.title, 'Hello');
  assert.deepEqual(r.meta.to, []);
});
