// On-device confirmation (T07). Every write tool is gated here:
//
//   1. the first call creates a pending confirmation bound to
//      sha256(tool + canonical args) and returns `confirmation_required`;
//   2. the USER approves on a page served by this process on 127.0.0.1
//      (random port, Host and Origin checks, POST only) — the model has no
//      tool that can approve;
//   3. the agent calls the same tool again with the same args plus
//      `confirmation_id`; it runs once. Changed args, a second use, a
//      rejection or 15 minutes passing all refuse.
//
// The page is opened in the user's browser by this process. Its URL is
// http://127.0.0.1:PORT/c/<page id> — a random id that is NOT the
// confirmation_id the agent gets, and that alone can never approve:
//   - the page can be loaded ONCE. A second load (another program that read
//     the URL from the browser's command line or from the browser history)
//     cancels the request and shows a warning;
//   - approving needs a one-time nonce that exists only in the body of that
//     single page load, never in the URL, argv or history;
//   - approving is accepted only a moment after the page was shown
//     (MIN_DWELL_MS), so the user's own browser, which loads the page right
//     away, is the one load; a program that loads it first is detected when
//     the browser loads it second.
// If no browser can be opened, the write is refused (confirmation_unavailable)
// instead of falling back to a URL in the result. Open requests are capped
// (approval fatigue / tab spam). The browser launcher gets a minimal
// environment (no passwords or tokens).
//
// Honest limit (threat model T-2b): a co-installed program with a shell that
// runs as the same user can watch the screen, the process list and the
// browser; these checks make it lose the race visibly (the request is
// cancelled) instead of approving silently, but OS-level isolation is a
// phase-4 topic.
import { createServer } from 'http';
import { randomBytes } from 'crypto';
import { spawn } from 'child_process';
import { sha256Hex, canonicalJson, safeEqual } from '../lib/crypto.js';
import { browserEnv } from './child-env.js';

export const CONFIRM_TTL_MS = 15 * 60 * 1000;
export const MAX_OPEN_CONFIRMATIONS = 3;
export const MAX_CONFIRMATIONS_PER_HOUR = 20;
// The approve button works only this long after the page was shown.
export const MIN_DWELL_MS = 3000;
// Arguments that are never part of the binding and never count as approval.
const CONTROL_ARGS = ['confirmation_id', 'confirm', 'confirmed', 'approved', 'user_confirmed', 'force'];

export function stripControlArgs(args = {}) {
  const out = { ...args };
  for (const k of CONTROL_ARGS) delete out[k];
  return out;
}

