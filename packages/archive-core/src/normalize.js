// Text normalisation for the archive's word index (Hebrew + English).
//
// SQLite's FTS tokenizers know nothing about Hebrew, so the archive indexes
// text that was already normalised here and queries with the same function:
//  - Unicode NFKC, lower case
//  - Hebrew niqqud and cantillation marks removed (U+0591..U+05C7)
//  - geresh / gershayim / quotes inside words removed (ש"ח -> שח, דו"ח -> דוח)
//  - final letters folded (ך ם ן ף ץ -> כ מ נ פ צ), so typos and stripped
//    prefixes still meet
//  - the one-letter prefixes ו ה ב ל מ ש כ: every Hebrew word is indexed as
//    itself AND without up to two leading prefix letters (ובחשבונית ->
//    ובחשבונית, בחשבונית, חשבונית). A query word matches any of its forms.
//  - light English stemming (plural s / es, possessive 's)

const NIQQUD = /[֑-ׇ]/g;
const QUOTES_IN_WORD = /([\p{L}\p{N}])["'׳״’”]+(?=[\p{L}\p{N}])/gu;
const FINALS = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };
const HEB_PREFIX = new Set(['ו', 'ה', 'ב', 'ל', 'מ', 'ש', 'כ']);
const HEB_WORD = /^[א-ת]+$/;
const MIN_STEM = 3;

const STOP = new Set([
  // English question / filler words
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'from', 'by', 'with', 'about', 'did', 'do', 'does',
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'it', 'is', 'are', 'was', 'were', 'be', 'been', 'what', 'which', 'who',
  'whom', 'when', 'where', 'how', 'much', 'many', 'any', 'that', 'this', 'these', 'those', 'there', 'have', 'has', 'had',
  'find', 'show', 'tell', 'give', 'list', 'all', 'so', 'far', 'yet', 'not', 'if', 'them', 'they', 'he', 'she', 'his', 'her',
  'happened', 'happen', 'with', 'last', 'year', 'month',
  // Hebrew question / filler words (already final-folded)
  'מה', 'כמה', 'האמ', 'של', 'את', 'אני', 'אנחנו', 'זה', 'זאת', 'עמ', 'על', 'אל', 'גמ', 'אמ', 'או', 'כי', 'לא', 'כנ', 'יש',
  'אינ', 'מי', 'איפה', 'מתי', 'איך', 'למה', 'היה', 'הייתי', 'היו', 'שלי', 'לי', 'אותי', 'הוא', 'היא', 'הממ', 'עוד',
  'כל', 'מצא', 'תמצא', 'הראה', 'תראה', 'ספר', 'תגיד', 'קרה', 'עשיתי', 'עכשיו', 'השנה', 'שנה', 'חודש', 'בחודש',
]);

export function foldHebrew(s) {
  return String(s ?? '')
    .normalize('NFKC')
    .replace(NIQQUD, '')
    .replace(QUOTES_IN_WORD, '$1')
    .replace(/[ךםןףץ]/g, (c) => FINALS[c])
    .toLowerCase();
}

export function rawTokens(text) {
  return foldHebrew(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

// All index forms of one already-folded token.
export function forms(tok) {
  const out = [tok];
  if (HEB_WORD.test(tok)) {
    let t = tok;
    for (let i = 0; i < 2; i++) {
      if (t.length - 1 >= MIN_STEM && HEB_PREFIX.has(t[0])) {
        t = t.slice(1);
        out.push(t);
      } else break;
    }
  } else if (/^[a-z]+$/.test(tok) && tok.length > 3) {
    if (tok.endsWith('ies')) out.push(`${tok.slice(0, -3)}y`);
    else if (tok.endsWith('es') && tok.length > 4) out.push(tok.slice(0, -2), tok.slice(0, -1));
    else if (tok.endsWith('s') && !tok.endsWith('ss')) out.push(tok.slice(0, -1));
  }
  return out;
}

// Text for the index: every token with all its forms.
export function indexText(text) {
  const out = [];
  for (const tok of rawTokens(text)) {
    if (tok.length > 40) continue;
    for (const f of forms(tok)) out.push(f);
  }
  return out.join(' ');
}

// Query words without stop words; each is a list of alternative forms.
export function queryTerms(text) {
  const terms = [];
  const seen = new Set();
  for (const tok of rawTokens(text)) {
    if (STOP.has(tok) || tok.length > 40) continue;
    if (/^\d{1,2}$/.test(tok)) continue;
    // a stop word with a prefix (בשנה, ומה) is still a stop word
    const fs = forms(tok);
    if (fs.slice(1).some((f) => STOP.has(f)) && tok.length <= 5) continue;
    const key = fs[fs.length - 1];
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(fs);
  }
  return terms.slice(0, 16);
}

// FTS4 MATCH string: forms of one word joined with OR (binds tighter than the
// implicit AND), words joined with OR too: ranking (BM25) decides, so a
// natural-language question with extra words still finds the item.
export function ftsMatch(terms) {
  if (!terms.length) return null;
  return terms.map((fs) => fs.map((f) => `"${f.replace(/"/g, '')}"`).join(' OR ')).join(' OR ');
}

// Key for matching names of people / organisations across sources.
const ORG_SUFFIX = /\b(בעמ|בע"מ|ltd|inc|llc|co|ושות|בעמ)\b/g;
export function nameKey(name) {
  return rawTokens(String(name || '').replace(ORG_SUFFIX, ' ')).filter((t) => !['בעמ', 'ltd', 'inc', 'llc', 'ושות'].includes(t)).join(' ');
}
