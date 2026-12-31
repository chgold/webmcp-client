// Minimal, dependency-free mbox / RFC 5322 parser for offline exports
// (Google Takeout "All mail Including Spam and Trash.mbox", Thunderbird).
// Reads only; never changes the file.

function decodeBytes(buf, charset = 'utf-8') {
  const cs = String(charset || 'utf-8').toLowerCase().replace(/^"|"$/g, '');
  try {
    return new TextDecoder(cs === 'iso-8859-8-i' ? 'iso-8859-8' : cs).decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

function qpBytes(s, header = false) {
  if (header) s = s.replace(/_/g, ' ');
  const out = [];
  const t = s.replace(/=\r?\n/g, '');
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(t.slice(i + 1, i + 3))) {
      out.push(parseInt(t.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const b = Buffer.from(t[i], 'latin1');
      out.push(b[0]);
    }
  }
  return Buffer.from(out);
}

export function decodeWords(v) {
  return String(v || '').replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=(\s+(?==\?))?/g, (_m, cs, enc, data) => {
    const bytes = enc.toUpperCase() === 'B' ? Buffer.from(data, 'base64') : qpBytes(data, true);
    return decodeBytes(bytes, cs);
  });
}

export function parseHeaders(text) {
  const headers = {};
  const lines = text.split(/\r?\n/);
  let cur = null;
  for (const line of lines) {
    if (/^[ \t]/.test(line) && cur) {
      headers[cur][headers[cur].length - 1] += ` ${line.trim()}`;
      continue;
    }
    const m = line.match(/^([!-9;-~]+):\s?(.*)$/);
    if (!m) continue;
    cur = m[1].toLowerCase();
    (headers[cur] ||= []).push(m[2]);
  }
  const h = {};
  for (const [k, v] of Object.entries(headers)) h[k] = k === 'received' ? v : decodeWords(/[\x80-\xff]/.test(v[0]) ? Buffer.from(v[0], 'latin1').toString('utf-8') : v[0]);
  return h;
}

function param(v, name) {
  const m = String(v || '').match(new RegExp(`${name}\\*?=\\s*("([^"]*)"|[^;\\s]+)`, 'i'));
  return m ? (m[2] ?? m[1]).replace(/^utf-8''/i, '') : null;
}

function decodeBody(raw, h) {
  const enc = String(h['content-transfer-encoding'] || '').toLowerCase().trim();
  const cs = param(h['content-type'], 'charset') || 'utf-8';
  let bytes;
  if (enc === 'base64') bytes = Buffer.from(raw.replace(/\s+/g, ''), 'base64');
  else if (enc === 'quoted-printable') bytes = qpBytes(raw);
  else bytes = Buffer.from(raw, 'latin1');
  return decodeBytes(bytes, cs);
}

export function htmlToText(html) {
  return String(html)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

// Walk MIME parts: returns { text, attachments: [{ filename, type, size }] }.
function walk(raw, h, out, depth = 0) {
  const ct = String(h['content-type'] || 'text/plain').toLowerCase();
  if (ct.startsWith('multipart/') && depth < 8) {
    const boundary = param(h['content-type'], 'boundary');
    if (!boundary) return;
    const parts = raw.split(new RegExp(`\\r?\\n?--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?\\s*\\r?\\n`));
    for (const p of parts.slice(1)) {
      const i = p.search(/\r?\n\r?\n/);
      if (i < 0) continue;
      const ph = parseHeaders(p.slice(0, i));
      walk(p.slice(i).replace(/^\r?\n\r?\n/, ''), ph, out, depth + 1);
    }
    return;
  }
  const disp = String(h['content-disposition'] || '');
  const filename = param(disp, 'filename') || param(h['content-type'], 'name');
  if (filename || /attachment/i.test(disp)) {
    out.attachments.push({ filename: decodeWords(filename || 'attachment'), type: ct.split(';')[0], size: raw.length });
    return;
  }
  if (ct.startsWith('text/plain')) out.plain.push(decodeBody(raw, h));
  else if (ct.startsWith('text/html')) out.html.push(decodeBody(raw, h));
}

export function parseMessage(rawMsg) {
  const i = rawMsg.search(/\r?\n\r?\n/);
  const head = i < 0 ? rawMsg : rawMsg.slice(0, i);
  const body = i < 0 ? '' : rawMsg.slice(i).replace(/^\r?\n\r?\n/, '');
  const h = parseHeaders(head);
  const out = { plain: [], html: [], attachments: [] };
  walk(body, h, out);
  const text = out.plain.length ? out.plain.join('\n') : htmlToText(out.html.join('\n'));
  return { headers: h, text: text.replace(/\r\n/g, '\n').trim(), attachments: out.attachments };
}

export function parseAddressList(v) {
  const out = [];
  for (const m of String(v || '').matchAll(/((?:"[^"]*"|[^<>,])*?)<([^>]+)>|([^\s,<>"]+@[^\s,<>"]+)/g)) {
    if (m[2]) {
      const name = m[1].trim().replace(/^"(.*)"$/, '$1').trim();
      out.push({ name: name || null, email: m[2].trim().toLowerCase() });
    } else out.push({ name: null, email: m[3].trim().toLowerCase() });
  }
  return out;
}

// Split an mbox file into raw messages ("From " separator lines; >From
// escaping undone).
export function* mboxMessages(text) {
  const lines = text.split(/\n/);
  let cur = null;
  let prevBlank = true;
  for (const line of lines) {
    const sep = prevBlank && (/^From \S+ .*\d{1,2}:\d{2}/.test(line) || /^From \S+\r?$/.test(line));
    prevBlank = /^\r?$/.test(line);
    if (sep) {
      if (cur) yield cur.join('\n');
      cur = [];
    } else if (cur) cur.push(line.replace(/^>(>*From )/, '$1'));
  }
  if (cur && cur.length) yield cur.join('\n');
}
