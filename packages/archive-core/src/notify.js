// Bank / card notification mails ("a purchase of 85.50 NIS was charged to the
// card ending 1234 at ..."), Hebrew and English. Rules only, no model.
// parseNotification({ subject, body, from, date }) -> object | null
import { amounts, parseNumber } from './extract.js';

const DMY = /(\d{1,2})[./](\d{1,2})[./](\d{2,4})/;
const ISO = /(\d{4})-(\d{2})-(\d{2})/;

const KINDS = [
  // order matters: the first match wins
  ['card_declined', /לא אושרה|נדחתה|נדחה|סורבה|declined|was refused|not approved/i, null],
  ['cash_withdrawal', /משיכת מזומן|משיכה מכספומט|cash withdrawal|atm withdrawal/i, 'out'],
  ['standing_order', /הוראת קבע|הו"ק|הו״ק|standing order|direct debit/i, 'out'],
  ['card_refund', /זיכוי|החזר|refund|credited back|reversal/i, 'in'],
  ['transfer_in', /העברה נכנסת|התקבלה העברה|הופקד|הפקדה|זוכה חשבונך|incoming transfer|deposit received|credited to your account/i, 'in'],
  ['transfer_out', /העברה יוצאת|בוצעה העברה|העברה בנקאית|העברת כספים|outgoing transfer|transfer sent|wire sent/i, 'out'],
  ['card_purchase', /עסקה|רכישה|חיוב|בוצע חיוב|charged|purchase|payment of|spent/i, 'out'],
];

function isoDate(y, m, d) {
  if (y < 100) y += 2000;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCDate() === d ? t.toISOString().slice(0, 10) : null;
}

export function parseNotification({ subject = '', body = '', from = '', date = null } = {}) {
  const text = `${subject}\n${body}`;
  let type = null;
  let direction = null;
  for (const [k, re, dir] of KINDS) {
    if (re.test(text)) { type = k; direction = dir; break; }
  }
  if (!type) return null;
  // must carry an amount AND a card/account marker or a bank word, otherwise
  // it is an ordinary mail that mentions a price
  const all = amounts(text);
  const cardMatch = text.match(/(?:כרטיס|card)[^\d\n]{0,30}?(\d{4})\b/i);
  const last4 = cardMatch ? cardMatch[1] : null;
  const acct = text.match(/(?:חשבון|account)[^\d\n]{0,25}?(\d{4})\b/i);
  if (!all.length) return null;
  if (!last4 && !acct && !/בנק|כרטיס|אשראי|bank|card|credit/i.test(`${from}\n${text}`)) return null;
  // main amount: the one after "בסך / סכום / amount / of", else the first
  let main = all[0];
  for (const a of all) {
    const before = text.slice(Math.max(0, a.at - 25), a.at);
    if (/בסך|סכום|amount|of\b|for\b|:/i.test(before)) { main = a; break; }
  }
  // foreign-currency amount "25.00 USD (approx 90.40 NIS)": the first amount is the charge
  const fx = all.length > 1 && main.currency !== 'ILS' ? main : null;
  const END = '(?=\\s+(?:בתאריך|בשעה|on\\s|at\\s|from\\s|was\\s|has\\s|לא\\s|נדחת|ב-?\\d)|\\s*[.,\\n(]|\\s*$)';
  const LEADS = [
    'בבית העסק|בבית עסק|מבית העסק|מבית עסק|בית העסק:|בית עסק:|merchant:',
    'מאת|from',
    'לטובת|אצל|אל|to|at',
  ];
  let merchant = null;
  for (const lead of LEADS) {
    const mm = text.match(new RegExp(`(?:^|[\\s:])(?:${lead})\\s+([^\\n.,(]{2,50}?)${END}`, 'i'));
    const cand = mm ? mm[1].replace(/^[\s:\-]+|[\s:\-]+$/g, '').replace(/\s+/g, ' ') : null;
    if (cand && !/^(כרטיס|חשבון|card|account|בנק|bank|your|you)\b/i.test(cand)) { merchant = cand; break; }
  }
  let day = null;
  let m = text.match(ISO);
  if (m) day = isoDate(+m[1], +m[2], +m[3]);
  else if ((m = text.match(DMY))) day = isoDate(+m[3], +m[2], +m[1]);
  const time = (text.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/) || [])[0] || null;
  const issuer = String(from).match(/^\s*"?([^"<]+?)"?\s*</)?.[1]?.trim() || null;
  return {
    type,
    direction,
    amount: main.value,
    currency: main.currency,
    ...(fx ? { charged_in: fx.currency } : {}),
    merchant,
    card_last4: last4,
    account_last4: acct ? acct[1] : null,
    date: day || (date ? new Date(date).toISOString().slice(0, 10) : null),
    date_from_body: Boolean(day),
    time,
    issuer,
  };
}

export { parseNumber };
