// Builds fixtures/bank-notifications.json: synthetic Israeli bank / card
// notification mails (Hebrew + English) with the expected parsed output.
// Everything is invented: banks, cards, merchants, people, numbers, domains
// (.example). The expected output comes from the generator's own parameters,
// NOT from running the parser.
//   node fixtures/gen-notifications.js
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
let a = 20261231;
const R = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (l) => l[Math.floor(R() * l.length)];

const ISSUERS = [
  { name: 'בנק הדרום', mail: 'alerts@bank-hadarom.example', kind: 'bank' },
  { name: 'בנק ים-תיכון', mail: 'noreply@yam-tichon-bank.example', kind: 'bank' },
  { name: 'בנק הר-נבו', mail: 'service@har-nevo-bank.example', kind: 'bank' },
  { name: 'כרטיס שקד', mail: 'notify@keshed-card.example', kind: 'card' },
  { name: 'פלאי-כרד', mail: 'noreply@pele-card.example', kind: 'card' },
  { name: 'אשראי-נט', mail: 'alerts@ashrai-net.example', kind: 'card' },
  { name: 'BlueBay Bank', mail: 'alerts@bluebay-bank.example', kind: 'bank', en: true },
  { name: 'Cedar Card', mail: 'no-reply@cedar-card.example', kind: 'card', en: true },
];
const MERCHANTS_HE = ['סופר-שקד', 'קפה הדס', 'דלק-דרום', 'פארם פלוס', 'מסעדת הגפן', 'חנות הספרים של הכרמל', 'מאפיית השחר', 'גן-ילדים תפוח', 'מכון כושר גבעה', 'חשמל אור-דרור'];
const MERCHANTS_EN = ['NORTHWIND STORE', 'AMAZE SHOP', 'Cedar Cinema', 'RIVERSIDE PARKING', 'Pixel Games'];
const PEOPLE = ['יעל לוי-ים', 'אורי שדה', 'Tom Harlow', 'מיכל אברהם'];
const dmy = (d, sep = '/') => `${String(d.getUTCDate()).padStart(2, '0')}${sep}${String(d.getUTCMonth() + 1).padStart(2, '0')}${sep}${d.getUTCFullYear()}`;
const dmy2 = (d) => dmy(d, '.').replace(/\d{4}$/, String(d.getUTCFullYear()).slice(2));
const iso = (d) => d.toISOString().slice(0, 10);
const money = (n) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const l4 = () => String(1000 + Math.floor(R() * 9000));
const b64 = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`);

// type, direction, builder(params) -> { subject, body, expect extras }
const T = [
  { id: 'he-purchase-1', type: 'card_purchase', direction: 'out', issuer: 'card', merchant: 'he', fn: (p) => ({ subject: 'אישור עסקה בכרטיס אשראי', body: `שלום נועה,\nבוצעה עסקה בכרטיס האשראי המסתיים ב-${p.l4} בסך ${money(p.amount)} ₪ בבית העסק ${p.merchant} בתאריך ${dmy(p.date)}.\nתודה,\n${p.issuer.name}` }) },
  { id: 'he-purchase-2', type: 'card_purchase', direction: 'out', issuer: 'card', merchant: 'he', fn: (p) => ({ subject: `חיוב בכרטיס ${p.l4}`, body: `חיוב בסך ${money(p.amount)} ש"ח בכרטיס ****${p.l4}\nבית עסק: ${p.merchant}\nתאריך: ${dmy2(p.date)} 14:32` }) },
  { id: 'he-purchase-3', type: 'card_purchase', direction: 'out', issuer: 'card', merchant: 'he', fn: (p) => ({ subject: 'עסקה חדשה בכרטיס שלך', body: `נרשמה רכישה של ${money(p.amount)} שקלים אצל ${p.merchant} ב-${dmy(p.date)} עם הכרטיס שמסתיים ב-${p.l4}.` }) },
  { id: 'he-purchase-fx', type: 'card_purchase', direction: 'out', issuer: 'card', merchant: 'en', fx: true, fn: (p) => ({ subject: 'עסקה בחו"ל', body: `בוצעה עסקה בחו"ל בכרטיס המסתיים ב-${p.l4} בסך ${money(p.fxAmount)} USD (כ-${money(p.amount)} ₪) בבית העסק ${p.merchant} בתאריך ${dmy(p.date)}.` }) },
  { id: 'he-refund', type: 'card_refund', direction: 'in', issuer: 'card', merchant: 'he', fn: (p) => ({ subject: 'זיכוי לכרטיס האשראי', body: `זיכוי בסך ${money(p.amount)} ₪ נרשם לכרטיס המסתיים ב-${p.l4} מבית העסק ${p.merchant} בתאריך ${dmy(p.date)}.` }) },
  { id: 'he-declined', type: 'card_declined', direction: null, issuer: 'card', merchant: 'he', fn: (p) => ({ subject: 'עסקה לא אושרה', body: `עסקה בסך ${money(p.amount)} ₪ בבית העסק ${p.merchant} לא אושרה בכרטיס המסתיים ב-${p.l4}. לבירור פנו לבנק. ${dmy(p.date)}` }) },
  { id: 'he-cash', type: 'cash_withdrawal', direction: 'out', issuer: 'bank', merchant: null, acct: true, fn: (p) => ({ subject: 'משיכת מזומן', body: `בוצעה משיכת מזומן מכספומט בסך ${money(p.amount)} ₪ מחשבון ****${p.acct} בתאריך ${dmy(p.date)}.` }) },
  { id: 'he-standing', type: 'standing_order', direction: 'out', issuer: 'bank', merchant: 'he', acct: true, fn: (p) => ({ subject: 'חיוב הוראת קבע', body: `בוצע חיוב הוראת קבע בסך ${money(p.amount)} ₪ מחשבון ****${p.acct} לטובת ${p.merchant} בתאריך ${dmy(p.date)}.` }) },
  { id: 'he-transfer-in', type: 'transfer_in', direction: 'in', issuer: 'bank', merchant: 'person', acct: true, fn: (p) => ({ subject: 'התקבלה העברה לחשבונך', body: `התקבלה העברה נכנסת בסך ${money(p.amount)} ₪ לחשבון ****${p.acct} מאת ${p.merchant} בתאריך ${dmy(p.date)}.` }) },
  { id: 'he-transfer-out', type: 'transfer_out', direction: 'out', issuer: 'bank', merchant: 'person', acct: true, fn: (p) => ({ subject: 'בוצעה העברה בנקאית', body: `בוצעה העברה בנקאית בסך ${money(p.amount)} ₪ מחשבון ****${p.acct} אל ${p.merchant} בתאריך ${dmy(p.date)}.` }) },
  { id: 'en-purchase', type: 'card_purchase', direction: 'out', issuer: 'card-en', merchant: 'en', fn: (p) => ({ subject: 'Card purchase alert', body: `Hello Noa,\nA purchase of ₪${money(p.amount)} was made on your card ending ${p.l4} at ${p.merchant} on ${iso(p.date)}.\nCedar Card` }) },
  { id: 'en-debit', type: 'standing_order', direction: 'out', issuer: 'bank-en', merchant: 'en', acct: true, fn: (p) => ({ subject: 'Direct debit processed', body: `A direct debit of ₪${money(p.amount)} to ${p.merchant} was taken from your account ending ${p.acct} on ${iso(p.date)}.` }) },
  { id: 'en-refund', type: 'card_refund', direction: 'in', issuer: 'card-en', merchant: 'en', fn: (p) => ({ subject: 'Refund received', body: `A refund of ₪${money(p.amount)} from ${p.merchant} was credited back to your card ending ${p.l4} on ${iso(p.date)}.` }) },
];

