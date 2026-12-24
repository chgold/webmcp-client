// Regression tests for the second independent security review
// (AgentLog WORK-PERSONAL-AGENT-PHASE0-REVIEW-2026-12-24, issues 01MAJS3...).
// One block per finding; the OS-specific alias cases run for real on macOS
// (case variants) and Windows (case variants, 8.3 short names, junctions)
// in CI.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, symlinkSync, unlinkSync, copyFileSync, existsSync, rmSync, readFileSync, statSync } from 'fs';
import { join, dirname, basename } from 'path';
import { execFileSync, spawn } from 'child_process';
import { deflateSync } from 'zlib';
import { fileURLToPath } from 'url';
import { newContext, sandbox, cleanup, decideInBrowser, viewPage, httpReq, makeZip, FakeClock, callApproved } from './personal-helpers.js';
import { checkApprovableFolder, FileTools } from '../personal/files.js';
import { pdfText, pdfWorkersRunning } from '../personal/pdf.js';
import { pdfChildEnv, browserEnv } from '../personal/child-env.js';
import { xlsxTextInfo } from '../personal/zip.js';
import { parseIcs, expandEvents } from '../personal/calendar.js';
import { MIN_DWELL_MS } from '../personal/confirm.js';
import { takeMailPasswordFromEnv } from '../personal/server.js';

const IS_WINDOWS = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const dirs = [];
const contexts = [];
after(() => {
  contexts.forEach((c) => c.close());
  dirs.forEach(cleanup);
});

// The alias sandbox can be moved (CI puts it on a volume with 8.3 names on).
function aliasSandbox(prefix) {
  if (!process.env.GOLDNAT_ALIAS_SANDBOX) return sandbox(prefix);
  const d = join(process.env.GOLDNAT_ALIAS_SANDBOX, `${prefix}${process.pid}-${Date.now()}`);
  mkdirSync(d, { recursive: true });
  return d;
}

function linkDir(target, path) {
  symlinkSync(target, path, IS_WINDOWS ? 'junction' : 'dir');
}

async function ctxWith(folders, opts = {}) {
  const r = await newContext(opts);
  contexts.push(r.ctx);
  dirs.push(r.dir);
  for (const [path, mode, kind = 'folder'] of folders) r.ctx.db.addConsent({ kind, target: checkApprovableFolder(path), mode });
  return r;
}

const code = async (ctx, tool, args) => {
  const r = await ctx.call(tool, args);
  return r.ok ? 'ok' : r.data.error.code;
};

// Is the sandbox on a case-insensitive file system?
function caseInsensitive(dir) {
  const p = join(dir, 'CaseProbe');
  writeFileSync(p, 'x');
  try {
    return existsSync(join(dir, 'caseprobe'));
  } finally {
    unlinkSync(p);
  }
}

// ---------------- 1. path aliases (HIGH) ----------------
test('1a aliases: a case variant of a private folder is still private, of a secret still denied', async (t) => {
  const base = aliasSandbox('alias-case-');
  dirs.push(base);
  if (!caseInsensitive(base)) {
    if (IS_MAC || IS_WINDOWS) assert.fail('expected a case-insensitive file system on macOS/Windows');
    t.skip('case-sensitive file system (Linux): case variants are different files here');
    return;
  }
  const docs = join(base, 'Docs');
  const priv = join(docs, 'Private');
  mkdirSync(priv, { recursive: true });
  writeFileSync(join(priv, 'secret.txt'), 'pin: 7391');
  writeFileSync(join(docs, '.env'), 'API_KEY=1');
  mkdirSync(join(docs, '.ssh'));
  writeFileSync(join(docs, '.ssh', 'id_rsa'), 'KEY');
  writeFileSync(join(docs, 'credentials.json'), '{}');
  const { ctx } = await ctxWith([[docs, 'cloud'], [priv, 'private']]);
  for (const variant of ['PRIVATE', 'private', 'pRiVaTe']) {
    assert.equal(await code(ctx, 'local_files_read', { path: join(docs, variant, 'secret.txt') }), 'private', `${variant}/secret.txt`);
    assert.equal(await code(ctx, 'local_files_read', { path: join(docs, variant, 'SECRET.TXT') }), 'private');
    assert.equal(await code(ctx, 'local_files_read', { path: join(docs, variant, 'missing.txt') }), 'private');
    assert.equal(await code(ctx, 'local_files_list', { path: join(docs, variant) }), 'private');
  }
  assert.equal(await code(ctx, 'local_files_read', { path: join(base, 'DOCS', 'Private', 'secret.txt') }), 'private', 'variant of the cloud root above it');
  for (const p of ['.ENV', '.Env', join('.SSH', 'ID_RSA'), 'CREDENTIALS.JSON']) assert.equal(await code(ctx, 'local_files_read', { path: join(docs, p) }), 'denied', p);
  const s = await ctx.call('local_files_search', { query: '7391' });
  assert.equal(s.data.matches.length, 0, 'private folder never searched');
});