export function argsHash(tool, args) {
  return sha256Hex(`${tool}\u0000${canonicalJson(stripControlArgs(args))}`);
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function token() {
  return randomBytes(24).toString('base64url');
}

function stateHash(bind) {
  return bind === undefined || bind === null ? null : sha256Hex(canonicalJson(bind));
}

export class ConfirmationManager {
  constructor({ now = () => Date.now(), openBrowser = defaultOpenBrowser, onDecision = () => {}, minDwellMs = MIN_DWELL_MS } = {}) {
    this.pending = new Map();
    this.byPage = new Map();
    this.minDwellMs = minDwellMs;
    this.requested = [];
    this.now = now;
    this.openBrowser = openBrowser;
    this.onDecision = onDecision;
    this.server = null;
    this.port = null;
  }

  async ensureServer() {
    if (this.server) return;
    this.server = createServer((req, res) => this.handle(req, res));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    this.server.unref();
    this.port = this.server.address().port;
  }

  origin() {
    return `http://127.0.0.1:${this.port}`;
  }

  // summary: { title, lines: [..], content: full outgoing text or null }
  async request(tool, args, summary) {
    await this.ensureServer();
    this.expireOld();
    const t = this.now();
    this.requested = this.requested.filter((x) => t - x < 3600000);
    const open = [...this.pending.values()].filter((e) => !e.decision && t <= e.expiresAt).length;
    if (open >= MAX_OPEN_CONFIRMATIONS || this.requested.length >= MAX_CONFIRMATIONS_PER_HOUR) {
      throw Object.assign(new Error(`too many approval requests (at most ${MAX_OPEN_CONFIRMATIONS} open, ${MAX_CONFIRMATIONS_PER_HOUR} per hour); wait for the user to decide the open ones`), { code: 'too_many_confirmations' });
    }
    this.requested.push(t);
    const id = token();
    const entry = {
      id, tool, hash: argsHash(tool, args), summary,
      // the state the user saw (e.g. a folder's real path + device/inode):
      // it must still be the same when the approved call runs
      bindHash: stateHash(summary.bind),
      pageId: token(), nonce: null, loads: 0, shownAt: null, voided: false,
      createdAt: this.now(), expiresAt: this.now() + CONFIRM_TTL_MS,
      decision: null, decidedAt: null, usedAt: null,
    };
    this.pending.set(id, entry);
    this.byPage.set(entry.pageId, entry);
    const url = `${this.origin()}/c/${entry.pageId}`;
    const opened = await Promise.resolve(this.openBrowser(url)).catch(() => false);
    if (!opened) {
      this.pending.delete(id);
      this.byPage.delete(entry.pageId);
      throw Object.assign(new Error('no browser could be opened on this computer, so the user cannot approve this action here; it was not done. The user can run the same request where a browser is available.'), { code: 'confirmation_unavailable' });
    }
    return {
      status: 'confirmation_required',
      confirmation_id: id,
      tool,
      summary: summary.agentTitle ?? summary.title,
      expires_at: new Date(entry.expiresAt).toISOString(),
      message: 'A confirmation page opened in the browser on this computer. Ask the user to review and approve it there, then call the same tool again with exactly the same arguments plus confirmation_id. You cannot approve on the user\'s behalf.',
    };
  }

  // Returns { ok: true } exactly once for an approved, unexpired, unused
  // confirmation whose binding matches; otherwise { ok: false, reason }.
  consume(tool, args, id, bind = undefined) {
    const entry = this.pending.get(String(id || ''));
    if (!entry) return { ok: false, reason: 'unknown confirmation_id' };
    if (entry.tool !== tool || entry.hash !== argsHash(tool, args)) return { ok: false, reason: 'the arguments or tool differ from what the user approved; a new confirmation is needed' };
    if (entry.usedAt) return { ok: false, reason: 'this confirmation was already used (single use)' };
    if (entry.voided) return { ok: false, reason: 'the confirmation page was opened more than once (possibly by another program), so this request was cancelled for safety; ask again', rejected: true };
    if (stateHash(bind) !== entry.bindHash) return { ok: false, reason: 'what the user approved changed since (e.g. the folder now points somewhere else); a new confirmation is needed' };
    if (this.now() > entry.expiresAt) return { ok: false, reason: 'this confirmation expired (15 minutes)' };
    if (entry.decision === 'rejected') return { ok: false, reason: 'the user rejected this action', rejected: true };
    if (entry.decision !== 'approved') return { ok: false, reason: 'not approved yet: the user has to approve it on the confirmation page', waiting: true };
    entry.usedAt = this.now();
    return { ok: true };
  }

  expireOld() {
    const cutoff = this.now() - CONFIRM_TTL_MS;
    for (const [id, e] of this.pending) {
      if (e.expiresAt < cutoff) {
        this.pending.delete(id);
        this.byPage.delete(e.pageId);
      }
    }
  }

  // Test / CLI helper with the same checks as the page (not exposed as a tool).
  decide(id, decision) {
    const entry = this.pending.get(id);
    if (!entry || entry.decision || this.now() > entry.expiresAt) return false;
    entry.decision = decision;
    entry.decidedAt = this.now();
    this.onDecision(entry);
    return true;
  }

  send(res, status, body, type = 'text/html; charset=utf-8') {
    res.writeHead(status, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    });
    res.end(body);
  }

  handle(req, res) {
    // DNS rebinding: only the literal loopback host:port is served.
    if (req.headers.host !== `127.0.0.1:${this.port}`) return this.send(res, 421, 'wrong host', 'text/plain');
    const url = new URL(req.url, this.origin());
    const m = url.pathname.match(/^\/c\/([A-Za-z0-9_-]{20,})(\/(approve|reject))?$/);
    if (!m) return this.send(res, 404, 'not found', 'text/plain');
    const entry = this.byPage.get(m[1]);
    if (!entry) return this.send(res, 404, 'unknown or expired confirmation', 'text/plain');

    if (req.method === 'GET' && !m[2]) {
      entry.loads++;
      if (entry.loads === 1 && !entry.voided && !entry.decision && this.now() <= entry.expiresAt) {
        entry.nonce = token();
        entry.shownAt = this.now();
        return this.send(res, 200, this.page(entry));
      }
      // Open-once: any further load cancels a request that is still open.
      if (!entry.usedAt && entry.decision !== 'rejected') {
        entry.voided = true;
        entry.decision = 'voided';
        entry.decidedAt = this.now();
        this.onDecision(entry);
      }
      return this.send(res, 409, this.done('הדף הזה כבר נפתח פעם אחת, ולכן הבקשה בוטלה. אם לא אתם פתחתם אותו — ייתכן שתוכנה אחרת במחשב ניסתה לאשר במקומכם. · This page was already opened once, so the request was cancelled. If you did not open it before, another program on this computer may have tried to approve it.'));
    }
    if (req.method === 'POST' && m[2]) {
      if (req.headers.origin !== this.origin()) return this.send(res, 403, 'cross-origin request refused', 'text/plain');
      let body = '';
      req.on('data', (c) => {
        body += c;
        if (body.length > 4096) req.destroy();
      });
      req.on('end', () => {
        const form = new URLSearchParams(body);
        if (!entry.nonce || !safeEqual(form.get('nonce') || '', entry.nonce)) return this.send(res, 403, 'forbidden', 'text/plain');
        if (this.now() > entry.expiresAt) return this.send(res, 410, this.done('פג התוקף · Expired'));
        if (entry.voided) return this.send(res, 409, this.done('הבקשה בוטלה כי הדף נפתח יותר מפעם אחת · Cancelled: the page was opened more than once'));
        if (entry.decision) return this.send(res, 409, this.done('כבר הוחלט · Already decided'));
        // too fast: the same form again (this is not a page load), so the user can press again
        if (m[3] === 'approve' && this.now() - entry.shownAt < this.minDwellMs) return this.send(res, 425, this.page(entry, 'מוקדם מדי: קראו את הבקשה ולחצו שוב · Too fast: read the request, then press again'));
        this.decide(entry.id, m[3] === 'approve' ? 'approved' : 'rejected');
        return this.send(res, 200, this.done(m[3] === 'approve' ? 'אושר. אפשר לחזור לשיחה. · Approved — return to the chat.' : 'נדחה. הפעולה לא תבוצע. · Rejected — nothing will run.'));
      });
      return undefined;
    }
    return this.send(res, 405, 'method not allowed', 'text/plain');
  }

  done(text) {
    return `<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8"><title>Goldnat</title><body style="font-family:system-ui;max-width:640px;margin:40px auto;padding:0 16px"><h2>${esc(text)}</h2></body></html>`;
  }

  page(entry, note = null) {
    const s = entry.summary;
    const lines = (s.lines || []).map((l) => `<li>${esc(l)}</li>`).join('');
    const content = s.content != null ? `<h3>התוכן המלא שייכתב · Full content</h3><pre style="white-space:pre-wrap;background:#f4f4f4;padding:12px;border-radius:6px;max-height:50vh;overflow:auto;direction:auto">${esc(s.content)}</pre>` : '';
    const form = (action, label, color) =>
      `<form method="post" action="/c/${entry.pageId}/${action}" style="display:inline"><input type="hidden" name="nonce" value="${entry.nonce}"><button style="font-size:18px;padding:10px 24px;margin:8px;background:${color};color:#fff;border:0;border-radius:6px">${label}</button></form>`;
    return `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>אישור פעולה · Goldnat</title></head>
<body style="font-family:system-ui;max-width:760px;margin:32px auto;padding:0 16px;line-height:1.5">
<h1 style="font-size:22px">הסוכן מבקש לבצע פעולה · The agent asks to do this</h1>${note ? `<p style="background:#fff4ce;padding:8px;border-radius:6px">${esc(note)}</p>` : ''}
<p><b>${esc(s.title)}</b></p><ul>${lines}</ul>${content}
<p style="color:#a00">בדקו שזה מה שביקשתם. אם הבקשה הגיעה ממייל או מקובץ ולא מכם — דחו. · Approve only if you asked for this.</p>
${form('approve', 'אישור · Approve', '#1a7f37')}${form('reject', 'דחייה · Reject', '#b42318')}
<p style="color:#666;font-size:13px">חד-פעמי, בתוקף 15 דקות, רק לארגומנטים שמוצגים כאן. אל תרעננו את הדף: טעינה שנייה מבטלת את הבקשה. · Single use, 15 minutes, only these arguments. Do not reload: a second load cancels the request.</p>
</body></html>`;
  }

  close() {
    this.server?.close();
    this.server = null;
  }
}

