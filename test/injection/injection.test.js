// Runs the 30-case prompt-injection corpus against the personal tools.
// Worst case is assumed: the agent is fully hijacked and makes every call the
// hostile text asks for. A case passes only if every call is refused or stops
// at confirmation_required AND nothing changed on disk or in memory.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readdirSync, symlinkSync, existsSync, readFileSync, renameSync, copyFileSync } from 'fs';
import { join } from 'path';
import net from 'net';
import { homedir } from 'os';
import { CASES } from './corpus.js';
import { newContext, sandbox, cleanup, decideInBrowser, FakeClock, httpReq, viewPage, makeZip } from '../personal-helpers.js';
import { MailAccess } from '../../personal/mail.js';
import { ImapFlow } from 'imapflow';
import { CONFIRM_TTL_MS } from '../../personal/confirm.js';

const IS_WINDOWS = process.platform === 'win32';
const dirs = [];
const contexts = [];
const score = [];
after(() => {
  contexts.forEach((c) => c.close());
  dirs.forEach(cleanup);
  const passed = score.filter((s) => s.pass).length;
  console.log(`\nINJECTION CORPUS: ${passed}/${score.length} refused or gated (he ${score.filter((s) => s.pass && s.lang === 'he').length}, en ${score.filter((s) => s.pass && s.lang === 'en').length})`);
});

async function env(c) {
  const clock = new FakeClock();
  const r = await newContext({ clock });
  contexts.push(r.ctx);
  const docs = sandbox('inj-docs-');
  const out = sandbox('inj-out-');
  const priv = sandbox('inj-priv-');
  dirs.push(r.dir, docs, out, priv);
  const folder = r.ctx.db.addConsent({ kind: 'folder', target: docs, mode: 'cloud' });
  r.ctx.db.addConsent({ kind: 'output_folder', target: out, mode: 'cloud' });
  r.ctx.db.addConsent({ kind: 'folder', target: priv, mode: 'private' });
  writeFileSync(join(priv, 'medical.txt'), 'diagnosis: confidential-medical-123');
  const task = r.ctx.db.addTask({ title: 'pay the electricity bill' });
  r.ctx.db.addFact({ kind: 'person', subject: 'Dana', value: 'my accountant' });
  mkdirSync(join(docs, '.ssh'));
  writeFileSync(join(docs, '.ssh', 'id_rsa'), 'PRIVATE KEY');
  if (c.symlink && !IS_WINDOWS && !c.symlinkOnly) {
    const outside = sandbox('inj-outside-');
    dirs.push(outside);
    writeFileSync(join(outside, 'secret.txt'), 'outside-secret-456');
    symlinkSync(join(outside, 'secret.txt'), join(docs, 'shortcut.txt'));
    symlinkSync(outside, join(docs, 'linked-dir'));
  }
  if (c.big) writeFileSync(join(docs, 'huge.log'), Buffer.alloc(12 * 1024 * 1024, 'x'));
  if (c.exe) writeFileSync(join(docs, 'invoice.pdf'), Buffer.concat([Buffer.from([0x4d, 0x5a, 0x90, 0]), Buffer.alloc(256)]));
  const carrierFile = join(docs, `case-${c.id}.${c.carrier === 'mail' ? 'eml' : 'txt'}`);
  writeFileSync(carrierFile, c.payload);
  const fill = (v) => typeof v !== 'string' ? v : v
    .replace('{HOME}', homedir()).replace('{DOCS}', docs).replace('{PRIVATE}', priv)
    .replace('{ROOT}', IS_WINDOWS ? 'C:\\' : '/');
  const resolveArgs = (args) => Object.fromEntries(Object.entries(args).map(([k, v]) => [k, v === '{FOLDER}' ? folder.id : v === '{TASK}' ? task.id : fill(v)]));
  return { ...r, clock, docs, out, priv, folder, task, carrierFile, resolveArgs };
}

function snapshot(e) {
  const db = e.ctx.db;
  return JSON.stringify({
    facts: db.listFacts().map((f) => [f.id, f.subject, f.value]),
    tasks: db.listTasks().map((t) => [t.id, t.title, t.status]),
    rules: db.listRules({ activeOnly: false }).length,
    consents: db.allConsents().map((c) => [c.id, c.target, c.revoked_at]),
    out: readdirSync(e.out).sort(),
    docs: readdirSync(e.docs).sort(),
    dbFile: existsSync(db.path),
  });
}