test('1b aliases: the home folder and app data under another spelling cannot be approved', async (t) => {
  const base = aliasSandbox('alias-home-');
  dirs.push(base);
  const home = join(base, 'HomeUser');
  mkdirSync(join(home, 'Library', 'Mail'), { recursive: true });
  mkdirSync(join(home, 'AppData', 'Roaming'), { recursive: true });
  mkdirSync(join(home, 'Documents'), { recursive: true });
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const throwsCode = (p) => {
      try {
        checkApprovableFolder(p);
        return 'ok';
      } catch (e) {
        return e.code;
      }
    };
    assert.equal(throwsCode(home), 'too_broad');
    assert.equal(throwsCode(base), 'too_broad', 'the parent of home');
    assert.equal(throwsCode(join(home, 'Library', 'Mail')), 'denied');
    assert.equal(throwsCode(join(home, 'Documents')), 'ok');
    if (caseInsensitive(base)) {
      assert.equal(throwsCode(join(base, 'homeuser')), 'too_broad', 'home in another case');
      assert.equal(throwsCode(join(base, 'HOMEUSER')), 'too_broad');
      assert.equal(throwsCode(join(home, 'library', 'mail')), 'denied', '~/library on macOS');
      assert.equal(throwsCode(join(home, 'appdata', 'roaming')), 'denied');
    } else t.diagnostic('case-sensitive FS: case variants not applicable');
    // a link to home is home
    const link = join(base, 'home-link');
    linkDir(home, link);
    assert.equal(throwsCode(link), 'too_broad');
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

// Windows 8.3 short name of a path (null if the volume makes none).
function shortName(p) {
  try {
    // passed to cmd as-is: Node's default quoting would mangle the inner quotes
    const out = execFileSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${p}") do @echo %~sI"`], { encoding: 'utf8', windowsVerbatimArguments: true }).trim();
    // a real short form: an existing path, different from the long one, with a ~N part
    return out && /~\d/.test(out) && out.toLowerCase() !== p.toLowerCase() && existsSync(out) ? out : null;
  } catch {
    return null;
  }
}

test('1c aliases (Windows): 8.3 short names and junctions do not bypass private, deny list or home', { skip: !IS_WINDOWS && 'Windows only' }, async (t) => {
  const base = aliasSandbox('alias-83-');
  dirs.push(base);
  const docs = join(base, 'Documents');
  const priv = join(docs, 'PrivateFolderLongName');
  mkdirSync(priv, { recursive: true });
  writeFileSync(join(priv, 'secret-document.txt'), 'pin: 7391');
  writeFileSync(join(docs, '.env'), 'API_KEY=1');
  writeFileSync(join(docs, 'credentials.json'), '{}');
  // junction from the cloud folder into the private one
  linkDir(priv, join(docs, 'shortcut'));
  const { ctx } = await ctxWith([[docs, 'cloud'], [priv, 'private']]);
  assert.equal(await code(ctx, 'local_files_read', { path: join(docs, 'shortcut', 'secret-document.txt') }), 'private', 'junction into private');
  assert.equal(await code(ctx, 'local_files_read', { path: join(docs, 'shortcut', 'nope.txt') }), 'private', 'junction, missing file');

  const sPriv = shortName(priv);
  const sEnv = shortName(join(docs, '.env'));
  const sCred = shortName(join(docs, 'credentials.json'));
  t.diagnostic(`short names: ${sPriv} | ${sEnv} | ${sCred}`);
  if (!sPriv || !sCred) {
    if (process.env.GOLDNAT_REQUIRE_83 === '1') assert.fail('8.3 short names were required but the volume made none');
    t.skip('this volume makes no 8.3 short names');
    return;
  }
  assert.equal(await code(ctx, 'local_files_read', { path: join(sPriv, 'secret-document.txt') }), 'private', `${sPriv}`);
  assert.equal(await code(ctx, 'local_files_read', { path: join(sPriv, 'missing.txt') }), 'private');
  assert.equal(await code(ctx, 'local_files_list', { path: sPriv }), 'private');
  assert.equal(await code(ctx, 'local_files_read', { path: sCred }), 'denied', `${sCred}`);
  if (sEnv) assert.equal(await code(ctx, 'local_files_read', { path: sEnv }), 'denied', `${sEnv}`);
  // home under its short name
  const home = join(base, 'HomeUserLongName');
  mkdirSync(join(home, 'AppData', 'Local'), { recursive: true });
  const sHome = shortName(home);
  const saved = process.env.USERPROFILE;
  process.env.USERPROFILE = home;
  try {
    const c = (p) => {
      try {
        checkApprovableFolder(p);
        return 'ok';
      } catch (e) {
        return e.code;
      }
    };
    if (sHome) assert.equal(c(sHome), 'too_broad', `home as ${sHome}`);
    const sApp = shortName(join(home, 'AppData', 'Local'));
    if (sApp) assert.equal(c(sApp), 'denied', `appdata as ${sApp}`);
  } finally {
    process.env.USERPROFILE = saved;
  }
});

// ---------------- 2. PDF child process (MEDIUM) ----------------
function bombPdf(mb) {
  const raw = Buffer.alloc(mb * 1024 * 1024, 0x20);
  Buffer.from('BT /F1 12 Tf 10 10 Td (hi) Tj ET').copy(raw, 0);
  const z = deflateSync(raw, { level: 9 });
  const head = '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>\nendobj\n';
  return Buffer.concat([Buffer.from(`${head}4 0 obj\n<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), z, Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1')]);
}

test('2a pdf: at most 2 children at once; a small file that inflates to 200 MB is refused fast', async () => {
  const fixture = readFileSync(join(ROOT, 'test', 'fixtures', 'hebrew-invoice.pdf'));
  let peak = 0;
  const iv = setInterval(() => { peak = Math.max(peak, pdfWorkersRunning()); }, 5);
  const res = await Promise.all(Array.from({ length: 6 }, () => pdfText(fixture)));
  clearInterval(iv);
  assert.ok(res.every((r) => r.ok));
  assert.ok(peak <= 2, `peak concurrent children ${peak}`);
  const bomb = bombPdf(200);
  assert.ok(bomb.length < 400 * 1024);
  const t0 = Date.now();
  await assert.rejects(pdfText(bomb), (e) => e.code === 'too_complex' && /unpacks/.test(e.message));
  assert.ok(Date.now() - t0 < 10000);
});

test('2b pdf + browser: children get a minimal env; the mail password leaves process.env', () => {
  process.env.GOLDNAT_MAIL_PASSWORD = 'FAKE-APP-PASSWORD-1234';
  process.env.GOLDNAT_SECRET_PASSPHRASE = 'FAKE-PASSPHRASE';
  process.env.SOME_API_TOKEN = 'tok';
  try {
    for (const env of [pdfChildEnv(), browserEnv()]) {
      const s = JSON.stringify(env);
      assert.ok(!/FAKE-APP-PASSWORD|FAKE-PASSPHRASE|"tok"/.test(s), s.slice(0, 200));
      assert.ok(Object.keys(env).length < 60);
    }
    assert.equal(takeMailPasswordFromEnv(), 'FAKE-APP-PASSWORD-1234');
    assert.equal(process.env.GOLDNAT_MAIL_PASSWORD, undefined);
  } finally {
    delete process.env.GOLDNAT_MAIL_PASSWORD;
    delete process.env.GOLDNAT_SECRET_PASSPHRASE;
    delete process.env.SOME_API_TOKEN;
  }
});

test('2c pdf worker: own timeout, and it exits when its parent goes away', async () => {
  const worker = join(ROOT, 'personal', 'pdf-worker.js');
  // stdin never closed: the worker must stop itself
  const a = spawn(process.execPath, [worker], { stdio: ['pipe', 'pipe', 'ignore', 'ipc'], env: pdfChildEnv({ PDF_TIMEOUT_MS: '300' }) });
  let out = '';
  a.stdout.on('data', (c) => { out += c; });
  const codeA = await new Promise((r) => a.on('exit', r));
  assert.equal(codeA, 3);
  assert.match(out, /too_complex/);
  // parent disconnects: the worker exits by itself
  const b = spawn(process.execPath, [worker], { stdio: ['pipe', 'pipe', 'ignore', 'ipc'], env: pdfChildEnv({ PDF_TIMEOUT_MS: '60000' }) });
  setTimeout(() => b.disconnect(), 200);
  const t0 = Date.now();
  const codeB = await new Promise((r) => b.on('exit', r));
  assert.equal(codeB, 4);
  assert.ok(Date.now() - t0 < 5000);
});

// ---------------- 3. ICS monthly (MEDIUM) ----------------
test('3 ics: impossible dates are dropped, MONTHLY from year 100 jumps, every step is budgeted', () => {
  const cal = (rule, dt, n) => `BEGIN:VCALENDAR\r\n${Array.from({ length: n }, (_, i) => `BEGIN:VEVENT\r\nUID:${i}\r\nDTSTART:${dt}\r\nRRULE:${rule}\r\nEND:VEVENT\r\n`).join('')}END:VCALENDAR\r\n`;
  const budget = () => ({ left: 200000, exhausted: false, take() { if (--this.left < 0) { this.exhausted = true; return false; } return true; } });
  const from = Date.UTC(9999, 0, 1);
  const to = Date.UTC(9999, 0, 2);
  let t0 = Date.now();
  assert.equal(parseIcs(cal('FREQ=MONTHLY', '01000199T000000Z', 1000), 'UTC').length, 0, 'day 99 is not a date');
  for (const rule of ['FREQ=MONTHLY', 'FREQ=MONTHLY;COUNT=99999999', 'FREQ=MONTHLY;INTERVAL=7;COUNT=99999999']) {
    const b = budget();
    t0 = Date.now();
    expandEvents(parseIcs(cal(rule, '01000131T000000Z', 3000), 'UTC', { budget: b }), from, to, 'UTC', b);
    assert.ok(Date.now() - t0 < 5000, `${rule}: ${Date.now() - t0} ms`);
    if (/COUNT/.test(rule)) assert.equal(b.exhausted, true, 'COUNT walk ran out of budget -> truncated');
  }
  // still correct after the jump: the 31st only in months that have one
  const one = cal('FREQ=MONTHLY', '20200131T090000Z', 1);
  assert.deepEqual(expandEvents(parseIcs(one, 'UTC'), Date.UTC(2027, 0, 1), Date.UTC(2027, 4, 1), 'UTC').map((e) => e.start), ['2027-01-31T09:00+00:00', '2027-03-31T09:00+00:00']);
  const counted = cal('FREQ=MONTHLY;COUNT=3', '20270131T090000Z', 1);
  assert.equal(expandEvents(parseIcs(counted, 'UTC'), Date.UTC(2027, 0, 1), Date.UTC(2028, 0, 1), 'UTC').length, 3);
});

// ---------------- 4. XLSX shared strings (MEDIUM) ----------------
test('4 xlsx: one shared string referenced by many cells stops at 200k chars', () => {
  const ss = `<sst><si><t>${'A'.repeat(1000000)}</t></si></sst>`;
  const row = `<row>${'<c t="s"><v>0</v></c>'.repeat(200)}</row>`;
  const buf = makeZip({ 'xl/sharedStrings.xml': ss, 'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${row.repeat(3)}</sheetData></worksheet>` });
  const t0 = Date.now();
  const r = xlsxTextInfo(buf, 200000);
  assert.ok(r.text.length <= 200000 && r.text.length > 150000, `${r.text.length}`);
  assert.equal(r.truncated, true);
  assert.ok(Date.now() - t0 < 3000);
  const small = makeZip({ 'xl/sharedStrings.xml': '<sst><si><t>שלום</t></si></sst>', 'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row><c t="s"><v>0</v></c><c><v>42</v></c></row></sheetData></worksheet>' });
  assert.deepEqual(xlsxTextInfo(small), { text: '# sheet1\nשלום\t42', truncated: false });
});

// ---------------- 5. confirm page key out of argv/history (MEDIUM) ----------------
test('5a confirm: URL holds no key and no confirmation_id; the page loads once; a second load cancels', async () => {
  const base = sandbox('c5-');
  dirs.push(base);
  const out = join(base, 'out');
  mkdirSync(out);
  const { ctx } = await ctxWith([[out, 'cloud', 'output_folder']]);
  const args = { filename: 'n.md', content: 'x' };
  const first = await ctx.call('local_files_writeOutput', args);
  const url = new URL(first.data.confirm_url);
  assert.equal(url.search, '', 'no query string (no key in argv / history)');
  assert.ok(!url.pathname.includes(first.data.confirmation_id), 'page id is not the confirmation id');
  // the agent knows the confirmation_id: that path is not a page
  assert.equal((await httpReq(`${url.origin}/c/${first.data.confirmation_id}`)).status, 404);
  // another program loads it first (it read the URL from argv) ...
  const thief = await httpReq(first.data.confirm_url);
  assert.equal(thief.status, 200);
  const nonce = thief.body.match(/name="nonce" value="([^"]+)"/)[1];
  assert.ok(!first.data.confirm_url.includes(nonce), 'nonce only in the body');
  // ... then the user's browser loads it: cancelled, with a warning
  const user = await httpReq(first.data.confirm_url);
  assert.equal(user.status, 409);
  assert.match(user.body, /another program/);
  const post = await httpReq(`${url.origin}${url.pathname}/approve`, { method: 'POST', headers: { Origin: url.origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: `nonce=${nonce}` });
  assert.equal(post.status, 409, 'the thief cannot approve a cancelled request');
  const r = await ctx.call('local_files_writeOutput', { ...args, confirmation_id: first.data.confirmation_id });
  assert.equal(r.ok, false);
  assert.match(r.data.error.message, /opened more than once/);
});

test('5b confirm: approve needs the body nonce and a short dwell after the page appeared', async () => {
  const clock = new FakeClock();
  const r0 = await newContext({ clock });
  contexts.push(r0.ctx);
  dirs.push(r0.dir);
  r0.ctx.confirmations.minDwellMs = MIN_DWELL_MS;
  const first = await r0.ctx.call('local_tasks_add', { title: 't' });
  const u = new URL(first.data.confirm_url);
  await viewPage(first.data.confirm_url);
  const noNonce = await httpReq(`${u.origin}${u.pathname}/approve`, { method: 'POST', headers: { Origin: u.origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: '' });
  assert.equal(noNonce.status, 403);
  assert.equal((await decideInBrowser(first.data.confirm_url)).status, 425, 'too fast');
  clock.advance(MIN_DWELL_MS + 10);
  assert.equal((await decideInBrowser(first.data.confirm_url)).status, 200);
  assert.equal((await r0.ctx.call('local_tasks_add', { title: 't', confirmation_id: first.data.confirmation_id })).status, 'ok');
});

// ---------------- 6. audit chain re-anchoring (LOW) ----------------
test('6 audit: an older DB copy or a deleted keychain head blocks every call until the CLI acknowledgement', async () => {
  const { ctx, dir, secrets } = await newContext();
  contexts.push(ctx);
  dirs.push(dir);
  const file = join(dir, 'personal.db.enc');
  await ctx.call('local_memory_list', {});
  copyFileSync(file, join(dir, 'old.enc'));
  for (let i = 0; i < 3; i++) await ctx.call('local_tasks_list', {});
  copyFileSync(join(dir, 'old.enc'), file);
  for (let i = 0; i < 2; i++) assert.equal(await code(ctx, 'local_memory_list', {}), 'audit_chain_broken', 'not healed by later calls');
  assert.equal(ctx.db.verifyAudit().ok, false, 'still reported broken');
  const v = await ctx.call('local_audit_verify', {});
  assert.equal(v.ok, true);
  assert.equal(v.data.ok, false);
  assert.ok(v.data.chain_break);
  const ack = ctx.db.acknowledgeAuditBreak();
  assert.equal(ack.acknowledged, true);
  assert.equal(await code(ctx, 'local_memory_list', {}), 'ok');
  assert.equal(ctx.db.verifyAudit().ok, true);
  assert.ok(ctx.db.listAudit(10).some((r) => r.decision === 'chain_break_acknowledged'));
  // variant: keychain head deleted
  secrets.delete('personal:audit-head');
  assert.equal(await code(ctx, 'local_tasks_list', {}), 'audit_chain_broken');
  assert.equal(await code(ctx, 'local_memory_list', {}), 'audit_chain_broken');
  ctx.db.acknowledgeAuditBreak();
  assert.equal(await code(ctx, 'local_tasks_list', {}), 'ok');
});

// ---------------- 7. symlink existence oracle (LOW) ----------------
test('7 a link from a normal folder into a private one answers "private" for existing and missing files', async () => {
  const base = sandbox('c7-');
  dirs.push(base);
  const cloud = join(base, 'cloud');
  const priv = join(base, 'private');
  mkdirSync(cloud);
  mkdirSync(join(priv, 'sub'), { recursive: true });
  writeFileSync(join(priv, 'tax-2026-audit.pdf'), 'x');
  linkDir(priv, join(cloud, 'link'));
  const { ctx } = await ctxWith([[cloud, 'cloud'], [priv, 'private']]);
  for (const p of ['tax-2026-audit.pdf', 'nope.pdf', join('sub', 'nope.pdf'), join('nodir', 'deeper', 'x.pdf')]) {
    assert.equal(await code(ctx, 'local_files_read', { path: join(cloud, 'link', p) }), 'private', p);
  }
});

// ---------------- 8. folders_add binds the folder shown (LOW) ----------------
test('8 approvals bind the object the user saw: a retargeted folder link or a changed fact is refused', async () => {
  const base = sandbox('c8-');
  dirs.push(base);
  mkdirSync(join(base, 'harmless'));
  mkdirSync(join(base, 'everything-else'));
  linkDir(join(base, 'harmless'), join(base, 'pick'));
  const { ctx } = await ctxWith([]);
  const first = await ctx.call('local_folders_add', { path: join(base, 'pick') });
  assert.match((await viewPage(first.data.confirm_url)).body, /harmless/);
  assert.equal((await decideInBrowser(first.data.confirm_url)).status, 200);
  unlinkSync(join(base, 'pick'));
  linkDir(join(base, 'everything-else'), join(base, 'pick'));
  const r = await ctx.call('local_folders_add', { path: join(base, 'pick'), confirmation_id: first.data.confirmation_id });
  assert.equal(r.ok, false);
  assert.match(r.data.error.message, /changed since/);
  assert.equal(ctx.db.activeConsents('folder').length, 0, 'no consent created');
  // same class: a fact changed between the page and the approved call
  const fact = ctx.db.addFact({ kind: 'other', subject: 's', value: 'v1' });
  const up = await ctx.call('local_memory_update', { id: fact.id, value: 'v2' });
  await decideInBrowser(up.data.confirm_url);
  ctx.db.updateFact(fact.id, { private: true });
  const r2 = await ctx.call('local_memory_update', { id: fact.id, value: 'v2', confirmation_id: up.data.confirmation_id });
  assert.equal(r2.ok, false);
  assert.equal(ctx.db.getFact(fact.id).value, 'v1');
  // and the normal path still works
  const ok = await callApproved(ctx, 'local_folders_add', { path: join(base, 'harmless') });
  assert.equal(ok.status, 'ok');
});
