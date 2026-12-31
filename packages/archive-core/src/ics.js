// ICS (events + to-dos) and time-zone helpers. Pure: text in, records out.
// Recurrence expansion is intentionally NOT included (the archive keeps the
// first occurrence of a series and the RRULE as text).

const MAX_EVENTS = 5000;
const MAX_EXDATES = 500;

const FORMATTERS = new Map();
function formatter(tz) {
  let f = FORMATTERS.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    if (FORMATTERS.size > 50) FORMATTERS.clear();
    FORMATTERS.set(tz, f);
  }
  return f;
}

function parts(t, tz) {
  const out = {};
  for (const x of formatter(tz).formatToParts(new Date(t))) if (x.type !== 'literal') out[x.type] = x.value;
  return out;
}

function tzOffset(t, tz) {
  const p = parts(t, tz);
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(t / 1000) * 1000;
}

// Wall-clock fields in `tz` -> UTC ms.
export function zonedToUtc({ y, mo, d, h = 0, mi = 0, s = 0 }, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  let utc = guess - tzOffset(guess, tz);
  utc = guess - tzOffset(utc, tz);
  return utc;
}

function unfold(text) {
  return String(text).replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
}

function unescapeText(v) {
  return v.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');
}

function parseProp(line) {
  const c = line.indexOf(':');
  if (c < 0) return null;
  const [name, ...params] = line.slice(0, c).split(';');
  const p = {};
  for (const x of params) {
    const i = x.indexOf('=');
    if (i > 0) p[x.slice(0, i).toUpperCase()] = x.slice(i + 1).replace(/^"|"$/g, '');
  }
  return { name: name.toUpperCase(), params: p, value: line.slice(c + 1) };
}

function parseDate(prop, defaultTz) {
  const v = prop.value.trim();
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/);
  if (!m) throw new Error(`bad date ${v}`);
  const fields = { y: +m[1], mo: +m[2], d: +m[3], h: +(m[4] || 0), mi: +(m[5] || 0), s: +(m[6] || 0) };
  if (fields.y < 1 || fields.mo < 1 || fields.mo > 12 || fields.d < 1 || fields.h > 23 || fields.mi > 59 || fields.s > 60
    || new Date(Date.UTC(fields.y, fields.mo - 1, fields.d)).getUTCDate() !== fields.d) throw new Error(`bad date ${v}`);
  const allDay = prop.params.VALUE === 'DATE' || !m[4];
  return { fields, allDay, tz: m[7] ? 'UTC' : prop.params.TZID || defaultTz };
}

const toUtc = (dt) => (dt.tz === 'UTC' ? Date.UTC(dt.fields.y, dt.fields.mo - 1, dt.fields.d, dt.fields.h, dt.fields.mi, dt.fields.s) : zonedToUtc(dt.fields, dt.tz));

// Parses VEVENT and VTODO blocks. Returns [{ type:'event'|'todo', uid, summary,
// description, location, start (ms UTC), end, all_day, rrule, attendees[], done, due }]
export function parseIcs(text, tz = 'UTC') {
  const out = [];
  let cur = null;
  for (const line of unfold(text)) {
    if (line === 'BEGIN:VEVENT' || line === 'BEGIN:VTODO') {
      if (out.length >= MAX_EVENTS) break;
      cur = { type: line === 'BEGIN:VEVENT' ? 'event' : 'todo', attendees: [], exdates: [] };
    } else if ((line === 'END:VEVENT' || line === 'END:VTODO') && cur) {
      out.push(cur);
      cur = null;
    } else if (cur) {
      const p = parseProp(line);
      if (!p) continue;
      try {
        if (p.name === 'DTSTART') cur.dtstart = parseDate(p, tz);
        else if (p.name === 'DTEND') cur.dtend = parseDate(p, tz);
        else if (p.name === 'DUE') cur.due = parseDate(p, tz);
        else if (p.name === 'SUMMARY') cur.summary = unescapeText(p.value);
        else if (p.name === 'DESCRIPTION') cur.description = unescapeText(p.value);
        else if (p.name === 'LOCATION') cur.location = unescapeText(p.value);
        else if (p.name === 'UID') cur.uid = p.value;
        else if (p.name === 'STATUS') cur.status = p.value.trim().toUpperCase();
        else if (p.name === 'ATTENDEE') { const m = p.value.match(/^mailto:(.+)$/i); if (m) cur.attendees.push(m[1].trim().toLowerCase()); }
        else if (p.name === 'RRULE') cur.rrule = Object.fromEntries(p.value.split(';').map((x) => x.split('=')).map(([k, v]) => [k.toUpperCase(), v]));
        else if (p.name === 'EXDATE') for (const v of p.value.split(',').slice(0, MAX_EXDATES)) { if (cur.exdates.length < MAX_EXDATES) cur.exdates.push(toUtc(parseDate({ ...p, value: v }, tz))); }
      } catch {
        // a malformed property is skipped; the item stays
      }
    }
  }
  return out.map((e) => {
    const s = e.type === 'todo' ? (e.due || e.dtstart) : e.dtstart;
    return {
      type: e.type, uid: e.uid || null, summary: e.summary || '', description: e.description || '', location: e.location || null,
      start: s ? toUtc(s) : null, start_fields: s ? s.fields : null, start_tz: s ? s.tz : null, end: e.dtend ? toUtc(e.dtend) : null, all_day: Boolean(s?.allDay), rrule: e.rrule || null,
      attendees: e.attendees, done: e.status === 'COMPLETED', due: e.due ? toUtc(e.due) : null,
    };
  });
}
