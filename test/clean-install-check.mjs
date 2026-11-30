// Clean-machine install check for goldnat-client.
// Starts the globally installed client over MCP stdio against the public,
// read-only demo site and checks: tool list, one read call, a refused write,
// sites file permissions, webmcp_listSites and webmcp_removeSite.
//
// Usage: node clean-install-check.mjs <command> <manifestUrl> <token>
// Needs @modelcontextprotocol/sdk resolvable from the current directory.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { statSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

const [command, manifest, token] = process.argv.slice(2);
if (!command || !manifest || !token) {
  console.error('usage: node clean-install-check.mjs <command> <manifestUrl> <token>');
  process.exit(2);
}

const SITE = 'demo';
const META = ['webmcp_addSite', 'webmcp_removeSite', 'webmcp_listSites', 'webmcp_startAuth', 'webmcp_completeAuth', 'webmcp_refreshSites'];
let failures = 0;
const pass = (m) => console.log(`PASS ${m}`);
const fail = (m) => { failures++; console.log(`FAIL ${m}`); console.log(`::error::${m}`); };
const check = (ok, m) => (ok ? pass(m) : fail(m));
const textOf = (r) => (r?.content || []).map((c) => c.text || '').join('\n');

const isWin = process.platform === 'win32';
const transport = new StdioClientTransport({
  command,
  args: ['--site', `name=${SITE},manifest=${manifest},token=${token}`],
  stderr: 'inherit', // cross-spawn inside the SDK resolves .cmd shims on Windows
});
const client = new Client({ name: 'clean-install-check', version: '1.0.0' }, { capabilities: {} });

try {
  await client.connect(transport);
  const info = client.getServerVersion();
  console.log(`server: ${info?.name} ${info?.version}`);
  check(info?.version === '2.2.2', `initialize: server version is 2.2.2 (got ${info?.version})`);

  // Tools may load right after start; retry a few times.
  let tools = [];
  for (let i = 0; i < 10; i++) {
    tools = (await client.listTools()).tools.map((t) => t.name);
    if (tools.some((n) => n.startsWith(`${SITE}_`))) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.log(`tools (${tools.length}): ${tools.join(', ')}`);
  for (const m of META) check(tools.includes(m), `tools/list has meta tool ${m}`);
  const siteTools = tools.filter((n) => n.startsWith(`${SITE}_`));
  check(siteTools.length >= 3, `tools/list has demo site tools (${siteTools.length})`);

  const search = siteTools.find((n) => /searchPosts/i.test(n));
  check(!!search, 'demo site exposes a searchPosts tool');
  if (search) {
    const r = await client.callTool({ name: search, arguments: { search: 'brake' } });
    const t = textOf(r);
    console.log(`read result (first 300 chars): ${t.slice(0, 300).replace(/\s+/g, ' ')}`);
    check(!r.isError && t.length > 20 && /brake/i.test(t), 'read tool returns posts matching "brake"');
  }

  const listedWrite = siteTools.find((n) => /(create|update|delete)/i.test(n));
  const writeName = listedWrite || `${SITE}_wordpress_createPost`;
  console.log(`write tool tried: ${writeName} (${listedWrite ? 'listed' : 'not listed — called directly'})`);
  let refused = false;
  let wtext = '';
  try {
    const w = await client.callTool({ name: writeName, arguments: { title: 'clean install check', content: 'should be refused', status: 'publish' } });
    wtext = textOf(w);
    refused = !!w.isError;
  } catch (e) {
    wtext = e.message;
    refused = true;
  }
  console.log(`write answer (first 300 chars): ${wtext.slice(0, 300).replace(/\s+/g, ' ')}`);
  check(refused, 'write tool call is refused');

  // Same write sent straight to the site with the same token: the site itself must refuse it.
  const toolsUrl = manifest.replace(/aiconnect-manifest$/, 'aiconnect-tools') + '?name=wordpress.createPost';
  const hr = await fetch(toolsUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'clean install check', content: 'should be refused', status: 'publish' }),
  });
  const hbody = (await hr.text()).slice(0, 200).replace(/\s+/g, ' ');
  console.log(`direct site write: HTTP ${hr.status} ${hbody}`);
  check(hr.status >= 400 && hr.status < 500, `site refuses wordpress.createPost with 4xx (got ${hr.status})`);

  const cfgDir = join(homedir(), '.webmcp-client');
  const cfgFile = join(cfgDir, 'sites.json');
  check(existsSync(cfgFile), `sites file exists at ${cfgFile}`);
  if (isWin) {
    console.log('SKIP permission check on Windows');
  } else if (existsSync(cfgFile)) {
    const fm = (statSync(cfgFile).mode & 0o777).toString(8);
    const dm = (statSync(cfgDir).mode & 0o777).toString(8);
    check(fm === '600', `sites.json mode is 600 (got ${fm})`);
    check(dm === '700', `config dir mode is 700 (got ${dm})`);
  }

  const ls = textOf(await client.callTool({ name: 'webmcp_listSites', arguments: {} }));
  console.log(`listSites: ${ls.replace(/\s+/g, ' ').slice(0, 300)}`);
  check(ls.includes(SITE), 'webmcp_listSites shows the demo site');
  check(!ls.includes(token), 'webmcp_listSites does not print the full token');

  const rm = await client.callTool({ name: 'webmcp_removeSite', arguments: { name: SITE } });
  console.log(`removeSite: ${textOf(rm).replace(/\s+/g, ' ').slice(0, 200)}`);
  check(!rm.isError, 'webmcp_removeSite succeeds');
  let after = [];
  for (let i = 0; i < 5; i++) {
    after = (await client.listTools()).tools.map((t) => t.name);
    if (!after.some((n) => n.startsWith(`${SITE}_`))) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  check(!after.some((n) => n.startsWith(`${SITE}_`)), 'demo tools gone after removeSite');
  const ls2 = textOf(await client.callTool({ name: 'webmcp_listSites', arguments: {} }));
  check(!new RegExp(`\\b${SITE}\\b`).test(ls2) || /no webmcp sites/i.test(ls2), 'webmcp_listSites no longer shows the demo site');
} catch (e) {
  fail(`unexpected error: ${e?.stack || e}`);
} finally {
  await client.close().catch(() => {});
}

console.log(failures ? `RESULT: ${failures} check(s) failed` : 'RESULT: all checks passed');
process.exit(failures ? 1 : 0);
