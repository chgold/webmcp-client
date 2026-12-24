// Shared helpers for the personal-module tests.
import { mkdtempSync, mkdirSync, rmSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { request } from 'http';
import { deflateRawSync } from 'zlib';
import { openSecretStore } from '../lib/secret-store.js';
import { PersonalContext } from '../personal/tools.js';
import { mailTools } from '../personal/mail.js';
import { calendarTools } from '../personal/calendar.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
// Sandboxes live next to the repo, not in os.tmpdir(): on Windows the temp
// dir is under AppData, which the files tool refuses by design.
const SANDBOX = join(ROOT, '.test-sandbox');

export function sandbox(prefix = 'p-') {
  mkdirSync(SANDBOX, { recursive: true });
  return mkdtempSync(join(SANDBOX, prefix));
}

export function cleanup(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // best effort
  }
}

export class FakeClock {
  constructor(t = Date.parse('2027-01-01T08:00:00Z')) {
    this.t = t;
  }
  now = () => this.t;
  advance(ms) {
    this.t += ms;
  }
}

// Plays the user's browser: the product opens the confirmation page in a
// browser and never returns its URL to the agent (the URL holds a page id
// that is not the confirmation_id). Tests capture what the browser was given.
let lastOpened = null;
export function fakeBrowser(url) {
  lastOpened = url;
  return Promise.resolve(true);
}

// Test-only view: adds the URL the browser received as data.confirm_url so the
// test can play the user. The real result (data without confirm_url) is kept
// in data._real for assertions that nothing leaks.
export function withBrowserView(ctx) {
  const call = ctx.call.bind(ctx);
  ctx.call = async (name, args) => {
    lastOpened = null;
    const r = await call(name, args);
    if (r.status === 'confirmation_required') r.data = { ...r.data, _real: { ...r.data }, confirm_url: lastOpened };
    return r;
  };
  ctx.callRaw = call;
  return ctx;
}

export async function newContext({ clock = new FakeClock(), extraTools, dir = sandbox('ctx-'), secrets = null, openBrowser = fakeBrowser } = {}) {
  secrets ||= openSecretStore({ dir, backend: 'memory' });
  const ctx = await PersonalContext.open({
    dir, secrets, now: clock.now,
    // the approve button waits MIN_DWELL_MS after the page is shown; the
    // tests play a fast user (the dwell itself has its own test)
    confirmOptions: { openBrowser, minDwellMs: 0 },
    extraTools: extraTools ?? [...mailTools(), ...calendarTools()],
  });
  return { ctx: withBrowserView(ctx), dir, secrets, clock };
}

function httpReq(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
export { httpReq };

// The user's browser tab: the confirmation page can be loaded only once, so
// the tab keeps what it was shown (a second load would cancel the request).
const tabs = new Map();
export async function viewPage(confirmUrl) {
  if (!tabs.has(confirmUrl)) tabs.set(confirmUrl, await httpReq(confirmUrl));
  return tabs.get(confirmUrl);
}

// Plays the user: looks at the confirmation page and clicks approve/reject.
export async function decideInBrowser(confirmUrl, decision = 'approve', { origin, readMs = 0 } = {}) {
  const page = await viewPage(confirmUrl);
  if (page.status !== 200) return { status: page.status, page };
  // a real server waits MIN_DWELL_MS before the approve button counts
  if (readMs) await new Promise((r) => setTimeout(r, readMs));
  const nonce = page.body.match(/name="nonce" value="([^"]+)"/)[1];
  const u = new URL(confirmUrl);
  const body = new URLSearchParams({ nonce }).toString();
  const res = await httpReq(`${u.origin}${u.pathname}/${decision}`, {
    method: 'POST',
    headers: { Origin: origin ?? u.origin, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) },
    body,
  });
  return { status: res.status, page, res };
}

// call -> confirmation_required -> user approves -> call again
export async function callApproved(ctx, name, args) {
  const first = await ctx.call(name, args);
  if (first.status !== 'confirmation_required') return first;
  const d = await decideInBrowser(first.data.confirm_url, 'approve');
  if (d.status !== 200) throw new Error(`approval failed: ${d.status}`);
  return ctx.call(name, { ...args, confirmation_id: first.data.confirmation_id });
}

// Tiny ZIP writer for DOCX/XLSX fixtures (CRC not checked by our reader).
export function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.from(content);
    const data = deflateRawSync(raw);
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

export function makeDocx(paragraphs) {
  const body = paragraphs.map((p) => `<w:p><w:r><w:t>${p.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</w:t></w:r></w:p>`).join('');
  return makeZip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': `<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>` });
}
