// Code-only extraction from text: amounts with currency, dates (Hebrew +
// English), invoice markers. No model is involved.

const CUR = [
  [/₪|ש"ח|ש״ח|שח\b|nis\b|ils\b|שקלים|שקל/i, 'ILS'],
  [/\$|usd\b|dollars?\b|דולר/i, 'USD'],
  [/€|eur\b|euros?\b|יורו/i, 'EUR'],
];
const NUM = '(\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d+(?:\\.\\d{1,2})?)';
const AMOUNT_RE = new RegExp(`(₪|\\$|€)\\s?${NUM}|${NUM}\\s?(₪|ש"ח|ש״ח|שח|nis|ils|usd|eur|\\$|€|שקלים|שקל|דולר|יורו)`, 'giu');

export function parseNumber(s) {
  if (s == null) return null;
  let t = String(s).trim().replace(/[₪$€\s]/g, '');
  const neg = /^-|^\(.*\)$|-$/.test(t);
  t = t.replace(/[()-]/g, '');
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
  else t = t.replace(/,/g, '');
  const n = Number(t);
  if (!Number.isFinite(n) || t === '') return null;
  return neg ? -n : n;
}

export function currencyOf(s) {
  for (const [re, c] of CUR) if (re.test(s)) return c;
  return null;
}

export function amounts(text) {
  const out = [];
  for (const m of String(text || '').matchAll(AMOUNT_RE)) {
    const value = parseNumber(m[2] || m[3]);
    const cur = currencyOf(m[1] || m[4] || '');
    if (value != null && value > 0 && value < 10_000_000) out.push({ value, currency: cur || 'ILS', at: m.index });
  }
  return out;
}

const HE_MONTHS = { ינואר: 1, פברואר: 2, מרץ: 3, מרס: 3, אפריל: 4, מאי: 5, יוני: 6, יולי: 7, אוגוסט: 8, ספטמבר: 9, אוקטובר: 10, נובמבר: 11, דצמבר: 12 };
const EN_MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const HE_DAYS = { ראשון: 0, שני: 1, שלישי: 2, רביעי: 3, חמישי: 4, שישי: 5 };
const EN_DAYS = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };

const iso = (y, m, d) => {
  const t = Date.UTC(y, m - 1, d, 21, 0, 0);
  return Number.isNaN(t) || m < 1 || m > 12 || d < 1 || d > 31 ? null : new Date(t).toISOString();
};

// A deadline mentioned in a sentence, relative to the date it was written.
// Returns an ISO date (end of that day, Israel evening) or null.
export function deadline(sentence, writtenAt) {
  const s = String(sentence || '');
  const base = new Date(writtenAt);
  const by = '(?:עד|לא יאוחר מ|until|by|before|due|until the|no later than|תאריך אחרון לתשלום:?|לתשלום עד|עד לתאריך)';
  let m = s.match(new RegExp(`${by}\\s*(?:ה-?|יום\\s+)?(\\d{1,2})[./](\\d{1,2})(?:[./](\\d{2,4}))?`, 'i'));
  if (m) {
    let y = m[3] ? Number(m[3]) : base.getUTCFullYear();
    if (y < 100) y += 2000;
    let r = iso(y, Number(m[2]), Number(m[1]));
    if (r && !m[3] && r < base.toISOString()) r = iso(y + 1, Number(m[2]), Number(m[1]));
    return r;
  }
  m = s.match(new RegExp(`${by}\\s*(\\d{4})-(\\d{2})-(\\d{2})`, 'i'));
  if (m) return iso(Number(m[1]), Number(m[2]), Number(m[3]));
  m = s.match(new RegExp(`${by}\\s*(?:the\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:of\\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*`, 'i'))
    || s.match(new RegExp(`${by}\\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\s+(\\d{1,2})`, 'i'));
  if (m) {
    const [d, mon] = /^\d/.test(m[1]) ? [Number(m[1]), m[2]] : [Number(m[2]), m[1]];
    let r = iso(base.getUTCFullYear(), EN_MONTHS[mon.toLowerCase().slice(0, 3)], d);
    if (r && r < base.toISOString()) r = iso(base.getUTCFullYear() + 1, EN_MONTHS[mon.toLowerCase().slice(0, 3)], d);
    return r;
  }
  m = s.match(new RegExp(`${by}\\s*(?:ה-?)?(\\d{1,2})\\s*(?:ב|ל)?(${Object.keys(HE_MONTHS).join('|')})`));
  if (m) {
    let r = iso(base.getUTCFullYear(), HE_MONTHS[m[2]], Number(m[1]));
    if (r && r < base.toISOString()) r = iso(base.getUTCFullYear() + 1, HE_MONTHS[m[2]], Number(m[1]));
    return r;
  }
  m = s.match(/(?:עד|לפני|by|before|until|on)\s*(?:יום\s+|this\s+|next\s+)?(ראשון|שני|שלישי|רביעי|חמישי|שישי|sunday|monday|tuesday|wednesday|thursday|friday)/i);
  if (m) {
    const want = HE_DAYS[m[1]] ?? EN_DAYS[m[1].toLowerCase()];
    let add = (want - base.getUTCDay() + 7) % 7 || 7;
    const t = new Date(base.getTime() + add * 86400000);
    return iso(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
  }
  if (/מחר|tomorrow/i.test(s)) return dayPlus(base, 1);
  if (/סוף השבוע|end of (the )?week/i.test(s)) return dayPlus(base, (5 - base.getUTCDay() + 7) % 7 || 7);
  if (/בשבוע הבא|next week/i.test(s)) return dayPlus(base, 7);
  if (/סוף החודש|end of (the )?month/i.test(s)) return iso(base.getUTCFullYear(), base.getUTCMonth() + 1, new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)).getUTCDate());
  if (/בחודש הבא|next month/i.test(s)) return dayPlus(base, 30);
  return null;
}

function dayPlus(base, n) {
  const t = new Date(base.getTime() + n * 86400000);
  return iso(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

export const INVOICE_RE = /חשבונית|חשבונת|דרישת תשלום|חשבון עסקה|invoice|invocie|payment request|bill\b|amount due|לתשלום/i;
export const RECEIPT_RE = /קבלה\b|receipt|התשלום התקבל|payment received|תודה על התשלום/i;

// Split into sentences (keeps Hebrew and English punctuation).
export function sentences(text) {
  return String(text || '').split(/(?<=[.!?\n])\s+|\n+/).map((s) => s.trim()).filter((s) => s.length > 3);
}
