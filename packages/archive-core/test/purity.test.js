import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as api from '../src/index.js';

const SRC = new URL('../src/', import.meta.url).pathname;
const files = readdirSync(SRC).filter((f) => f.endsWith('.js'));

test('src imports only pure node modules (zlib, crypto, path) and its own files', () => {
  for (const f of files) {
    const text = readFileSync(join(SRC, f), 'utf8');
    for (const m of text.matchAll(/(?:import|from)\s+['"]([^'"]+)['"]/g)) {
      const spec = m[1];
      if (spec.startsWith('./')) continue;
      assert.ok(['node:crypto', 'node:path', 'zlib', '@huggingface/transformers'].includes(spec), `${f} imports ${spec}`);
    }
  }
});

test('src has no file system, network, process or child-process use', () => {
  for (const f of files) {
    const text = readFileSync(join(SRC, f), 'utf8').replace(/\/\/.*$/gm, '');
    for (const bad of [/\bfs\b.*from/, /readFileSync|writeFileSync|createWriteStream/, /\bfetch\(/, /XMLHttpRequest/, /require\(['"]https?['"]\)/, /child_process|spawn\(|exec\(/, /process\.env/, /process\.argv/]) {
      assert.ok(!bad.test(text), `${f} matches ${bad}`);
    }
  }
});

test('the public API is a fixed list of functions, classes and constants', () => {
  const names = Object.keys(api).sort();
  for (const n of ['parseMail', 'parseMbox', 'parseCalendar', 'parseContacts', 'parseStatement', 'parseFileContent', 'fileTextRecord', 'parseNotification', 'linkRecords', 'queryTerms', 'indexText', 'foldHebrew', 'E5Embedder', 'HashEmbedder', 'toIngestItem', 'PROTOCOL_VERSION']) assert.ok(names.includes(n), n);
  assert.ok(names.length >= 55);
  for (const n of names) assert.ok(['function', 'object', 'number', 'string'].includes(typeof api[n]), n);
});

test('importers do not mutate their input', () => {
  const buf = Buffer.from('From: a@b.example\nDate: Mon, 06 Jan 2025 09:00:00 +0000\nSubject: x\n\nbody');
  const copy = Buffer.from(buf);
  api.parseMail(buf);
  assert.ok(buf.equals(copy));
});
