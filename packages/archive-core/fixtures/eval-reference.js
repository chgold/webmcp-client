// node fixtures/eval-reference.js [work-dir] [--seed 7]
// Generates the synthetic dataset, parses it with archive-core, links it,
// and runs the 200 questions through the in-memory reference adapter
// (words only: no meaning vectors).
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate, buildQuestions, runQuestions, NOW } from './eval.js';
import { ReferenceArchive } from './reference-adapter.js';
import { parseMbox, parseCalendar, parseContacts, parseStatement, parseFileContent, dedupeRecords } from '../src/index.js';

export async function loadSynthetic(dir, gold) {
  const me = [gold.me.email];
  const all = [];
  const add = (r) => all.push(...r.records);
  add(parseContacts(readFileSync(join(dir, 'contacts.vcf'))));
  add(parseMbox(readFileSync(join(dir, 'mail.mbox')), { me }));
  add(parseCalendar(readFileSync(join(dir, 'calendar.ics'))));
  add(parseCalendar(readFileSync(join(dir, 'reminders.ics'))));
  for (const f of ['card-2025.csv', 'card-2026.csv', 'bank-2025.csv', 'bank-2026.xlsx']) add(await parseStatement(readFileSync(join(dir, f)), { name: f }));
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
  for (const p of walk(join(dir, 'files'))) {
    const rel = relative(join(dir, 'files'), p);
    if (rel.endsWith('.pdf')) continue; // needs a PDF engine; the caller supplies one in production
    const r = await parseFileContent(readFileSync(p), { path: rel, modified: statSync(p).mtimeMs });
    if (r) all.push(r);
  }
  return dedupeRecords(all).records;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : mkdtempSync(join(tmpdir(), 'archive-core-'));
  const seed = process.argv.includes('--seed') ? Number(process.argv[process.argv.indexOf('--seed') + 1]) : 7;
  const gold = generate(dir, { seed });
  const records = await loadSynthetic(dir, gold);
  const archive = new ReferenceArchive(records, { now: NOW });
  const questions = buildQuestions(gold);
  const { summary } = await runQuestions({ questions, adapter: archive });
  console.log(JSON.stringify({ records: records.length, questions: questions.length, counts: archive.linked.counts, summary }, null, 1));
}
