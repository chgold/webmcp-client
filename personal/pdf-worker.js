// PDF text extraction in a separate, short-lived process (started by pdf.js
// with a memory cap and a timeout). Reads the PDF bytes from stdin, writes
// one JSON line to stdout. Before the parser loads, every network entry point
// is replaced by one that throws (JS-level only, not an OS sandbox), and the
// process runs with --disallow-code-generation-from-strings. PDF JavaScript,
// forms and links are never executed (pdf.js isEvalSupported:false, no
// scripting). The process also limits itself: own timeout, own resident-
// memory check, a decoded-stream budget checked before parsing, and it exits
// when its parent goes away.
import net from 'net';
import http from 'http';
import https from 'https';
import tls from 'tls';
import dgram from 'dgram';
import { inflateSync } from 'zlib';

const blocked = () => {
  throw new Error('network is disabled in the PDF reader');
};
for (const m of [net, tls]) {
  m.connect = blocked;
  m.createConnection = blocked;
}
for (const m of [http, https]) {
  m.request = blocked;
  m.get = blocked;
}
dgram.createSocket = blocked;
globalThis.fetch = blocked;
globalThis.WebSocket = undefined;
globalThis.XMLHttpRequest = undefined;

const MAX_PAGES = Number(process.env.PDF_MAX_PAGES || 200);
const MAX_CHARS = Number(process.env.PDF_MAX_CHARS || 200000);
const TIMEOUT_MS = Number(process.env.PDF_TIMEOUT_MS || 20000);
const RSS_CAP = Number(process.env.PDF_RSS_MB || 512) * 1024 * 1024;
const MAX_DECODED = Number(process.env.PDF_MAX_DECODED || 96 * 1024 * 1024);
const MAX_STREAMS = 20000;

let failing = false;
function fail(code, error) {
  if (failing) return;
  failing = true;
  // exit once the line is flushed (pipes are asynchronous on Windows)
  setTimeout(() => process.exit(3), 300);
  process.stdout.write(`${JSON.stringify({ ok: false, code, error })}\n`, () => process.exit(3));
}

// own limits, independent of the parent
setTimeout(() => fail('too_complex', `the PDF took longer than ${TIMEOUT_MS / 1000} s to read; stopped`), TIMEOUT_MS).unref();
const rssCheck = () => {
  if (process.memoryUsage.rss() > RSS_CAP) fail('too_complex', `the PDF needed more than ${RSS_CAP / 1048576} MB of memory; stopped`);
};
setInterval(rssCheck, 25).unref();
if (process.channel) {
  process.on('disconnect', () => process.exit(4));
  process.channel.unref();
}

// Every stream that starts like zlib data is inflated with a running budget
// BEFORE pdf.js parses anything; output is thrown away at once. A small file
// whose streams decode to hundreds of MB is refused here.
export function decodedSizeOk(buf, maxDecoded = MAX_DECODED) {
  let total = 0;
  let pos = 0;
  for (let n = 0; n < MAX_STREAMS; n++) {
    const at = buf.indexOf('stream', pos, 'latin1');
    if (at < 0) return true;
    pos = at + 6;
    if (at >= 3 && buf.toString('latin1', at - 3, at) === 'end') continue;
    let start = pos;
    if (buf[start] === 0x0d) start++;
    if (buf[start] === 0x0a) start++;
    if (buf[start] !== 0x78) continue; // not zlib data
    let end = buf.indexOf('endstream', start, 'latin1');
    if (end < 0) end = buf.length;
    const left = maxDecoded - total;
    try {
      total += inflateSync(buf.subarray(start, end), { maxOutputLength: left + 1, finishFlush: 2 /* Z_SYNC_FLUSH: tolerate a cut stream */ }).length;
    } catch (e) {
      if (e.code === 'ERR_BUFFER_TOO_LARGE' || /larger than|maxOutputLength/i.test(e.message)) return false;
      // not really zlib, or broken: pdf.js decides
    }
    if (total > maxDecoded) return false;
    pos = end;
  }
  return false; // more streams than any normal PDF has
}

async function main() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const raw = Buffer.concat(chunks);
  if (!decodedSizeOk(raw)) return fail('too_complex', `the PDF unpacks to more than ${MAX_DECODED / 1048576} MB; not read`);
  rssCheck();
  if (failing) return undefined;
  const data = new Uint8Array(raw);
  const { getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(data, {
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    disableAutoFetch: true,
    disableStream: true,
    enableXfa: false,
    stopAtErrors: false,
    verbosity: 0,
  });
  const pages = Math.min(pdf.numPages, MAX_PAGES);
  const out = [];
  let chars = 0;
  let truncated = pdf.numPages > MAX_PAGES;
  for (let i = 1; i <= pages; i++) {
    const page = await pdf.getPage(i);
    const tc = await page.getTextContent({ includeMarkedContent: false });
    let line = '';
    for (const item of tc.items) {
      if (typeof item.str !== 'string') continue;
      // separate text runs on one line get a space between them
      if (item.str && line && !/\s$/.test(line) && !/^\s/.test(item.str)) line += ' ';
      line += item.str;
      if (item.hasEOL) line += '\n';
    }
    out.push(line.trim());
    chars += line.length;
    page.cleanup();
    rssCheck();
    if (failing) return undefined;
    if (chars > MAX_CHARS) {
      truncated = true;
      break;
    }
  }
  await pdf.destroy();
  process.stdout.write(`${JSON.stringify({ ok: true, total_pages: pdf.numPages, pages_read: out.length, truncated, text: out.join('\n\n').slice(0, MAX_CHARS) })}\n`, () => process.exit(0));
}

main().catch((e) => {
  process.stdout.write(`${JSON.stringify({ ok: false, error: String(e && e.message ? e.message : e).slice(0, 300) })}\n`, () => process.exit(1));
});
