// Minimal ZIP reader for text extraction from DOCX/XLSX. Reads the central
// directory, inflates only the entries asked for, and caps both the number of
// entries and the inflated size (zip-bomb guard). Never writes to disk.
import { inflateRawSync } from 'zlib';

const MAX_ENTRIES = 2000;

export function readZipEntries(buf, wanted, { maxTotal = 20 * 1024 * 1024, maxEntry = 8 * 1024 * 1024 } = {}) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  if (count > MAX_ENTRIES) throw new Error('zip has too many entries');
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt zip directory');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf-8', p + 46, p + 46 + nlen);
    p += 46 + nlen + elen + clen;
    if (!wanted(name)) continue;
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new Error('corrupt zip entry');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + csize);
    const left = Math.min(maxTotal - total, maxEntry);
    if (usize > left) throw new Error('zip content too large when unpacked');
    let bytes;
    if (method === 0) bytes = data;
    else if (method === 8) {
      try {
        bytes = inflateRawSync(data, { maxOutputLength: Math.max(1, left) });
      } catch (e) {
        if (e.code === 'ERR_BUFFER_TOO_LARGE' || /larger than|maxOutputLength/i.test(e.message)) throw new Error('zip content too large when unpacked');
        throw e;
      }
    }
    else throw new Error(`unsupported zip compression method ${method}`);
    total += bytes.length;
    out.set(name, bytes);
  }
  return out;
}

// Text extraction is ONE linear pass over the XML (indexOf only, no
// backtracking regexes), and each XML part is capped after inflating, so a
// tiny hostile file cannot cost minutes of CPU.
export const XML_PART_MAX_BYTES = 8 * 1024 * 1024;

function xmlText(s) {
  if (s.indexOf('&') < 0) return s;
  let out = '';
  let i = 0;
  while (i < s.length) {
    const a = s.indexOf('&', i);
    if (a < 0) { out += s.slice(i); break; }
    out += s.slice(i, a);
    const b = s.indexOf(';', a);
    if (b < 0 || b - a > 12) { out += '&'; i = a + 1; continue; }
    const ent = s.slice(a + 1, b);
    let rep = null;
    if (ent === 'lt') rep = '<';
    else if (ent === 'gt') rep = '>';
    else if (ent === 'quot') rep = '"';
    else if (ent === 'apos') rep = "'";
    else if (ent === 'amp') rep = '&';
    else if (/^#\d{1,7}$/.test(ent) || /^#x[0-9a-f]{1,6}$/i.test(ent)) {
      const cp = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : Number(ent.slice(1));
      rep = cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    if (rep === null) { out += '&'; i = a + 1; } else { out += rep; i = b + 1; }
  }
  return out;
}

// Calls onTag(name, tagText, closing, selfClosing) and onText(text) in order.
function scanXml(xml, onTag, onText) {
  let i = 0;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) { onText(xml.slice(i)); return; }
    if (lt > i) onText(xml.slice(i, lt));
    const gt = xml.indexOf('>', lt + 1);
    if (gt < 0) return; // unterminated tag: the rest is dropped
    const tag = xml.slice(lt + 1, gt);
    i = gt + 1;
    if (tag[0] === '?' || tag[0] === '!') continue;
    const closing = tag[0] === '/';
    const body = closing ? tag.slice(1) : tag;
    let e = 0;
    while (e < body.length && !' \t\r\n/'.includes(body[e])) e++;
    onTag(body.slice(0, e), body, closing, !closing && tag.endsWith('/'));
  }
}

function attr(tagText, name) {
  const at = tagText.indexOf(` ${name}="`);
  if (at < 0) return undefined;
  const from = at + name.length + 3;
  const end = tagText.indexOf('"', from);
  return end < 0 ? undefined : tagText.slice(from, end);
}

function partText(files, name) {
  const b = files.get(name);
  if (!b) return null;
  if (b.length > XML_PART_MAX_BYTES) throw new Error(`${name} is larger than ${XML_PART_MAX_BYTES} bytes when unpacked`);
  return b.toString('utf-8');
}

