// End-to-end over stdio: `goldnat-client --personal` as an MCP server, the
// way Claude Desktop runs it, plus the user CLI.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import { writeFileSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { startClient } from './harness.js';
import { sandbox, cleanup, decideInBrowser } from './personal-helpers.js';

const ENTRY = join(dirname(dirname(fileURLToPath(import.meta.url))), 'index.js');
const dirs = [];
after(() => dirs.forEach(cleanup));

test('personal server over stdio: tools listed, write gated, user CLI adds a folder', async () => {
  const home = sandbox('home-');
  const data = join(home, '.goldnat');
  const docs = sandbox('stdio-docs-');
  dirs.push(home, docs);
  // a stand-in "browser" program: records the page URL it was asked to open
  const browserLog = join(home, 'browser.log');
  const browserScript = join(home, 'browser.mjs');
  writeFileSync(browserScript, `import { appendFileSync } from 'fs';\nappendFileSync(${JSON.stringify(browserLog)}, process.argv[2] + '\\n');\n`);
  writeFileSync(join(docs, 'hello.txt'), 'שלום');
  const env = { ...process.env, GOLDNAT_PERSONAL_DIR: data, GOLDNAT_SECRET_BACKEND: 'file', GOLDNAT_BROWSER: JSON.stringify([process.execPath, browserScript]), HOME: home, USERPROFILE: home };
  execFileSync(process.execPath, [ENTRY, '--personal', 'add-folder', docs], { env });
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  const h = await startClient({ args: ['--personal'], home });
  try {
    const { tools } = await h.listTools();
    const names = tools.map((t) => t.name);
    assert.ok(names.includes('local_files_read') && names.includes('local_delete_all'));
    assert.ok(!names.some((n) => /send|pay|exec|fetch|shell|move|rename/i.test(n)), 'no send/pay/exec/fetch tools in phase 0');
    assert.ok(names.every((n) => /^[A-Za-z0-9_-]{1,64}$/.test(n)));
    assert.equal(tools.find((t) => t.name === 'local_files_writeOutput').annotations.readOnlyHint, false);

    const read = await h.callTool('local_files_read', { path: join(docs, 'hello.txt') });
    assert.match(read.content[1].text, /<untrusted source="file"[\s\S]*שלום/);

    const first = await h.callTool('local_tasks_add', { title: 'call the accountant' });
    const req = JSON.parse(first.content[0].text);
    assert.equal(req.status, 'confirmation_required');
    assert.ok(!JSON.stringify(first).includes('/c/'), 'the page URL never reaches the agent');
    const url = readFileSync(browserLog, 'utf8').trim().split(/\r?\n/).pop();
    assert.ok(!/[?&]k=/.test(url), 'no key in the URL the browser gets (argv / history)');
    assert.equal((await decideInBrowser(url)).status, 425, 'approve right after the page appeared is refused (dwell)');
    assert.equal((await decideInBrowser(url, 'approve', { readMs: 3100 })).status, 200);
    const done = await h.callTool('local_tasks_add', { title: 'call the accountant', confirmation_id: req.confirmation_id });
    assert.equal(JSON.parse(done.content[0].text).status, 'ok');
  } finally {
    await h.close();
  }
  const verify = JSON.parse(execFileSync(process.execPath, [ENTRY, '--personal', 'verify'], { env }).toString());
  assert.equal(verify.ok, true);
  assert.ok(verify.rows >= 4);
});
