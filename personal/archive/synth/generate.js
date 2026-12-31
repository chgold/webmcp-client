// Synthetic personal archive for one FICTIONAL person over 24 months
// (2025-01-01 .. 2026-12-31): mbox, ics (events + reminders), vcf, bank /
// card statements (CSV + XLSX), a files folder, and gold.json with the
// planted facts and 200 evaluation questions. Every name, company, address
// and domain is invented (domains end in .example). Deterministic per seed.
//
//   node personal/archive/synth/generate.js <out-dir> [--seed 7]
import { rmSync, mkdirSync, writeFileSync, utimesSync, copyFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { deflateRawSync } from 'zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const DAY = 86400000;
const START = Date.UTC(2025, 0, 1, 7);
const END = Date.UTC(2026, 11, 31, 12);
export const NOW = '2026-12-31T12:00:00.000Z';

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ME = { name: 'נועה ברקת', en: 'Noa Bareket', email: 'noa.bareket@example.net' };

const SUPPLIERS = {
  plumber: { he: 'גל-מים אינסטלציה', email: 'office@galmayim.example', card: 'GAL MAYIM PLUMBING', src: 'card', words: ['תיקון נזילה במטבח', 'החלפת ברז באמבטיה', 'פתיחת סתימה בכיור', 'החלפת דוד מים', 'תיקון ניאגרה', 'איתור נזילה בקיר'], ask: ['אינסטלטור', 'plumber'] },
  electric: { he: 'חשמל אור-דרור', email: 'billing@or-dror.example', card: 'אור דרור חשמל', src: 'card', words: ['התקנת שקע במרפסת', 'החלפת לוח חשמל', 'תיקון קצר בסלון', 'התקנת גוף תאורה'], ask: ['חשמלאי', 'electrician'] },
  internet: { he: 'רשת-נט תקשורת', email: 'invoices@reshetnet.example', card: 'RESHETNET COMM', src: 'card', monthly: 119.9, ask: ['ספק האינטרנט', 'internet provider'] },
  accountant: { he: 'משרד רו"ח אורן ושות\'', email: 'office@oren-cpa.example', card: 'העברה - אורן ושות', src: 'bank', quarterly: 1450, ask: ['רואה החשבון', 'accountant'] },
  gym: { he: 'סטודיו כושר גבעה', email: 'hello@studio-givaa.example', card: 'STUDIO GIVAA', src: 'card', monthly: 249, ask: ['חדר הכושר', 'gym'] },
  insurance: { he: 'ביטוח צפון-ים', email: 'service@tzafon-yam.example', card: 'ביטוח צפון ים', src: 'card', yearly: 3870, ask: ['ביטוח הרכב', 'car insurance'] },
  lease: { he: 'ליסינג דרכים בע"מ', email: 'billing@drachim-lease.example', card: 'הו"ק ליסינג דרכים', src: 'bank', monthly: 2150, ask: ['הליסינג', 'car lease'] },
  dentist: { he: 'מרפאת שיניים חיוך', email: 'clinic@hiyuch-dental.example', card: 'מרפאת חיוך', src: 'card', ask: ['רופא השיניים', 'dentist'] },
  arnona: { he: 'עיריית נחל-שקד', email: 'arnona@nahal-shaked.example', card: 'עירית נחל שקד ארנונה', src: 'bank', bimonthly: 1124, ask: ['הארנונה', 'arnona'] },
  school: { he: 'בית ספר אלונים', email: 'office@alonim-school.example', card: 'בית ספר אלונים', src: 'card', ask: ['בית הספר', 'school'] },
  energy: { he: 'אנרגיה-פלוס', email: 'bills@energy-plus.example', card: 'ENERGYPLUS', src: 'card', bimonthly: 0, ask: ['החשמל הביתי', 'electricity bill'] },
  water: { he: 'תאגיד מי-שקד', email: 'bills@mei-shaked.example', card: 'מי שקד תאגיד', src: 'bank', bimonthly: 0, ask: ['המים', 'water bill'] },
  gardener: { he: 'גינון הדס', email: 'hadas.garden@example.com', card: null, src: null, monthly: 300, cash: true, ask: ['הגנן', 'gardener'] },
};

const CLIENTS = [
  { key: 'dana', name: 'דנה מזרחי', en: 'Dana Mizrahi', email: 'dana.mizrahi@example.com', lang: 'he', work: ['לוגו לקפה החדש', 'תפריט מעוצב', 'שלט לחזית'] },
  { key: 'orion', name: 'Orion Labs', en: 'Orion Labs', email: 'ops@orionlabs.example', contact: 'Ethan Rowe', lang: 'en', work: ['product brochure', 'trade show banner', 'pitch deck redesign'] },
  { key: 'tchelet', name: 'סטודיו תכלת', en: 'Studio Tchelet', email: 'info@tchelet.example', contact: 'רוני אלמוג', lang: 'he', work: ['קטלוג קיץ', 'מודעה לעיתון', 'הזמנה לאירוע'] },
  { key: 'yossi', name: 'יוסי פרץ', en: 'Yossi Peretz', email: 'yossi.p@example.com', lang: 'he', work: ['כרטיסי ביקור', 'אתר תדמית', 'לוגו לעסק'] },
  { key: 'maya', name: 'Maya Klein', en: 'Maya Klein', email: 'maya.klein@example.org', lang: 'en', work: ['wedding invitation', 'book cover', 'poster series'] },
  { key: 'lior', name: 'ליאור שני', en: 'Lior Shani', email: 'lior.shani@example.com', lang: 'mix', work: ['מצגת למשקיעים', 'landing page', 'עיצוב אריזה'] },
];

const FRIENDS = [
  ['מיכל אברהם', 'michal.av@example.com'], ['עומר לביא', 'omer.lavi@example.com'], ['שירה בן-דוד', 'shira.bd@example.com'],
  ['אמא', 'ima.bareket@example.net'], ['תמר ברקת', 'tamar.bareket@example.net'], ['Daniel Ross', 'dan.ross@example.org'],
  ['נטע גולן', 'neta.golan@example.com'], ['אבי רוזן', 'avi.rozen@example.com'],
];

const NEWSLETTERS = [
  ['חנות הספרים של הכרמל', 'news@karmel-books.example', ['מבצע 1+1 על ספרי קיץ', 'ספרים חדשים החודש', 'ערב סופרים בחנות']],
  ['SHOPNET', 'deals@shopnet.example', ['Weekend deals inside', 'Your cart is waiting', 'New arrivals for the home']],
  ['עמותת חברים לטבע', 'info@friends-nature.example', ['טיול חודשי לנחל', 'עדכון מהעמותה', 'הזמנה לכנס שנתי']],
  ['Design Weekly', 'letters@designweekly.example', ['10 type trends', 'Color of the month', 'Interview with an illustrator']],
  ['מועדון הצרכנות', 'club@consumer-club.example', ['הטבות חדשות לחברי המועדון', 'קופון לסופר', 'הנחה בקולנוע']],
];

const fmtD = (t) => new Date(t).toISOString().slice(0, 10);
const dmy = (t) => { const d = new Date(t); return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`; };
const money = (n) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const b64w = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`);
const addr = (name, email) => `${b64w(name)} <${email}>`;
const HE_MONTH = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];
const EN_MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function generate(outDir, { seed = 7 } = {}) {
  const R = rng(seed);
  const pick = (a) => a[Math.floor(R() * a.length)];
  const between = (a, b) => a + Math.floor(R() * (b - a + 1));
  const mails = [];
  const txns = [];
  const events = [];
  const todos = [];
  const files = [];
  const gold = { now: NOW, me: ME, facts: {}, promises: [], unpaid: [], invoices: [], stories: {}, lookups: [], events: [], questions: [] };
  let mid = 1000;
  const newId = () => `<syn${++mid}.${seed}@synthetic.example>`;

  function mail({ from, to, at, subject, body, reply = null, attachments = [], enc = null }) {
    const id = newId();
    const refs = reply ? [...(reply.refs || []), reply.id] : [];
    const m = { id, from, to, at: Math.min(at, END - DAY), subject, body, refs, irt: reply?.id || null, attachments, enc: enc || (R() < 0.5 ? 'base64' : '8bit') };
    mails.push(m);
    return m;
  }
  const meAddr = [ME.name, ME.email];
  const txn = (src, at, desc, amount, credit = false, note = '') => { const t = { src, at, desc, amount: Math.round(amount * 100) / 100, credit, note }; txns.push(t); return t; };
  const txKey = (t) => `txn:${fmtD(t.at)}:${t.amount.toFixed(2)}:${t.desc}`;

  // ---------- supplier invoices + payments ----------
  let invNo = 10200;
  function invoice(key, at, amount, what, { pay = 'normal', typo = false, lang = 'he' } = {}) {
    const s = SUPPLIERS[key];
    const no = ++invNo;
    const due = at + 14 * DAY;
    const word = typo ? 'חשבונת' : 'חשבונית';
    const subject = lang === 'en' ? `${typo ? 'Invocie' : 'Invoice'} ${no} - ${s.he}` : `${word} מס ${no} - ${s.he}`;
    const body = lang === 'en'
      ? `Hello Noa,\nPlease find attached invoice ${no} for ${what}.\nTotal due: ${money(amount)} ₪\nPlease pay by ${dmy(due)}.\nThanks, ${s.he}`
      : `שלום נועה,\nמצורפת ${word} מס' ${no} עבור ${what}.\nסה"כ לתשלום: ${money(amount)} ₪\nנא לשלם עד ${dmy(due)}.\nתודה, ${s.he}`;
    const m = mail({ from: [s.he, s.email], to: [meAddr], at, subject, body, attachments: [`invoice-${no}.pdf`] });
    const rec = { key, msg: m.id, at, amount, what, paid: pay !== 'unpaid', txn: null };
    if (s.cash) {
      if (pay !== 'unpaid') mail({ from: meAddr, to: [[s.he, s.email]], at: at + 2 * DAY, subject: `Re: ${subject}`, body: `תודה הדס, שולם במזומן היום.`, reply: m });
    } else if (pay !== 'unpaid' && s.card) {
      const delta = pay === 'rounded' ? (R() < 0.5 ? 0.4 : -0.3) : 0;
      const t = txn(s.src, at + between(2, 12) * DAY, s.card, amount + delta);
      rec.txn = txKey(t);
    }
    if (pay === 'unpaid') gold.unpaid.push(m.id);
    gold.invoices.push(rec);
    return rec;
  }

  for (let mo = 0; mo < 24; mo++) {
    const base = Date.UTC(2025 + Math.floor(mo / 12), mo % 12, 3, 8);
    invoice('internet', base + DAY, SUPPLIERS.internet.monthly, `שירותי אינטרנט לחודש ${HE_MONTH[mo % 12]}`, { pay: mo === 23 ? 'unpaid' : 'normal' });
    invoice('gym', base + 2 * DAY, SUPPLIERS.gym.monthly, `מנוי חודשי ${HE_MONTH[mo % 12]}`, { lang: R() < 0.3 ? 'en' : 'he' });
    invoice('lease', base + 4 * DAY, SUPPLIERS.lease.monthly, `דמי ליסינג חודשיים - רכב משפחתי דגם קוסמוס`, { pay: 'normal' });
    if (mo % 3 === 0) invoice('accountant', base + 9 * DAY, 1450, `שכר טרחה רבעוני ודיווח מע"מ`);
    if (mo % 2 === 0) {
      invoice('arnona', base + 6 * DAY, mo < 1 ? 1124 : mo < 6 ? 1287 : 1161, `ארנונה לתקופה ${HE_MONTH[mo % 12]}-${HE_MONTH[(mo + 1) % 12]}`);
      invoice('energy', base + 11 * DAY, 380 + between(0, 320) + 0.6, `צריכת חשמל דו-חודשית`, { typo: R() < 0.15 });
      invoice('water', base + 12 * DAY, 140 + between(0, 160) + 0.2, `צריכת מים דו-חודשית`);
    }
    if (mo < 23) invoice('gardener', base + 15 * DAY, 300, `טיפול חודשי בגינה`, { pay: mo === 20 ? 'unpaid' : 'normal' });
    else invoice('gardener', base + 15 * DAY, 300, `טיפול חודשי בגינה`, { pay: 'unpaid' });
  }
  const jobs = [];
  for (const [key, n, lo, hi] of [['plumber', 7, 350, 1800], ['electric', 4, 450, 2400], ['dentist', 3, 600, 1500], ['school', 5, 120, 380]]) {
    for (let i = 0; i < n; i++) {
      const at = START + between(10, 715) * DAY;
      const amt = between(lo, hi) + (R() < 0.5 ? 0 : 0.5);
      const unpaid = (key === 'electric' && i === n - 1) || (key === 'plumber' && i === 2) || (key === 'dentist' && i === 1);
      const what = SUPPLIERS[key].words ? pick(SUPPLIERS[key].words) : key === 'dentist' ? pick(['טיפול שורש', 'סתימה ובדיקה', 'ניקוי אבנית וצילום']) : pick(['טיול שנתי שכבת ד', 'סל תרבות', 'הצגה בבית הספר', 'מסיבת סוף שנה']);
      jobs.push({ key, ...invoice(key, at, amt, what, { pay: unpaid ? 'unpaid' : R() < 0.25 ? 'rounded' : 'normal', typo: R() < 0.1, lang: R() < 0.2 ? 'en' : 'he' }) });
    }
  }
  for (const y of [2025, 2026]) invoice('insurance', Date.UTC(y, 2, 20, 9), 3870, `פוליסת ביטוח רכב מקיף לשנת ${y}`);
  // forwarded copies to the accountant (near-duplicates)
  for (const inv of gold.invoices.filter((i) => i.key === 'plumber' || i.key === 'electric').slice(0, 8)) {
    const src = mails.find((m) => m.id === inv.msg);
    mail({ from: meAddr, to: [[SUPPLIERS.accountant.he, SUPPLIERS.accountant.email]], at: src.at + DAY, subject: `Fwd: ${src.subject}`, body: `לידיעתך, להוצאות העסק.\n\n---------- Forwarded message ----------\n${src.body}` });
  }

  // ---------- arnona appeal story ----------
  const A = SUPPLIERS.arnona;
  const s1 = mail({ from: [A.he, A.email], to: [meAddr], at: Date.UTC(2025, 1, 3, 9), subject: 'עדכון שטח הנכס לחיוב ארנונה', body: 'שלום רב,\nבעקבות מדידה חוזרת עודכן שטח הנכס ברחוב הזית 14 ל-112 מ"ר (במקום 96 מ"ר). החיוב הדו-חודשי החדש: 1,287.00 ₪.\nניתן להגיש השגה תוך 90 יום.\nמחלקת הגבייה, עיריית נחל-שקד' });
  const s2 = mail({ from: meAddr, to: [[A.he, A.email]], at: Date.UTC(2025, 1, 20, 18), subject: 'השגה על חיוב הארנונה - הזית 14', body: 'שלום,\nאני מגישה בזאת השגה על קביעת השטח. לפי תוכנית ההיתר שטח הדירה 96 מ"ר והמרפסת אינה מקורה. מצורף מסמך ההשגה ותוכנית הדירה.\nבברכה, נועה ברקת', reply: null, attachments: ['השגה-ארנונה-2025.docx'] });
  const s3 = mail({ from: [A.he, A.email], to: [meAddr], at: Date.UTC(2025, 2, 5, 10), subject: 'Re: השגה על חיוב הארנונה - הזית 14', body: 'השגתך התקבלה ונרשמה בתיק מספר 2025-0317. נעדכן אותך במועד הדיון.', reply: s2 });
  const s4 = mail({ from: [A.he, A.email], to: [meAddr], at: Date.UTC(2025, 3, 28, 11), subject: 'זימון לדיון בהשגה - תיק 2025-0317', body: 'הנך מוזמנת לדיון בהשגה ביום 14/05/2025 בשעה 10:30, בניין העירייה קומה 2.', reply: s3 });
  events.push({ uid: 'arnona-hearing-2025@synthetic.example', at: Date.UTC(2025, 4, 14, 7, 30), dur: 60, title: 'דיון בהשגה על הארנונה - עיריית נחל-שקד', desc: 'תיק 2025-0317. להביא תוכנית דירה והיתר בנייה.', loc: 'בניין העירייה, קומה 2' });
  const s5 = mail({ from: [A.he, A.email], to: [meAddr], at: Date.UTC(2025, 5, 10, 12), subject: 'החלטה בהשגה - תיק 2025-0317', body: 'הוחלט לקבל את ההשגה באופן חלקי. השטח לחיוב נקבע ל-101 מ"ר. החיוב הדו-חודשי המעודכן 1,161.00 ₪ והחזר בסך 846.00 ₪ יזוכה לחשבונך.', reply: s4 });
  const refund = txn('bank', Date.UTC(2025, 6, 2, 9), 'עירית נחל שקד החזר ארנונה', 846, true);
  files.push({ path: 'מסמכים/השגה-ארנונה-2025.docx', at: Date.UTC(2025, 1, 19, 20), docx: ['השגה על קביעת שטח לחיוב ארנונה', 'הנכס: רחוב הזית 14, נחל-שקד', 'לטענתי השטח לחיוב הוא 96 מ"ר בלבד: המרפסת אינה מקורה ואינה נכללת בשטח.', 'מבקשת לתקן את החיוב ולהחזיר את ההפרש.'] });
  gold.stories.arnona = { items: [s1.id, s2.id, s3.id, s4.id, 'arnona-hearing-2025@synthetic.example', s5.id, txKey(refund)] };

  // ---------- car lease contract ----------
  const L = SUPPLIERS.lease;
  const l1 = mail({ from: [L.he, L.email], to: [meAddr], at: Date.UTC(2025, 0, 6, 9), subject: 'הסכם ליסינג תפעולי לחתימה', body: 'שלום נועה,\nמצורף הסכם הליסינג התפעולי לרכב משפחתי דגם קוסמוס ל-36 חודשים, 2,150 ₪ לחודש כולל ביטוח חובה ושירותי דרך, עד 20,000 ק"מ בשנה.\nנא לחתום ולהחזיר.', attachments: ['lease-agreement.pdf'] });
  const l2 = mail({ from: meAddr, to: [[L.he, L.email]], at: Date.UTC(2025, 0, 8, 19), subject: 'Re: הסכם ליסינג תפעולי לחתימה', body: 'מצורף ההסכם חתום. מתי אפשר לאסוף את הרכב?', reply: l1, attachments: ['lease-signed.pdf'] });
  files.push({ path: 'חוזים/lease-agreement-2025.txt', at: Date.UTC(2025, 0, 8, 20), text: 'OPERATING LEASE AGREEMENT\nLessor: Drachim Leasing Ltd. (fictional)\nLessee: Noa Bareket\nVehicle: family car, model Cosmos, 2025\nTerm: 36 months from 15/01/2025. Monthly payment: 2,150 ILS including compulsory insurance and roadside service.\nMileage cap: 20,000 km per year; excess 0.45 ILS per km.\nEarly termination fee: three monthly payments.' });
  files.push({ path: 'חוזים/חוזה-ליסינג-חתום.docx', at: Date.UTC(2025, 0, 8, 20, 5), docx: ['הסכם ליסינג תפעולי', 'המחכיר: ליסינג דרכים בע"מ. החוכרת: נועה ברקת.', 'תקופה: 36 חודשים. תשלום חודשי: 2,150 ש"ח.', 'החזרה מוקדמת: קנס בגובה שלושה תשלומים.'] });
  gold.lookups.push({ id: 'lease-contract', gold: [l1.id, 'file:חוזים/lease-agreement-2025.txt', 'file:חוזים/חוזה-ליסינג-חתום.docx'], q: [['find the contract about the car lease', 'en'], ['איפה החוזה של רכב הליסינג?', 'he'], ['vehicle rental agreement', 'en'], ['ההסכם על השכרת המכונית', 'he'], ['מה הקנס על החזרת הרכב לפני הזמן?', 'he'], ['how many kilometres a year am I allowed on the car?', 'en']] });
  gold.stories.lease = { items: [l1.id, l2.id] };

  // ---------- dentist story ----------
  const D = SUPPLIERS.dentist;
  const d1 = mail({ from: [D.he, D.email], to: [meAddr], at: Date.UTC(2026, 3, 2, 8), subject: 'תזכורת: תור לטיפול שורש', body: 'שלום נועה, נקבע לך תור לטיפול שורש בשן 36 ביום 16/04/2026 בשעה 17:00. עלות משוערת 1,850 ₪.' });
  events.push({ uid: 'dentist-root-2026@synthetic.example', at: Date.UTC(2026, 3, 16, 14), dur: 90, title: 'רופא שיניים - טיפול שורש (מרפאת חיוך)', desc: 'שן 36', loc: 'מרפאת שיניים חיוך' });
  const dinv = invoice('dentist', Date.UTC(2026, 3, 16, 17), 1850, 'טיפול שורש בשן 36');
  const d3 = mail({ from: meAddr, to: [[D.he, D.email]], at: Date.UTC(2026, 3, 30, 9), subject: 'כאבים אחרי טיפול השורש', body: 'שלום, עדיין יש לי כאב בצד שמאל אחרי הטיפול. אפשר לקבוע ביקורת?' });
  const d4 = mail({ from: [D.he, D.email], to: [meAddr], at: Date.UTC(2026, 4, 1, 9), subject: 'Re: כאבים אחרי טיפול השורש', body: 'נקבעה לך ביקורת ללא עלות ביום 05/05/2026 בשעה 16:00.', reply: d3 });
  events.push({ uid: 'dentist-check-2026@synthetic.example', at: Date.UTC(2026, 4, 5, 13), dur: 30, title: 'ביקורת אחרי טיפול שורש', desc: 'ללא עלות', loc: 'מרפאת שיניים חיוך' });
  gold.stories.dentist = { items: [d1.id, 'dentist-root-2026@synthetic.example', dinv.msg, d3.id, d4.id, 'dentist-check-2026@synthetic.example'] };

  // ---------- client work threads with planted promises ----------
  const PROMISE_HE = ['אשלח לך את {w} עד יום חמישי.', 'אעביר לך טיוטה של {w} עד {d}.', 'אחזור אלייך עם הצעת מחיר ל{w} עד סוף השבוע.', 'אכין את {w} ואשלח עד {d}.'];
  const PROMISE_EN = ["I'll send you the {w} by {d}.", 'I will prepare the {w} and send it by {d}.', "I'll get back to you with a quote for the {w} by Friday."];
  const DONE_HE = ['מצורפת {w} כמובטח. אשמח להערות.', 'הנה ה{w}, מצורף קובץ.', 'שלחתי את {w}, מצורף.'];
  const DONE_EN = ['As promised, the {w} is attached.', 'Please find attached the {w}.', 'Here is the {w} - attached.'];
  let pn = 0;
  for (let mo = 0; mo < 24; mo++) {
    for (const c of CLIENTS) {
      if (R() < 0.45) continue;
      const at = Date.UTC(2025 + Math.floor(mo / 12), mo % 12, between(1, 25), between(7, 16));
      const w = pick(c.work);
      const en = c.lang === 'en' || (c.lang === 'mix' && R() < 0.5);
      const ask = mail({ from: [c.contact || c.name, c.email], to: [meAddr], at, subject: en ? `${w} - next steps` : `${w} - המשך עבודה`, body: en ? `Hi Noa,\nCan we move forward with the ${w}? The client meeting is soon.\n${c.contact || c.en}` : `היי נועה,\nאפשר להתקדם עם ${w}? יש לנו פגישה בקרוב.\n${c.contact || c.name}` });
      const due = at + between(4, 10) * DAY;
      const promiseTxt = (en ? pick(PROMISE_EN) : pick(PROMISE_HE)).replace('{w}', w).replace('{d}', en ? `${EN_MONTH[new Date(due).getUTCMonth()]} ${new Date(due).getUTCDate()}` : dmy(due));
      const p = mail({ from: meAddr, to: [[c.contact || c.name, c.email]], at: at + between(2, 20) * 3600000, subject: `Re: ${ask.subject}`, body: `${en ? 'Hi' : 'היי'} ${c.contact ? c.contact.split(' ')[0] : c.name.split(' ')[0]},\n${promiseTxt}\n${en ? 'Noa' : 'נועה'}`, reply: ask });
      const r = R();
      const late = at + between(2, 9) * DAY > END - 30 * DAY;
      let status = 'open';
      if (!late && r < 0.58) {
        mail({ from: meAddr, to: [[c.contact || c.name, c.email]], at: due - between(0, 2) * DAY, subject: `Re: ${ask.subject}`, body: (en ? pick(DONE_EN) : pick(DONE_HE)).replace('{w}', w), reply: p, attachments: [`${w.replace(/\s+/g, '-')}.pdf`] });
        status = 'done';
      } else if (!late && r < 0.68) {
        mail({ from: [c.contact || c.name, c.email], to: [meAddr], at: due - DAY, subject: `Re: ${ask.subject}`, body: en ? `Noa, please cancel the ${w}, it's no longer needed.` : `נועה, אפשר לבטל את ${w}, זה כבר לא רלוונטי.`, reply: p });
        status = 'cancelled';
      } else if (R() < 0.5) {
        mail({ from: [c.contact || c.name, c.email], to: [meAddr], at: due + 3 * DAY, subject: `Re: ${ask.subject}`, body: en ? `Hi Noa, any news about the ${w}?` : `היי נועה, יש חדש לגבי ${w}?`, reply: p });
      }
      gold.promises.push({ id: `p${++pn}`, client: c.key, person: c.name, person_en: c.en, msg: p.id, at: p.at, what: w, status, lang: en ? 'en' : 'he' });
      // income for done work
      if (status === 'done' && R() < 0.7) txn('bank', due + between(5, 30) * DAY, `העברה מ-${c.name}`, between(8, 45) * 100, true);
    }
  }
  // promises made TO me by suppliers
  for (let i = 0; i < 10; i++) {
    const key = pick(['plumber', 'electric', 'tchelet']);
    const s = SUPPLIERS[key] || { he: 'סטודיו תכלת', email: 'info@tchelet.example' };
    const at = START + between(30, 650) * DAY;
    const q = mail({ from: meAddr, to: [[s.he, s.email]], at, subject: 'בקשה להצעת מחיר', body: 'שלום, אשמח להצעת מחיר לעבודה בבית בחודש הבא. תודה, נועה' });
    const pr = mail({ from: [s.he, s.email], to: [meAddr], at: at + DAY, subject: 'Re: בקשה להצעת מחיר', body: 'שלום נועה, נשלח לך הצעת מחיר מסודרת עד יום ראשון.', reply: q });
    const kept = R() < 0.6;
    if (kept) mail({ from: [s.he, s.email], to: [meAddr], at: at + 4 * DAY, subject: 'Re: בקשה להצעת מחיר', body: 'מצורפת הצעת המחיר כפי שסיכמנו.', reply: pr, attachments: ['quote.pdf'] });
    gold.promises.push({ id: `pin${i}`, inbound: true, msg: pr.id, at: pr.at, status: kept ? 'done' : 'open', person: s.he });
  }

  // ---------- friends / family threads; questions left unanswered ----------
  const CHAT_HE = ['מה שלומך? מזמן לא דיברנו.', 'ראית את התמונות מהטיול?', 'תגידי, את באה ביום שישי לארוחה?', 'יש לך המלצה על מסעדה טובה בעיר?', 'מזל טוב על הפרויקט החדש!', 'אפשר לשאול את המקדחה שלך בסופ"ש?', 'הילדים רוצים להיפגש בחופש, מתאים לכם?'];
  const CHAT_EN = ['How are you doing? Long time no talk.', 'Are you coming to the reunion next month?', 'Can you recommend a good printer for posters?', 'Loved the photos from the trip!'];
  const REPLY_HE = ['בטח, נשמח!', 'כן, נדבר מחר.', 'תודה רבה! נתראה.', 'לא בטוחה, אעדכן.'];
  gold.unanswered = [];
  for (let i = 0; i < 330; i++) {
    const [fn, fe] = pick(FRIENDS);
    const en = fe.endsWith('.org');
    const at = START + R() * (END - START - 5 * DAY);
    const body = en ? pick(CHAT_EN) : pick(CHAT_HE);
    const m = mail({ from: [fn, fe], to: [meAddr], at, subject: en ? pick(['Hi!', 'Quick question', 'Catching up']) : pick(['היי', 'שאלה קטנה', 'מה נשמע', 'סופ"ש']), body: `${body}\n${fn.split(' ')[0]}` });
    const answer = R() < 0.82;
    if (answer) {
      const r1 = mail({ from: meAddr, to: [[fn, fe]], at: at + between(1, 40) * 3600000, subject: `Re: ${m.subject}`, body: en ? 'Sure, sounds great!' : pick(REPLY_HE), reply: m });
      if (R() < 0.4) mail({ from: [fn, fe], to: [meAddr], at: r1.at + DAY / 2, subject: `Re: ${m.subject}`, body: en ? 'Great, see you.' : 'מעולה, נתראה.', reply: r1 });
    } else if (body.includes('?') && at < END - 10 * DAY) gold.unanswered.push(m.id);
  }

  // ---------- school ----------
  const S = SUPPLIERS.school;
  for (let w = 0; w < 104; w += 1) {
    const at = START + w * 7 * DAY + 2 * DAY;
    const month = new Date(at).getUTCMonth();
    if (month === 6 || month === 7) continue;
    mail({ from: [S.he, S.email], to: [meAddr], at, subject: `עדכון שבועי מכיתה ד'${w % 2 ? '2' : '1'}`, body: pick(['השבוע למדנו על מחזור המים בטבע.', 'תזכורת: יש להביא כובע ובקבוק מים לטיול.', 'מבחן בחשבון ביום שלישי.', 'תודה להורים שהתנדבו לקישוט הכיתה.']) });
  }
  const pm = [];
  for (const [y, mo, d] of [[2025, 0, 22], [2025, 10, 19], [2026, 0, 21], [2026, 10, 18]]) {
    const at = Date.UTC(y, mo, d, 16);
    const uid = `parents-${y}-${mo + 1}@synthetic.example`;
    events.push({ uid, at, dur: 20, title: 'אסיפת הורים - בית ספר אלונים', desc: 'פגישה אישית עם המחנכת', loc: 'בית ספר אלונים, כיתה ד' });
    pm.push({ uid, at });
  }
  gold.events.push({ id: 'parents', uids: pm.map((p) => p.uid), q: [['מתי אסיפת ההורים בנובמבר 2026?', 'he', '2026-11-01', '2026-11-30', 3], ['when was the parent-teacher meeting in January 2025?', 'en', '2025-01-01', '2025-01-31', 0], ['פגישה עם המחנכת של הילד', 'he', null, null, null], ['school meeting with the teacher', 'en', null, null, null]] });

  // ---------- newsletters / promos / bank notices ----------
  for (let i = 0; i < 1020; i++) {
    const [n, e, subs] = pick(NEWSLETTERS);
    mail({ from: [n, e], to: [meAddr], at: START + R() * (END - START), subject: pick(subs), body: `${pick(subs)}\nלהסרה מרשימת התפוצה לחצו כאן · unsubscribe` });
  }
  for (let mo = 0; mo < 24; mo++) {
    const at = Date.UTC(2025 + Math.floor(mo / 12), mo % 12, 1, 6);
    mail({ from: ['בנק הגליל הדמיוני', 'notices@galil-bank.example'], to: [meAddr], at, subject: 'דף חשבון חודשי זמין לצפייה', body: 'דף החשבון החודשי שלך זמין באתר הבנק. אין להשיב להודעה זו.' });
    if (mo % 6 === 3) mail({ from: ['בנק הגליל הדמיוני', 'notices@galil-bank.example'], to: [meAddr], at: at + 10 * DAY, subject: 'עדכון תנאי ניהול חשבון', body: 'החל מהחודש הבא דמי ניהול החשבון יעודכנו ל-12.90 ש"ח לחודש.' });
  }
  // extra work mails (no promise) to reach volume
  for (let i = 0; i < 420; i++) {
    const c = pick(CLIENTS);
    const at = START + R() * (END - START);
    const en = c.lang === 'en';
    const m = mail({ from: [c.contact || c.name, c.email], to: [meAddr], at, subject: en ? `Re: ${pick(c.work)} feedback` : `הערות על ${pick(c.work)}`, body: en ? pick(['The colors look great, small fix on the logo size.', 'Team loved it. Can the font be a bit bolder.', 'We approved the draft.']) : pick(['הצבעים יפים, רק להגדיל קצת את הלוגו.', 'אהבנו מאוד. אפשר פונט קצת יותר עבה.', 'מאושר מבחינתנו.']) });
    if (R() < 0.6) mail({ from: meAddr, to: [[c.contact || c.name, c.email]], at: at + 5 * 3600000, subject: `Re: ${m.subject}`, body: en ? 'Thanks, noted.' : 'תודה, רשמתי.', reply: m });
  }
  // the same mails exported twice (duplicates in the mbox)
  const dupes = mails.filter((_m, i) => i % 97 === 0).map((m) => ({ ...m, dup: true }));

  // ---------- noise transactions ----------
  const SHOPS = [['סופר השכונה', 'card', 60, 480], ['תחנת דלק הדרך', 'card', 150, 320], ['בית מרקחת הגפן', 'card', 25, 180], ['קפה פינתי', 'card', 18, 95], ['SHOPNET*ORDER', 'card', 40, 900], ['מסעדת הזית', 'card', 120, 420], ['חנות צעצועים קשת', 'card', 50, 260], ['חניון מרכז העיר', 'card', 12, 40]];
  for (let t = START; t < END; t += DAY) {
    const n = R() < 0.8 ? between(1, 3) : 0;
    for (let i = 0; i < n; i++) { const [d, s, lo, hi] = pick(SHOPS); txn(s, t + between(8, 20) * 3600000, d, between(lo, hi) + Math.round(R() * 99) / 100); }
  }
  for (let mo = 0; mo < 24; mo++) {
    const at = Date.UTC(2025 + Math.floor(mo / 12), mo % 12, 10, 9);
    txn('bank', at, 'חיוב כרטיס אשראי', between(3000, 7000));
    txn('bank', at + DAY, 'עמלת ניהול חשבון', 12.9);
    txn('bank', at + 2 * DAY, 'ביטוח לאומי עצמאים', 980);
  }

  // ---------- calendar: meetings, gym, birthdays; reminders ----------
  for (let i = 0; i < 260; i++) {
    const c = pick(CLIENTS);
    const at = START + between(0, 725) * DAY + between(7, 16) * 3600000;
    events.push({ uid: `meet-${i}@synthetic.example`, at, dur: 60, title: R() < 0.5 ? `פגישה עם ${c.name} - ${pick(c.work)}` : `Call: ${c.en} - ${pick(c.work)}`, desc: R() < 0.3 ? 'להביא סקיצות מודפסות' : '', loc: R() < 0.5 ? 'זום' : 'בית קפה במרכז' });
  }
  events.push({ uid: 'gym-weekly@synthetic.example', at: Date.UTC(2025, 0, 6, 17), dur: 60, title: 'אימון - סטודיו כושר גבעה', rrule: 'FREQ=WEEKLY;BYDAY=MO', desc: '', loc: 'סטודיו כושר גבעה' });
  for (const [n, m, d] of [['יום הולדת לאמא', 3, 12], ['יום הולדת לתמר', 8, 2], ['יום נישואין', 5, 20]]) for (const y of [2025, 2026]) events.push({ uid: `bday-${n}-${y}@synthetic.example`, at: Date.UTC(y, m, d, 0), allDay: true, title: n });
  for (const j of jobs.filter((x) => x.key === 'plumber' || x.key === 'electric')) events.push({ uid: `job-${j.msg.slice(1, 12)}@synthetic.example`, at: j.at - DAY, dur: 120, title: `${SUPPLIERS[j.key].he} - ${j.what}`, desc: 'ביקור טכנאי בבית', loc: 'בית' });
  const remWords = [['לחדש רישיון רכב', 'renew car licence'], ['לשלם קנס חניה', 'pay parking fine'], ['להזמין תור לרופא משפחה', 'book GP appointment'], ['לשלוח דוח שנתי לרואה החשבון', 'send annual report to accountant'], ['לקנות מתנה לתמר', 'buy a gift for Tamar'], ['לבדוק החזר ארנונה', 'check arnona refund']];
  for (let i = 0; i < 60; i++) {
    const [he, en] = pick(remWords);
    const at = START + between(0, 725) * DAY;
    todos.push({ uid: `todo-${i}@synthetic.example`, at, title: R() < 0.7 ? he : en, done: at < END - 20 * DAY && R() < 0.7 });
  }

  // ---------- files ----------
  const FILE_TOPICS = [['הצעת מחיר', 'quote'], ['בריף עיצוב', 'design brief'], ['סיכום פגישה', 'meeting notes'], ['רשימת משימות', 'todo list']];
  for (let i = 0; i < 190; i++) {
    const c = pick(CLIENTS);
    const [he, en] = pick(FILE_TOPICS);
    const at = START + between(0, 725) * DAY;
    const isEn = c.lang === 'en';
    const w = pick(c.work);
    const path = `לקוחות/${c.key}/${isEn ? en.replace(/ /g, '-') : he.replace(/ /g, '-')}-${i}.${R() < 0.5 ? 'md' : 'txt'}`;
    const body = isEn ? `# ${en}: ${w}\nClient: ${c.en}\nDate: ${fmtD(at)}\nScope: ${w}, two rounds of changes.\nPrice: ${between(15, 60) * 100} ILS + VAT.` : `# ${he}: ${w}\nלקוח: ${c.name}\nתאריך: ${dmy(at)}\nהיקף: ${w}, שני סבבי תיקונים.\nמחיר: ${between(15, 60) * 100} ש"ח + מע"מ.`;
    files.push({ path, at, text: body, meta: { client: c.key, topic: en, topic_he: he, work: w } });
  }
  files.push({ path: 'בית/אחריות-מקרר.txt', at: Date.UTC(2025, 4, 2), text: 'תעודת אחריות: מקרר 4 דלתות, אחריות לשלוש שנים מיום הרכישה 02/05/2025. מספר סידורי 7781-22.' });
  gold.lookups.push({ id: 'fridge-warranty', gold: ['file:בית/אחריות-מקרר.txt'], q: [['עד מתי האחריות על המקרר?', 'he'], ['refrigerator guarantee certificate', 'en'], ['תעודת אחריות למוצר חשמלי במטבח', 'he']] });
  const pdfFixture = join(HERE, '..', '..', '..', 'test', 'fixtures', 'hebrew-invoice.pdf');
  if (existsSync(pdfFixture)) files.push({ path: 'סריקות/invoice-scan.pdf', at: Date.UTC(2026, 1, 1), copy: pdfFixture });

  // ---------- write everything ----------
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const toRaw = (m) => {
    const to = m.to.map(([n, e]) => addr(n, e)).join(', ');
    const head = [`From: ${addr(m.from[0], m.from[1])}`, `To: ${to}`, `Subject: ${b64w(m.subject)}`, `Date: ${new Date(m.at).toUTCString().replace('GMT', '+0000')}`, `Message-ID: ${m.id}`, m.irt ? `In-Reply-To: ${m.irt}` : null, m.refs.length ? `References: ${m.refs.join(' ')}` : null, 'MIME-Version: 1.0'].filter(Boolean);
    const bodyPart = m.enc === 'base64' ? ['Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', Buffer.from(m.body).toString('base64').replace(/.{76}/g, '$&\n')] : ['Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: 8bit', '', m.body.replace(/^From /gm, '>From ')];
    let rawMsg;
    if (m.attachments.length) {
      const bd = `b${m.id.length}x${mid}`;
      rawMsg = [...head, `Content-Type: multipart/mixed; boundary="${bd}"`, '', `--${bd}`, ...bodyPart, ...m.attachments.flatMap((a) => [`--${bd}`, `Content-Type: application/octet-stream; name="${b64w(a)}"`, `Content-Disposition: attachment; filename="${b64w(a)}"`, 'Content-Transfer-Encoding: base64', '', Buffer.from('synthetic attachment').toString('base64')]), `--${bd}--`, ''].join('\n');
    } else rawMsg = [...head, ...bodyPart, ''].join('\n');
    return `From MAILER-DAEMON ${asctime(m.at)}\n${rawMsg}\n`;
  };
  const all = [...mails, ...dupes].sort((a, b) => a.at - b.at);
  writeFileSync(join(outDir, 'mail.mbox'), all.map(toRaw).join(''));

  const icsDate = (t) => new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const esc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/([,;])/g, '\\$1');
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//synthetic//archive//EN'];
  for (const e of events) {
    ics.push('BEGIN:VEVENT', `UID:${e.uid}`, e.allDay ? `DTSTART;VALUE=DATE:${fmtD(e.at).replace(/-/g, '')}` : `DTSTART:${icsDate(e.at)}`, e.allDay ? null : `DTEND:${icsDate(e.at + (e.dur || 60) * 60000)}`, `SUMMARY:${esc(e.title)}`, e.desc ? `DESCRIPTION:${esc(e.desc)}` : null, e.loc ? `LOCATION:${esc(e.loc)}` : null, e.rrule ? `RRULE:${e.rrule}` : null, e.allDay ? 'RRULE:FREQ=YEARLY' : null, 'END:VEVENT');
  }
  ics.push('END:VCALENDAR');
  writeFileSync(join(outDir, 'calendar.ics'), ics.filter((x) => x != null && !(x === 'RRULE:FREQ=YEARLY')).join('\r\n'));
  const rem = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//synthetic//reminders//EN'];
  for (const t of todos) rem.push('BEGIN:VTODO', `UID:${t.uid}`, `DUE:${icsDate(t.at)}`, `SUMMARY:${esc(t.title)}`, `STATUS:${t.done ? 'COMPLETED' : 'NEEDS-ACTION'}`, 'END:VTODO');
  rem.push('END:VCALENDAR');
  writeFileSync(join(outDir, 'reminders.ics'), rem.join('\r\n'));

  const vcf = [];
  for (const c of CLIENTS) vcf.push('BEGIN:VCARD', 'VERSION:3.0', `FN:${c.contact || c.name}`, `EMAIL:${c.email}`, c.contact ? `ORG:${c.name}` : null, c.en !== c.name && !c.contact ? `NICKNAME:${c.en}` : null, 'END:VCARD');
  for (const [n, e] of FRIENDS) vcf.push('BEGIN:VCARD', 'VERSION:3.0', `FN:${n}`, `EMAIL:${e}`, 'END:VCARD');
  for (const s of Object.values(SUPPLIERS)) vcf.push('BEGIN:VCARD', 'VERSION:3.0', `FN:${s.he}`, `ORG:${s.he}`, `EMAIL:${s.email}`, 'END:VCARD');
  for (let i = 0; i < 25; i++) vcf.push('BEGIN:VCARD', 'VERSION:3.0', `FN:${pick(['רון', 'גלית', 'אסף', 'הילה', 'Ben', 'Sara', 'יעל', 'עידו'])} ${pick(['כהן-ים', 'שדמה', 'Morgan', 'ארזי', 'ניר-טל'])} ${i}`, `TEL:+972-5${between(0, 9)}-${between(1000000, 9999999)}`, 'END:VCARD');
  writeFileSync(join(outDir, 'contacts.vcf'), vcf.filter(Boolean).join('\r\n'));

  const card = txns.filter((t) => t.src === 'card').sort((a, b) => a.at - b.at);
  const bank = txns.filter((t) => t.src === 'bank').sort((a, b) => a.at - b.at);
  const csvq = (s) => (/[",\n]/.test(String(s)) ? `"${String(s).replace(/"/g, '""')}"` : String(s));
  for (const y of [2025, 2026]) {
    const rows = [['תאריך עסקה', 'שם בית העסק', 'סכום עסקה', 'מטבע', 'סכום חיוב', 'תאריך חיוב', 'הערות']];
    for (const t of card.filter((x) => new Date(x.at).getUTCFullYear() === y)) rows.push([dmy(t.at), t.desc, money(t.amount), '₪', money(t.amount), dmy(t.at + 20 * DAY), t.note]);
    writeFileSync(join(outDir, `card-${y}.csv`), `\uFEFF${rows.map((r) => r.map(csvq).join(',')).join('\r\n')}\r\n`);
  }
  const bankRows = (list) => list.map((t) => [dmy(t.at), t.desc, String(between(100000, 999999)), t.credit ? '' : t.amount.toFixed(2), t.credit ? t.amount.toFixed(2) : '']);
  const bh = ['תאריך', 'תיאור', 'אסמכתא', 'חובה', 'זכות'];
  writeFileSync(join(outDir, 'bank-2025.csv'), [bh, ...bankRows(bank.filter((t) => new Date(t.at).getUTCFullYear() === 2025))].map((r) => r.map(csvq).join(',')).join('\n'));
  writeFileSync(join(outDir, 'bank-2026.xlsx'), xlsx([bh, ...bankRows(bank.filter((t) => new Date(t.at).getUTCFullYear() === 2026))]));

  for (const f of files) {
    const p = join(outDir, 'files', f.path);
    mkdirSync(dirname(p), { recursive: true });
    if (f.copy) copyFileSync(f.copy, p);
    else writeFileSync(p, f.docx ? docx(f.docx) : f.text);
    utimesSync(p, new Date(f.at), new Date(f.at));
  }

  gold.counts = { mails: all.length, unique_mails: mails.length, transactions: txns.length, events: events.length, reminders: todos.length, files: files.length, contacts: vcf.filter((x) => x === 'BEGIN:VCARD').length };
  gold.txKeys = { supplierCard: Object.fromEntries(Object.entries(SUPPLIERS).map(([k, s]) => [k, s.card])) };
  gold.suppliers = Object.fromEntries(Object.entries(SUPPLIERS).map(([k, s]) => [k, { he: s.he, email: s.email, card: s.card, ask: s.ask, cash: Boolean(s.cash) }]));
  gold.txns = txns.map((t) => ({ key: txKey(t), src: t.src, at: t.at, desc: t.desc, amount: t.amount, credit: t.credit }));
  gold.clients = CLIENTS.map((c) => ({ key: c.key, name: c.name, en: c.en, email: c.email, contact: c.contact || null }));
  gold.files = files.filter((f) => f.meta).map((f) => ({ path: f.path, at: f.at, ...f.meta }));
  gold.jobs = jobs.map((j) => ({ key: j.key, msg: j.msg, at: j.at, amount: j.amount, what: j.what }));
  writeFileSync(join(outDir, 'gold.json'), JSON.stringify(gold, null, 1));
  return gold;
}

function asctime(t) {
  const d = new Date(t);
  const [wd, , mon, , time] = d.toUTCString().split(' ');
  return `${wd.slice(0, 3)} ${mon} ${String(d.getUTCDate()).padStart(2, ' ')} ${time} ${d.getUTCFullYear()}`;
}

function xlsx(rows) {
  const cell = (v) => (/^-?\d+(\.\d+)?$/.test(v) ? `<c><v>${v}</v></c>` : `<c t="inlineStr"><is><t>${String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;')}</t></is></c>`);
  const sheet = `<?xml version="1.0"?><worksheet><sheetData>${rows.map((r) => `<row>${r.map((v) => (v === '' ? '<c t="inlineStr"><is><t></t></is></c>' : cell(v))).join('')}</row>`).join('')}</sheetData></worksheet>`;
  return zip({ '[Content_Types].xml': '<Types/>', 'xl/worksheets/sheet1.xml': sheet });
}

function docx(paragraphs) {
  const body = paragraphs.map((p) => `<w:p><w:r><w:t>${p.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</w:t></w:r></w:p>`).join('');
  return zip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': `<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>` });
}

function zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.from(content);
    const data = deflateRawSync(raw);
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const out = process.argv[2];
  if (!out) throw new Error('usage: generate.js <out-dir> [--seed N]');
  const i = process.argv.indexOf('--seed');
  const g = generate(out, { seed: i > 0 ? Number(process.argv[i + 1]) : 7 });
  console.log(JSON.stringify(g.counts));
}