const out = [];
const NO_DATE = new Set([3, 17, 29, 40]); // a few mails carry no date in the body: the Date header is used
for (let i = 0; i < 48; i++) {
  const t = T[i % T.length];
  const pool = ISSUERS.filter((x) => (t.issuer.endsWith('-en') ? x.en && x.kind === t.issuer.replace('-en', '') : !x.en && x.kind === t.issuer));
  const issuer = pick(pool);
  const date = new Date(Date.UTC(2026, Math.floor(R() * 12), 1 + Math.floor(R() * 28), 6 + Math.floor(R() * 14), Math.floor(R() * 60)));
  const big = i % 7 === 3;
  const amount = Math.round((big ? 1000 + R() * 8000 : 8 + R() * 700) * 100) / 100;
  const p = { issuer, date, amount, l4: l4(), acct: l4(), fxAmount: Math.round((amount / 3.6) * 100) / 100 };
  p.merchant = t.merchant === 'he' ? pick(MERCHANTS_HE) : t.merchant === 'en' ? pick(MERCHANTS_EN) : t.merchant === 'person' ? pick(PEOPLE) : null;
  const msg = t.fn(p);
  let body = msg.body;
  const noDate = NO_DATE.has(i);
  if (noDate) body = body.replace(/\s*(?:ב|בתאריך|on|תאריך:)\s*\d[\d./-]*(?: \d{2}:\d{2})?/g, '').replace(/\s+\./, '.');
  const mail = [
    `From: ${b64(issuer.name)} <${issuer.mail}>`,
    'To: noa.bareket@example.net',
    `Subject: ${b64(msg.subject)}`,
    `Date: ${date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <notif${i + 1}.2026@synthetic.example>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(body).toString('base64').replace(/.{76}/g, '$&\n'),
    '',
  ].join('\n');
  const expected = {
    type: t.type,
    direction: t.direction,
    amount,
    currency: t.fx ? 'USD' : 'ILS',
    merchant: p.merchant,
    card_last4: t.acct ? null : p.l4,
    account_last4: t.acct ? p.acct : null,
    date: iso(date),
    issuer: issuer.name,
  };
  if (t.fx) { expected.amount = p.fxAmount; expected.charged_in = 'USD'; }
  out.push({ id: `n${String(i + 1).padStart(2, '0')}`, template: t.id, lang: issuer.en ? 'en' : 'he', date_in_body: !noDate, raw: mail, expected });
}
writeFileSync(join(HERE, 'bank-notifications.json'), `${JSON.stringify(out, null, 1)}\n`);
console.log(out.length, 'mails');
