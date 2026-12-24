#!/usr/bin/env node
// Smoke test of a built goldnat-personal .mcpb, run the way Claude Desktop runs
// it: unpack, take manifest.server.mcp_config, fill ${__dirname} and the user
// settings, start it over stdio, then check the tool list against the
// manifest, a folder chosen in the settings, PDF reading, and that a write
// stops at confirmation_required with no page URL in the result.
//   node mcpb/personal/smoke.mjs <file.mcpb> [--imap creds.json]
import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, writeFileSync, copyFileSync, mkdirSync, rmSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = dirname(fileURLToPath(import.meta.url));
const [file] = process.argv.slice(2);
const imapIdx = process.argv.indexOf('--imap');
const imap = imapIdx > 0 ? JSON.parse(readFileSync(process.argv[imapIdx + 1], 'utf8')) : null;
// not under os.tmpdir(): on Windows that is inside AppData, which the files tool refuses by design
mkdirSync(join(here, '..', '..', '.test-sandbox'), { recursive: true });
const work = mkdtempSync(join(here, '..', '..', '.test-sandbox', 'gp-smoke-'));
const fail = (m) => { console.error(`SMOKE FAIL: ${m}`); process.exitCode = 1; };
try {
  const dir = join(work, 'ext');
  mkdirSync(dir);
  execFileSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['-y', '@anthropic-ai/mcpb@2.1.2', 'unpack', file, dir], { stdio: 'ignore', shell: process.platform === 'win32' });
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  const home = join(work, 'home');
  const docs = join(home, 'Documents', 'goldnat-test');
  const out = join(home, 'Documents', 'goldnat-out');
  mkdirSync(docs, { recursive: true });
  mkdirSync(out, { recursive: true });
  copyFileSync(join(here, '..', '..', 'test', 'fixtures', 'hebrew-invoice.pdf'), join(docs, 'invoice.pdf'));
  writeFileSync(join(docs, 'note.txt'), 'שלום מהבדיקה');
  const user = { folders: [docs], private_folders: [], output_folder: out, mail_user: imap?.user || '', mail_host: imap?.host || '', mail_port: imap ? String(imap.port) : '', mail_starttls: imap && !imap.secure ? 'true' : 'false', mail_password: imap?.password || '' };
  const fill = (s) => s.replace('${__dirname}', dir).replace(/\$\{user_config\.(\w+)\}/g, (_m, k) => (Array.isArray(user[k]) ? '\u0000ARRAY:' + k : user[k] ?? ''));
  const args = [];
  for (const a of manifest.server.mcp_config.args) {
    const v = fill(a);
    if (v.startsWith('\u0000ARRAY:')) args.push(...user[v.slice(7)]);
    else args.push(v);
  }
  const env = Object.fromEntries(Object.entries(manifest.server.mcp_config.env || {}).map(([k, v]) => [k, fill(v)]));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    env: { ...process.env, ...env, HOME: home, USERPROFILE: home, GOLDNAT_PERSONAL_DIR: join(home, '.goldnat'), GOLDNAT_SECRET_BACKEND: 'file', GOLDNAT_BROWSER: JSON.stringify([process.execPath, '-e', '0']) },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'smoke', version: '1' }, { capabilities: {} });
  await client.connect(transport);
  const call = async (name, a) => {
    const r = await client.callTool({ name, arguments: a });
    return { head: JSON.parse(r.content[0].text), body: r.content[1]?.text || '', raw: JSON.stringify(r) };
  };
  try {
    const { tools } = await client.listTools();
    const live = tools.map((t) => t.name).sort();
    const declared = manifest.tools.map((t) => t.name).sort();
    if (JSON.stringify(live) !== JSON.stringify(declared)) fail(`tool list differs from the manifest: ${live.join(',')} vs ${declared.join(',')}`);
    const folders = await call('local_folders_list', {});
    if (!folders.head.folders.some((f) => f.purpose === 'read') || !folders.head.folders.some((f) => f.purpose === 'output')) fail('folders from the settings were not approved');
    const pdf = await call('local_files_read', { path: join(docs, 'invoice.pdf') });
    if (!/חשבונית מס 1042/.test(pdf.body)) fail(`PDF text not read: ${pdf.raw.slice(0, 300)}`);
    const w = await call('local_files_writeOutput', { filename: 'x.md', content: 'hello' });
    if (w.head.status !== 'confirmation_required' || /\/c\/|k=/.test(w.raw)) fail(`write not gated or URL leaked: ${w.raw.slice(0, 300)}`);
    if (imap) {
      const m = await call('local_mail_listRecent', { limit: 3 });
      if (m.head.status !== 'ok' || !(m.head.total > 0)) fail(`mail from the settings did not work: ${m.raw.slice(0, 300)}`);
      else console.log(`mail ok: ${m.head.total} messages, ${m.head.unseen} unseen`);
    }
    console.log(`smoke: ${live.length} tools match the manifest; folders from settings; PDF read; write gated, no URL leaked`);
  } finally {
    await client.close();
  }
} catch (e) {
  fail(e.stack || e.message);
} finally {
  rmSync(work, { recursive: true, force: true });
}
