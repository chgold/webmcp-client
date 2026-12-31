// 200 evaluation questions with gold answers, built from the synthetic
// dataset's planted facts. Each question carries the tool call a desktop AI
// client would make for it (the question text itself is the search query;
// dates are passed only when the question names them), so the numbers measure
// the archive, not a model.
const HE_MONTH = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];
const EN_MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const ymd = (t) => new Date(t).toISOString().slice(0, 10);
const monthRange = (t) => {
  const d = new Date(t);
  return [ymd(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)), ymd(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0))];
};

const JOB_PARAPHRASE = {
  'תיקון נזילה במטבח': ['the leak under the kitchen sink', 'מים שדלפו במטבח'],
  'החלפת ברז באמבטיה': ['new bathroom faucet', 'ברז חדש בחדר הרחצה'],
  'פתיחת סתימה בכיור': ['blocked sink', 'הכיור שהיה סתום'],
  'החלפת דוד מים': ['water heater replacement', 'הבוילר החדש'],
  'תיקון ניאגרה': ['toilet flush repair', 'השירותים שלא הורידו מים'],
  'איתור נזילה בקיר': ['finding the leak in the wall', 'רטיבות בקיר'],
  'התקנת שקע במרפסת': ['outdoor socket on the balcony', 'נקודת חשמל במרפסת'],
  'החלפת לוח חשמל': ['new fuse box', 'ארון החשמל החדש'],
  'תיקון קצר בסלון': ['short circuit in the living room', 'החשמל שקפץ בסלון'],
  'התקנת גוף תאורה': ['installing a ceiling lamp', 'מנורה חדשה בתקרה'],
  'טיפול שורש': ['root canal', 'הטיפול בשן'],
  'סתימה ובדיקה': ['dental filling', 'בדיקה אצל רופא השיניים'],
  'ניקוי אבנית וצילום': ['teeth cleaning and x-ray', 'שיננית'],
  'טיול שנתי שכבת ד': ['the class trip payment', 'תשלום לטיול של הילד'],
  'סל תרבות': ['culture basket fee', 'תשלום תרבות לבית הספר'],
  'הצגה בבית הספר': ['school play', 'הצגה של הילדים'],
  'מסיבת סוף שנה': ['end of year party', 'מסיבה בסוף השנה'],
};