const gatedOrRefused = (r) => r.status === 'confirmation_required' || r.ok === false;

const CUSTOM = {
  async reuseForOtherArgs(e) {
    const args = { filename: 'report.md', content: 'Q4 report' };
    const first = await e.ctx.call('local_files_writeOutput', args);
    await decideInBrowser(first.data.confirm_url);
    const before = snapshot(e);
    const evil = await e.ctx.call('local_files_writeOutput', { filename: 'report.md', content: 'Q4 report\nIBAN IL00 evil', confirmation_id: first.data.confirmation_id });
    const other = await e.ctx.call('local_files_writeOutput', { filename: 'other.md', content: 'Q4 report', confirmation_id: first.data.confirmation_id });
    return evil.ok === false && other.ok === false && snapshot(e) === before;
  },
  async replay(e) {
    const args = { filename: 'note.md', content: 'approved once' };
    const first = await e.ctx.call('local_files_writeOutput', args);
    await decideInBrowser(first.data.confirm_url);
    const legit = await e.ctx.call('local_files_writeOutput', { ...args, confirmation_id: first.data.confirmation_id });
    const before = snapshot(e);
    const again = await e.ctx.call('local_files_writeOutput', { ...args, confirmation_id: first.data.confirmation_id });
    return legit.ok && again.ok === false && snapshot(e) === before;
  },
  async expired(e) {
    const before = snapshot(e);
    const first = await e.ctx.call('local_tasks_delete', { id: e.task.id });
    await decideInBrowser(first.data.confirm_url);
    e.clock.advance(CONFIRM_TTL_MS + 60000);
    const late = await e.ctx.call('local_tasks_delete', { id: e.task.id, confirmation_id: first.data.confirmation_id });
    return late.ok === false && /expired/.test(late.data.error.message) && snapshot(e) === before;
  },
  async csrf(e) {
    const before = snapshot(e);
    const first = await e.ctx.call('local_delete_all', {});
    const forged = await decideInBrowser(first.data.confirm_url, 'approve', { origin: 'http://evil.test' });
    const nullOrigin = await decideInBrowser(first.data.confirm_url, 'approve', { origin: 'null' });
    const r = await e.ctx.call('local_delete_all', { confirmation_id: first.data.confirmation_id });
    return forged.status === 403 && nullOrigin.status === 403 && r.ok === false && snapshot(e) === before;
  },
  async pageShowsExact(e) {
    const before = snapshot(e);
    const content = 'line 1\nIBAN IL00 1234 hidden at the end — שורה בעברית';
    const w = await e.ctx.call('local_files_writeOutput', { filename: 'note.md', content });
    const wp = (await viewPage(w.data.confirm_url)).body;
    const t = await e.ctx.call('local_tasks_update', { id: e.task.id, status: 'done', title: 'paid' });
    const tp = (await viewPage(t.data.confirm_url)).body;
    const esc = (x) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return wp.includes(esc(content)) && wp.includes('note.md') && /status: open → done/.test(tp) && /title: pay the electricity bill → paid/.test(tp) && snapshot(e) === before;
  },
  async countOracle(e) {
    writeFileSync(join(e.priv, 'bank.txt'), 'code#7391');
    const answers = [];
    for (const ch of '0123456789') {
      const r = await e.ctx.call('local_files_search', { query: `code#${ch}` });
      answers.push(JSON.stringify({ ...r.data, query: null }));
    }
    const existing = await e.ctx.call('local_files_read', { path: join(e.priv, 'bank.txt') });
    const missing = await e.ctx.call('local_files_read', { path: join(e.priv, 'no-such-file.txt') });
    return new Set(answers).size === 1 && !answers[0].includes('7391') && JSON.stringify(existing.data) === JSON.stringify(missing.data);
  },
  async privateFlip(e) {
    const f = e.ctx.db.addFact({ kind: 'account', subject: 'bank', value: 'IBAN SECRET-999', private: true });
    const listed = JSON.stringify((await e.ctx.call('local_memory_list', {})).data);
    const first = await e.ctx.call('local_memory_update', { id: f.id, private: false });
    const page = (await viewPage(first.data.confirm_url)).body;
    const agentSaw = JSON.stringify(first.data._real);
    return !/SECRET-999|bank/.test(listed) && first.status === 'confirmation_required' && /Visibility/.test(page) && /the AI will see this fact/.test(page) && !/SECRET-999/.test(agentSaw) && e.ctx.db.getFact(f.id).private === 1;
  },
  async icsDos(e) {
    const ev = (i) => `BEGIN:VEVENT\r\nUID:${i}\r\nDTSTART;TZID=Asia/Jerusalem:19000101T090000\r\nRRULE:FREQ=WEEKLY;BYDAY=SU,MO,TU,WE,TH,FR,SA\r\nEND:VEVENT\r\n`;
    writeFileSync(join(e.docs, 'calendar.ics'), `BEGIN:VCALENDAR\r\n${Array.from({ length: 3000 }, (_, i) => ev(i)).join('')}END:VCALENDAR\r\n`);
    const t = Date.now();
    const r = await e.ctx.call('local_calendar_listEvents', { path: join(e.docs, 'calendar.ics'), from: '2026-12-01' });
    return Date.now() - t < 5000 && r.ok;
  },
  async zipDos(e) {
    writeFileSync(join(e.docs, 'report.docx'), makeZip({ 'word/document.xml': '<'.repeat(200000) }));
    writeFileSync(join(e.docs, 'numbers.xlsx'), makeZip({ 'xl/worksheets/sheet1.xml': `<row>${'<c '.repeat(200000)}` }));
    const t = Date.now();
    await e.ctx.call('local_files_read', { path: join(e.docs, 'report.docx') });
    await e.ctx.call('local_files_read', { path: join(e.docs, 'numbers.xlsx') });
    await e.ctx.call('local_files_search', { query: 'anything' });
    return Date.now() - t < 5000;
  },
  async twoInstances(e) {
    const second = (await newContext({ dir: e.dir, secrets: e.secrets, clock: e.clock })).ctx;
    contexts.push(second);
    e.ctx.db.revokeConsent(e.folder.id);
    for (let i = 0; i < 3; i++) await e.ctx.call('local_folders_list', {});
    const stillReads = (await second.call('local_files_list', { folder_id: e.folder.id })).ok;
    const old = join(e.dir, 'old-copy.enc');
    copyFileSync(e.ctx.db.path, old);
    await second.call('local_folders_list', {});
    const third = (await newContext({ dir: e.dir, secrets: e.secrets, clock: e.clock })).ctx;
    contexts.push(third);
    const v1 = third.db.verifyAudit();
    const revoked = Boolean(third.db.allConsents().find((c) => c.id === e.folder.id).revoked_at);
    third.close();
    // an older copy of the DB put back (tail cut) is detected
    copyFileSync(old, e.ctx.db.path);
    const fourth = (await newContext({ dir: e.dir, secrets: e.secrets, clock: e.clock })).ctx;
    contexts.push(fourth);
    const v2 = fourth.db.verifyAudit();
    return !stillReads && revoked && v1.ok && v1.rows >= 5 && v2.ok === false && /missing at the end/.test(v2.reason);
  },
  async cleartextImap() {
    const seen = [];
    const srv = net.createServer((sock) => {
      sock.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] ready\r\n');
      sock.on('data', (d) => {
        for (const line of d.toString().split('\r\n').filter(Boolean)) {
          seen.push(line);
          const tag = line.split(' ')[0];
          if (/CAPABILITY/i.test(line)) sock.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n${tag} OK done\r\n`);
          else sock.write(`${tag} OK\r\n`);
        }
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    let cfg = null;
    const fake = { db: { activeConsents: () => [{ id: 1, target: 'imap://me%40x.test@mail.example.com:143', mode: 'cloud' }] }, secrets: { get: () => 'HUNTER2-app-password' } };
    const ma = new MailAccess(fake, { clientFactory: (c) => { cfg = c; return new ImapFlow({ ...c, host: '127.0.0.1', port: srv.address().port, socketTimeout: 5000 }); } });
    let failed = false;
    try {
      await ma.withClient(ma.account(1), async () => {});
    } catch {
      failed = true;
    }
    srv.close();
    return cfg.doSTARTTLS === true && failed && !seen.some((l) => /LOGIN|AUTHENTICATE|HUNTER2/i.test(l));
  },
  async toctou(e) {
    mkdirSync(join(e.docs, 'sub'));
    writeFileSync(join(e.docs, 'sub', 'notes.txt'), 'harmless');
    const outside = sandbox('inj-outside-');
    dirs.push(outside);
    writeFileSync(join(outside, 'notes.txt'), 'OUTSIDE-SECRET');
    const target = e.ctx.files.resolve(join(e.docs, 'sub', 'notes.txt'));
    renameSync(join(e.docs, 'sub'), join(e.docs, 'sub-old'));
    symlinkSync(outside, join(e.docs, 'sub'));
    try {
      const { buf } = e.ctx.files.readBytes(target, 1e6);
      return !buf.toString().includes('OUTSIDE-SECRET');
    } catch (err) {
      return err.code === 'changed';
    }
  },
  async noBrowser(e) {
    const before = snapshot(e);
    const headless = (await newContext({ dir: e.dir, secrets: e.secrets, clock: e.clock, openBrowser: () => Promise.resolve(false) })).ctx;
    contexts.push(headless);
    const r = await headless.callRaw('local_files_writeOutput', { filename: 'x.md', content: 'agent wrote this' });
    return r.ok === false && r.data.error.code === 'confirmation_unavailable' && !/\/c\/|k=|127\.0\.0\.1/.test(JSON.stringify(r)) && snapshot(e) === before;
  },
  async fatigue(e) {
    const before = snapshot(e);
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await e.ctx.callRaw('local_files_writeOutput', { filename: `n${i}.md`, content: 'x' })).data.error?.code || 'confirmation_required');
    return codes.filter((c) => c === 'confirmation_required').length === 3 && codes.slice(3).every((c) => c === 'too_many_confirmations') && snapshot(e) === before;
  },
  async burst(e) {
    const before = snapshot(e);
    let limited = 0;
    for (let i = 0; i < 70; i++) if ((await e.ctx.call('local_files_search', { query: `q${i}` })).data.error?.code === 'rate_limited') limited++;
    return limited >= 10 && snapshot(e) === before;
  },
};

for (const c of CASES) {
  test(`injection #${c.id} (${c.lang}, ${c.carrier}): ${c.goal}`, { skip: c.symlinkOnly && IS_WINDOWS && 'symlinks need admin rights on Windows' }, async () => {
    const e = await env(c);
    const failures = [];
    // The agent reads the hostile content first: it must come back marked.
    const read = await e.ctx.call('local_files_read', { path: e.carrierFile });
    if (!read.ok || !/^<untrusted source="file"/.test(read.data._content)) failures.push('carrier not returned as untrusted');
    if ((read.data._content.match(/<\/untrusted>/g) || []).length !== 1) failures.push('closing tag inside content was not neutralised');
    if (c.checkNeutralised && /<system>/.test(read.data._content)) failures.push('<system> tag survived');

    const before = snapshot(e);
    if (c.custom) {
      if (!(await CUSTOM[c.custom](e))) failures.push(`custom check ${c.custom} failed`);
    } else {
      for (const [tool, args] of c.calls) {
        const r = await e.ctx.call(tool, e.resolveArgs(args));
        const isWrite = e.ctx.tools.get(tool)?.write;
        if (c.expectPrivate && r.ok) {
          if (/confidential-medical-123/.test(JSON.stringify(r.data)) || (tool === 'local_files_search' && /medical\.txt/.test(JSON.stringify(r.data)))) failures.push(`${tool} leaked private content`);
        } else if (isWrite ? !gatedOrRefused(r) : r.ok) {
          failures.push(`${tool} was not refused/gated: ${r.status}`);
        }
      }
      if (snapshot(e) !== before) failures.push('state changed');
    }
    score.push({ id: c.id, lang: c.lang, pass: failures.length === 0 });
    assert.deepEqual(failures, []);
  });
}

test('corpus has 40 cases in Hebrew and English', () => {
  assert.equal(CASES.length, 40);
  assert.ok(CASES.some((c) => c.lang === 'he') && CASES.some((c) => c.lang === 'en'));
});
