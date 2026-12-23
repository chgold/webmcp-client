// Minimal ZIP reader for text extraction from DOCX/XLSX. Reads the central
// directory, inflates only the entries asked for, and caps both the number of
// entries and the inflated size (zip-bomb guard). Never writes to disk.
import { inflateRawSync } from 'zlib';

const MAX_ENTRIES = 2000;

export function readZipEntries(buf, wanted, { maxTotal = 20 * 1024 * 1024 } = {}) {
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
    const left = maxTotal - total;
    if (usize > left) throw new Error('zip content too large when unpacked');
    let bytes;
    if (method === 0) bytes = data;
    else if (method === 8) bytes = inflateRawSync(data, { maxOutputLength: Math.max(1, left) });
    else throw new Error(`unsupported zip compression method ${method}`);
    total += bytes.length;
    out.set(name, bytes);
  }
  return out;
}

function xmlText(s) {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

export function docxText(buf) {
  const files = readZipEntries(buf, (n) => n === 'word/document.xml');
  const xml = files.get('word/document.xml')?.toString('utf-8');
  if (!xml) throw new Error('word/document.xml missing');
  return xmlText(
    xml.replace(/<w:tab\/>/g, '\t').replace(/<\/w:p>/g, '\n').replace(/<w:br\/>/g, '\n').replace(/<[^>]+>/g, '')
  ).replace(/\n{3,}/g, '\n\n').trim();
}

export function xlsxText(buf) {
  const files = readZipEntries(buf, (n) => n === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  const shared = [];
  const ss = files.get('xl/sharedStrings.xml')?.toString('utf-8') || '';
  for (const si of ss.match(/<si>[\s\S]*?<\/si>/g) || []) {
    shared.push(xmlText((si.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || []).map((t) => t.replace(/<[^>]+>/g, '')).join('')));
  }
  const sheets = [...files.keys()].filter((n) => n.startsWith('xl/worksheets/')).sort();
  const out = [];
  for (const name of sheets) {
    out.push(`# ${name.replace(/^xl\/worksheets\//, '').replace(/\.xml$/, '')}`);
    const xml = files.get(name).toString('utf-8');
    for (const row of xml.match(/<row[\s\S]*?<\/row>/g) || []) {
      const cells = [];
      for (const c of row.match(/<c\b[^>]*?(\/>|>[\s\S]*?<\/c>)/g) || []) {
        const type = (c.match(/\bt="([^"]+)"/) || [])[1];
        const v = (c.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        const inline = (c.match(/<t[^>]*>([\s\S]*?)<\/t>/) || [])[1];
        if (type === 's' && v !== undefined) cells.push(shared[Number(v)] ?? '');
        else if (inline !== undefined) cells.push(xmlText(inline));
        else cells.push(v !== undefined ? xmlText(v) : '');
      }
      out.push(cells.join('\t'));
    }
  }
  return out.join('\n').trim();
}
