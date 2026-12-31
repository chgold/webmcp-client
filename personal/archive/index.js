// Personal archive facade: open, import, link, index meaning, and the
// read-only MCP tools local_archive_* (MCP tool names allow only
// [A-Za-z0-9_-], so "local.archive.search" is spelled local_archive_search).
import { existsSync } from 'fs';
import { join } from 'path';
import { ArchiveStore } from './store.js';
import { importPath } from './importers.js';
import { linkAll } from './link.js';
import { E5Embedder, HashEmbedder } from './embed.js';
import { wrapUntrusted } from '../untrusted.js';

export const ARCHIVE_FILE = 'archive.db.enc';
export { ArchiveStore, importPath, linkAll, E5Embedder, HashEmbedder };

export function archiveExists(dir) {
  return existsSync(join(dir, ARCHIVE_FILE));
}

export async function openArchive({ dir, secrets }) {
  return ArchiveStore.open({ dir, secrets, file: ARCHIVE_FILE });
}

// GOLDNAT_ARCHIVE_EMBEDDER: e5 (default when vectors of that model exist) |
// hash (test stand-in) | off
export function pickEmbedder(store, env = process.env) {
  const want = env.GOLDNAT_ARCHIVE_EMBEDDER;
  if (want === 'off') return null;
  if (want === 'hash') return new HashEmbedder();
  const e5 = new E5Embedder({ threads: 2 });
  if (want === 'e5') return e5;
  const has = store.all('SELECT model FROM vectors GROUP BY model').map((r) => r.model);
  return has.includes(e5.id) ? e5 : has.includes(new HashEmbedder().id) ? new HashEmbedder() : null;
}

export function passageText(it) {
  return `${it.title || ''}${it.context ? ` (${it.context})` : ''}\n${String(it.body_text || '').slice(0, 600)}`.replace(/\s+/g, ' ').trim();
}

// Embeds every item that has no vector yet; one batch at a time.
export async function indexMeaning(store, embedder, { batch = 64, onProgress = () => {} } = {}) {
  const todo = store.itemsWithoutVectors(embedder.id);
  const t0 = performance.now();
  for (let i = 0; i < todo.length; i += batch) {
    const part = todo.slice(i, i + batch);
    const vecs = await embedder.embedPassages(part.map(passageText));
    store.tx(() => part.forEach((it, j) => store.putVector(it.id, embedder.id, vecs[j])));
    onProgress(Math.min(i + batch, todo.length), todo.length);
  }
  return { embedded: todo.length, ms: Math.round(performance.now() - t0) };
}

export async function importAll(store, paths, { me = [], now, ...opts } = {}) {
  const results = [];
  for (const p of paths) results.push({ path: p, ...(await importPath(store, p, { me, ...opts })) });
  const links = linkAll(store, { now });
  store.save();
  return { results, links };
}

// ---------- MCP tools (read-only) ----------
const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description) => ({ type: 'integer', description });
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const DATE = 'YYYY-MM-DD';

const hitOut = (h) => ({ ...h, title: wrapUntrusted(`archive:${h.source}`, `item:${h.id}`, h.title || ''), snippet: h.snippet ? wrapUntrusted(`archive:${h.source}`, `item:${h.id}`, h.snippet) : null });

async function archiveOf(ctx) {
  if (!ctx._archive) {
    ctx._archive = await openArchive({ dir: ctx.dir, secrets: ctx.secrets });
    ctx._archiveEmbedder = pickEmbedder(ctx._archive);
  }
  return ctx._archive;
}