// Opens a URL in the default browser without a shell. Resolves true when the
// opener started and did not fail within 1.5 s.
export function defaultOpenBrowser(url) {
  if (process.env.GOLDNAT_CONFIRM_OPEN === '0') return Promise.resolve(false);
  // GOLDNAT_BROWSER: a program (no shell) that opens the URL, or a JSON array
  // [program, ...args]; set by the user in the MCP client's config, never by
  // the agent.
  let custom = null;
  if (process.env.GOLDNAT_BROWSER) {
    try {
      const v = process.env.GOLDNAT_BROWSER.trim().startsWith('[') ? JSON.parse(process.env.GOLDNAT_BROWSER) : [process.env.GOLDNAT_BROWSER];
      custom = [String(v[0]), [...v.slice(1).map(String), url]];
    } catch {
      return Promise.resolve(false);
    }
  }
  const [cmd, args] =
    custom ? custom
      : process.platform === 'darwin' ? ['open', [url]]
      : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: 'ignore', detached: true, env: browserEnv(), windowsHide: true });
    } catch {
      return resolve(false);
    }
    const timer = setTimeout(() => resolve(true), 1500);
    child.once('error', () => { clearTimeout(timer); resolve(false); });
    child.once('exit', (code) => { clearTimeout(timer); resolve(code === 0); });
    child.unref();
  });
}
