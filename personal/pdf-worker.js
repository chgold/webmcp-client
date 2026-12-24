// PDF text extraction in a separate, short-lived process (started by pdf.js
// with a memory cap and a timeout). Reads the PDF bytes from stdin, writes
// one JSON line to stdout. Before the parser loads, every network entry point
// is replaced by one that throws, and the process runs with
// --disallow-code-generation-from-strings, so a PDF can neither fetch nor
// run code. PDF JavaScript, forms and links are never executed (pdf.js
// isEvalSupported:false, no scripting).
import net from 'net';
import http from 'http';
import https from 'https';
import tls from 'tls';
import dgram from 'dgram';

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

async function main() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const data = new Uint8Array(Buffer.concat(chunks));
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
    if (chars > MAX_CHARS) {
      truncated = true;
      break;
    }
  }
  await pdf.destroy();
  process.stdout.write(`${JSON.stringify({ ok: true, total_pages: pdf.numPages, pages_read: out.length, truncated, text: out.join('\n\n').slice(0, MAX_CHARS) })}\n`);
}

main().catch((e) => {
  process.stdout.write(`${JSON.stringify({ ok: false, error: String(e && e.message ? e.message : e).slice(0, 300) })}\n`);
  process.exitCode = 1;
});