export function archiveTools() {
  return [
    {
      name: 'local_archive_search', source: 'archive', write: false,
      description: 'Search the personal archive (mail, bank and card lines, calendar, reminders, contacts, files) by words AND by meaning, with optional date range, source and person/organisation filters. Every hit has its source, date and a snippet. Use the dates/amounts in the hits, do not guess them.',
      inputSchema: schema({ query: str('What to find, in any wording (Hebrew or English)'), from: str(`From date ${DATE}`), to: str(`To date ${DATE}`), source: str('mail, bank, card, calendar, reminders, contacts, files', { enum: ['mail', 'bank', 'card', 'calendar', 'reminders', 'contacts', 'files'] }), kind: str('mail, invoice, transaction, event, reminder, contact, file', { enum: ['mail', 'invoice', 'transaction', 'event', 'reminder', 'contact', 'file'] }), person: str('Only items linked to this person or organisation (name or e-mail)'), limit: int('Max hits (default 10, max 50)') }),
      run: async (a, ctx) => {
        const st = await archiveOf(ctx);
        const r = await st.search({ ...a, limit: Math.min(50, a.limit || 10), embedder: ctx._archiveEmbedder });
        return { mode: r.mode, ms: r.ms, hits: r.hits.map(hitOut), _count: r.hits.length };
      },
    },
    {
      name: 'local_archive_timeline', source: 'archive', write: false,
      description: 'Everything about one person, organisation or topic in date order (mails, payments, events, files), with the sum of card/bank lines. Give person, organisation or topic.',
      inputSchema: schema({ person: str('Person name or e-mail'), organisation: str('Organisation / supplier name'), topic: str('A topic in words, e.g. "arnona appeal"'), from: str(`From date ${DATE}`), to: str(`To date ${DATE}`), limit: int('Max events (default 50)') }),
      run: async (a, ctx) => {
        if (!a.person && !a.organisation && !a.topic) throw Object.assign(new Error('give person, organisation or topic'), { code: 'bad_args' });
        const st = await archiveOf(ctx);
        const r = await st.timeline({ ...a, limit: Math.min(200, a.limit || 50), embedder: ctx._archiveEmbedder });
        return { ...r, events: r.events.map((e) => ({ ...e, title: wrapUntrusted(`archive:${e.source}`, `item:${e.id}`, e.title || '') })), _count: r.events.length };
      },
    },
    {
      name: 'local_archive_commitments', source: 'archive', write: false,
      description: 'Commitments found in the archive by rules in code: what was promised, to whom, by when, and whether it was done (with the evidence item ids). status: open, done, cancelled, overdue.',
      inputSchema: schema({ status: str('open, done, cancelled or overdue', { enum: ['open', 'done', 'cancelled', 'overdue'] }), due_before: str(`Due on or before ${DATE}`), person: str('Person / organisation'), from: str(`Said from ${DATE}`), to: str(`Said until ${DATE}`), limit: int('Max (default 50)') }),
      run: async (a, ctx) => {
        const st = await archiveOf(ctx);
        const rows = st.commitments({ ...a, limit: Math.min(200, a.limit || 50) });
        return { commitments: rows.map((c) => ({ ...c, what: wrapUntrusted('archive:commitment', `item:${c.item_id}`, c.what), item_title: wrapUntrusted('archive', `item:${c.item_id}`, c.item_title || '') })), _count: rows.length };
      },
    },
    {
      name: 'local_archive_item', source: 'archive', write: false,
      description: 'One archive item in full: text, people and organisations, links (payment of an invoice, related event, duplicate), its thread and commitments.',
      inputSchema: schema({ id: int('Item id from search or timeline') }, ['id']),
      run: async (a, ctx) => {
        const st = await archiveOf(ctx);
        const it = st.item(Number(a.id));
        if (!it) throw Object.assign(new Error(`item ${a.id} not found`), { code: 'not_found' });
        const { body_text: body, title, ...rest } = it;
        return { ...rest, title: wrapUntrusted(`archive:${it.source}`, `item:${it.id}`, title || ''), _count: 1, _content: wrapUntrusted(`archive:${it.source}`, `item:${it.id}`, String(body || '').slice(0, 50000)) };
      },
    },
    {
      name: 'local_archive_stats', source: 'archive', write: false,
      description: 'What the archive holds: counts per source and kind, date range, entities, links, commitments, meaning index.',
      inputSchema: schema({}),
      run: async (_a, ctx) => ({ ...(await archiveOf(ctx)).stats(), meaning_model: ctx._archiveEmbedder?.id || null, _count: 1 }),
    },
  ];
}
