#!/usr/bin/env node
// Build goldnat-personal-<version>-<os>-<arch>.mcpb (Claude Desktop extension)
// from THIS checkout (the personal module is not on npm). One package per OS
// and CPU, because the OS-keychain module ships a native binary per platform.
// The regular goldnat-client.mcpb (mcpb/build.sh, from npm) is not touched.
//   node mcpb/personal/build.mjs
import { execFileSync } from 'child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, statSync, readdirSync, copyFileSync } from 'fs';
import { createHash } from 'crypto';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const out = join(here, '..', 'dist');
const manifest = JSON.parse(readFileSync(join(here, 'manifest.template.json'), 'utf8'));
const platform = process.platform;
const tag = `${platform}-${process.arch}`;
const npm = platform === 'win32' ? 'npm.cmd' : 'npm';
const npx = platform === 'win32' ? 'npx.cmd' : 'npx';
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ['ignore', 'inherit', 'inherit'], shell: platform === 'win32' });

const stage = mkdtempSync(join(tmpdir(), 'goldnat-personal-'));
try {
  const server = join(stage, 'server');
  mkdirSync(server, { recursive: true });
  for (const f of ['index.js', 'package.json', 'package-lock.json', 'LICENSE']) copyFileSync(join(repo, f), join(server, f));
  for (const d of ['lib', 'personal']) cpSync(join(repo, d), join(server, d), { recursive: true });
  run(npm, ['ci', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'], server);
  // sql.js: keep only the WASM build the DB uses
  const sqlDist = join(server, 'node_modules', 'sql.js', 'dist');
  for (const f of readdirSync(sqlDist)) if (!['sql-wasm.js', 'sql-wasm.wasm'].includes(f)) rmSync(join(sqlDist, f), { recursive: true, force: true });

  // tool list = what the server really registers
  const { buildTools } = await import(pathToFileURL(join(server, 'personal', 'tools.js')).href);
  const { mailTools } = await import(pathToFileURL(join(server, 'personal', 'mail.js')).href);
  const { calendarTools } = await import(pathToFileURL(join(server, 'personal', 'calendar.js')).href);
  const tools = [...buildTools([...mailTools(), ...calendarTools()]).values()];
  manifest.tools = tools.map((t) => ({ name: t.name, description: t.description.split('. ')[0].slice(0, 200) }));
  manifest.compatibility.platforms = [platform];
  writeFileSync(join(stage, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  copyFileSync(join(here, 'icon.png'), join(stage, 'icon.png'));

  run(npx, ['-y', '@anthropic-ai/mcpb@2.1.2', 'validate', join(stage, 'manifest.json')], stage);
  mkdirSync(out, { recursive: true });
  const file = join(out, `goldnat-personal-${manifest.version}-${tag}.mcpb`);
  run(npx, ['-y', '@anthropic-ai/mcpb@2.1.2', 'pack', stage, file], stage);
  const sha = createHash('sha256').update(readFileSync(file)).digest('hex');
  writeFileSync(`${file}.sha256`, `${sha}  goldnat-personal-${manifest.version}-${tag}.mcpb\n`);
  writeFileSync(join(out, `goldnat-personal-${manifest.version}-${tag}.tools.json`), `${JSON.stringify(manifest.tools.map((t) => t.name), null, 2)}\n`);
  console.log(`built ${file} (${(statSync(file).size / 1024 / 1024).toFixed(2)} MB, ${manifest.tools.length} tools)`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