export function docxText(buf) {
  const files = readZipEntries(buf, (n) => n === 'word/document.xml');
  const xml = partText(files, 'word/document.xml');
  if (!xml) throw new Error('word/document.xml missing');
  const out = [];
  scanXml(xml, (name, _t, closing) => {
    if (!closing && name === 'w:tab') out.push('\t');
    else if (!closing && name === 'w:br') out.push('\n');
    else if (closing && name === 'w:p') out.push('\n');
  }, (text) => out.push(xmlText(text)));
  return out.join('').replace(/\n\n\n+/g, '\n\n').trim();
}

export const XLSX_MAX_CHARS = 200000;
const STOP = Symbol('stop');

export function xlsxText(buf, maxChars = XLSX_MAX_CHARS) {
  return xlsxTextInfo(buf, maxChars).text;
}

// The output is counted WHILE it is built and building stops at maxChars:
// one shared string referenced by many cells (a 1 KB file naming a 1 MB
// string 100 times) never becomes a 100M-character string.
export function xlsxTextInfo(buf, maxChars = XLSX_MAX_CHARS) {
  const files = readZipEntries(buf, (n) => n === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  const shared = [];
  const ss = partText(files, 'xl/sharedStrings.xml') || '';
  let inSi = false;
  let inT = false;
  let cur = '';
  scanXml(ss, (name, _t, closing, self) => {
    if (name === 'si') {
      if (!closing) { inSi = true; cur = ''; if (self) { shared.push(''); inSi = false; } } else { shared.push(cur); inSi = false; }
    } else if (name === 't') inT = !closing && !self;
  }, (text) => { if (inSi && inT) cur += xmlText(text); });
  const sheets = [...files.keys()].filter((n) => n.startsWith('xl/worksheets/')).sort();
  const out = [];
  let used = 0;
  let truncated = false;
  // every piece of output goes through here; +1 for the separator after it
  const take = (str) => {
    if (used + str.length + 1 > maxChars) {
      const room = Math.max(0, maxChars - used);
      truncated = true;
      used = maxChars;
      throw Object.assign(new Error('limit'), { [STOP]: str.slice(0, room) });
    }
    used += str.length + 1;
    return str;
  };
  try {
  for (const name of sheets) {
    out.push(take(`# ${name.replace(/^xl\/worksheets\//, '').replace(/\.xml$/, '')}`));
    const xml = partText(files, name);
    let cells = null;
    let cell = null;
    let field = null;
    const endCell = () => {
      if (!cell || !cells) return;
      const c = cell;
      cell = null;
      if (c.type === 's' && c.v !== undefined) cells.push(take(shared[Number(c.v)] ?? ''));
      else if (c.t !== undefined) cells.push(take(xmlText(c.t)));
      else cells.push(take(c.v !== undefined ? xmlText(c.v) : ''));
    };
    scanXml(xml, (tname, tagText, closing, self) => {
      if (tname === 'row') {
        if (!closing) { cells = []; if (self) { out.push(take('')); cells = null; } } else if (cells) { endCell(); out.push(cells.join('\t')); cells = null; }
      } else if (tname === 'c' && cells) {
        if (!closing) { endCell(); cell = { type: attr(tagText, 't') }; if (self) endCell(); } else endCell();
      } else if ((tname === 'v' || tname === 't') && cell) {
        field = !closing && !self ? tname : null;
        if (field && cell[field] === undefined) cell[field] = '';
      }
    }, (text) => { if (cell && field && cell[field].length < maxChars) cell[field] += text; });
    // a row left open at the end of the sheet still counts
    if (cells && cells.length) { out.push(cells.join('\t')); cells = null; }
  }
  } catch (e) {
    if (!(STOP in e)) throw e;
    // keep what fits: the cells of the row being built, then the cut piece
    if (e[STOP]) out.push(e[STOP]);
  }
  const text = out.join('\n').trim();
  return { text: text.length > maxChars ? text.slice(0, maxChars) : text, truncated };
}