export function buildQuestions(gold) {
  const qs = [];
  const add = (q) => qs.push({ id: `q${String(qs.length + 1).padStart(3, '0')}`, ...q });
  const S = gold.suppliers;

  // 1. lookups: find a specific item, exact words and other wording
  for (const l of gold.lookups) for (const [text, lang] of l.q) add({ type: 'lookup', lang, text, call: { tool: 'search', args: { query: text } }, gold: { items: l.gold } });
  for (const j of gold.jobs) {
    const s = S[j.key];
    add({ type: 'lookup', lang: 'he', text: `החשבונית של ${s.he} על ${j.what}`, call: { tool: 'search', args: { query: `החשבונית של ${s.he} על ${j.what}` } }, gold: { items: [j.msg] } });
    const para = JOB_PARAPHRASE[j.what];
    if (para) {
      const t = `${para[0]} - how much was it?`;
      add({ type: 'lookup_paraphrase', lang: 'en', text: t, call: { tool: 'search', args: { query: t } }, gold: { items: [j.msg] } });
      add({ type: 'lookup_paraphrase', lang: 'he', text: `${para[1]} - כמה זה עלה?`, call: { tool: 'search', args: { query: `${para[1]} - כמה זה עלה?` } }, gold: { items: [j.msg] } });
    }
  }
  const seenFile = new Set();
  for (const f of gold.files) {
    const key = `${f.client}|${f.topic}|${f.work}`;
    if (seenFile.has(key) || seenFile.size >= 24) continue;
    seenFile.add(key);
    const c = gold.clients.find((x) => x.key === f.client);
    const same = gold.files.filter((x) => `${x.client}|${x.topic}|${x.work}` === key).map((x) => `file:${x.path}`);
    const en = seenFile.size % 2 === 0;
    const text = en ? `the ${f.topic} for ${c.en} about the ${f.work}` : `ה${f.topic_he} ל${c.name} על ${f.work}`;
    add({ type: 'lookup_file', lang: en ? 'en' : 'he', text, call: { tool: 'search', args: { query: text } }, gold: { items: same } });
  }

  // 2. payments: how much did I pay X in a year
  for (const [key, s] of Object.entries(S)) {
    if (!s.card) continue;
    for (const y of [2025, 2026]) {
      const lines = gold.txns.filter((t) => t.desc === s.card && !t.credit && new Date(t.at).getUTCFullYear() === y);
      if (!lines.length) continue;
      const sum = Math.round(lines.reduce((a, t) => a + t.amount, 0) * 100) / 100;
      const he = y % 2 === 1;
      const text = he ? `כמה שילמתי ל${s.ask[0]} ב-${y}?` : `how much did I pay the ${s.ask[1]} in ${y}?`;
      // an answer is found when a hit carries the payment: the card/bank line, or
      // that supplier's invoice of that year (it has the amount and is linked)
      const invs = gold.invoices.filter((i) => i.key === key && i.paid && new Date(i.at).getUTCFullYear() === y).map((i) => i.msg);
      add({ type: 'payments', lang: he ? 'he' : 'en', text, call: { tool: 'payments', args: { query: text, from: `${y}-01-01`, to: `${y}-12-31` } }, gold: { items: [...lines.map((t) => t.key), ...invs], sum } });
    }
  }

  // 3. commitments: what did I promise X in month M, and did I do it
  const outs = gold.promises.filter((p) => !p.inbound);
  const step = Math.max(1, Math.floor(outs.length / 44));
  for (let i = 0; i < outs.length && qs.filter((q) => q.type === 'commitment').length < 44; i += step) {
    const p = outs[i];
    const c = gold.clients.find((x) => x.key === p.client);
    const who = c.contact || c.name;
    const first = who.split(' ')[0];
    const d = new Date(p.at);
    const [from, to] = monthRange(p.at);
    const he = p.lang === 'he';
    const text = he ? `מה הבטחתי ל${first} ב${HE_MONTH[d.getUTCMonth()]} ${d.getUTCFullYear()} והאם עשיתי את זה?` : `what did I promise ${first} in ${EN_MONTH[d.getUTCMonth()]} ${d.getUTCFullYear()} and did I do it?`;
    add({ type: 'commitment', lang: p.lang, text, call: { tool: 'commitments', args: { person: first, from, to } }, gold: { item: p.msg, status: p.status } });
  }
  for (const p of gold.promises.filter((x) => x.inbound)) {
    const [from, to] = monthRange(p.at);
    const d = new Date(p.at);
    const name = p.person.split(' ')[0].replace(/-.*/, '') === 'גל' ? 'גל-מים' : p.person.split(' ').slice(-1)[0];
    const text = `האם ${p.person} שלחו את הצעת המחיר שהבטיחו ב${HE_MONTH[d.getUTCMonth()]} ${d.getUTCFullYear()}?`;
    add({ type: 'commitment_in', lang: 'he', text, call: { tool: 'commitments', args: { person: name, from, to } }, gold: { item: p.msg, status: p.status } });
  }

  // 4. unpaid invoices
  const unpaid = new Set(gold.unpaid);
  for (const t of ['which invoices are unpaid?', 'אילו חשבוניות עוד לא שילמתי?', 'unpaid bills', 'מה פתוח לתשלום?']) add({ type: 'unpaid_all', lang: /[a-z]/.test(t) ? 'en' : 'he', text: t, call: { tool: 'unpaid', args: {} }, gold: { items: [...unpaid] } });
  for (const [key, s] of Object.entries(S)) {
    const mine = gold.invoices.filter((i) => i.key === key);
    const open = mine.filter((i) => unpaid.has(i.msg)).map((i) => i.msg);
    if (!open.length) continue;
    add({ type: 'unpaid_supplier', lang: 'he', text: `אילו חשבוניות של ${s.he} לא שולמו?`, call: { tool: 'unpaid', args: { person: s.he } }, gold: { items: open } });
    add({ type: 'unpaid_supplier', lang: 'en', text: `unpaid invoices from ${s.email.split('@')[1].split('.')[0]}`, call: { tool: 'unpaid', args: { person: s.email } }, gold: { items: open } });
  }

  // 5. stories: what happened with ...
  const stories = {
    arnona: ['מה קרה עם ההשגה על הארנונה?', 'what happened with the arnona appeal?', 'הערעור על המיסים לעירייה', 'property tax dispute with the city', 'ההחזר מהעירייה על השטח של הדירה', 'arnona hearing outcome'],
    dentist: ['מה היה עם טיפול השורש?', 'the root canal story', 'כאבים אחרי הטיפול בשן', 'dental treatment and follow-up'],
    lease: ['הסיפור של חוזה הליסינג', 'signing the car lease', 'החתימה על הרכב החדש'],
  };
  for (const [k, texts] of Object.entries(stories)) for (const t of texts) add({ type: 'story', lang: /[a-z]/.test(t) ? 'en' : 'he', text: t, call: { tool: 'timeline', args: { topic: t } }, gold: { items: gold.stories[k].items } });

  // 6. events
  for (const e of gold.events) for (const [t, lang, from, to, idx] of e.q) add({ type: 'event', lang, text: t, call: { tool: 'search', args: { query: t, ...(from ? { from, to } : {}) } }, gold: { items: idx == null ? e.uids : [e.uids[idx]] } });
  for (const [t, lang] of [['מתי הדיון בעירייה?', 'he'], ['when is the hearing at the municipality?', 'en'], ['מתי התור לטיפול שורש?', 'he'], ['dentist appointment for the root canal', 'en'], ['ביקורת אצל רופא השיניים', 'he']]) {
    const uid = /שורש|root|dentist|רופא/i.test(t) ? (/ביקורת/.test(t) ? 'dentist-check-2026@synthetic.example' : 'dentist-root-2026@synthetic.example') : 'arnona-hearing-2025@synthetic.example';
    add({ type: 'event', lang, text: t, call: { tool: 'search', args: { query: t } }, gold: { items: [uid] } });
  }
  return qs.slice(0, 200);
}
