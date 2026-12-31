// Shared helpers that build archive records (derived data of one item).
import { createHash } from 'node:crypto';
import { foldHebrew } from './normalize.js';

export const sha256Hex = (s) => createHash('sha256').update(s).digest('hex');

export function toBuffer(input) {
  if (typeof input === 'string') return Buffer.from(input, 'utf8');
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  throw new TypeError('expected a string, Buffer, Uint8Array or ArrayBuffer');
}

// Decodes bytes as UTF-8, falling back to windows-1255 (old Israeli exports).
export function decodeText(input) {
  if (typeof input === 'string') return input.replace(/^﻿/, '');
  const buf = toBuffer(input);
  const utf = new TextDecoder('utf-8', { fatal: false }).decode(buf).replace(/^﻿/, '');
  return utf.includes('�') ? new TextDecoder('windows-1255').decode(buf) : utf;
}

export function snippetOf(text, width = 220) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length <= width ? t : `${t.slice(0, width)}…`;
}

// A record: the derived data of one source item. No raw bytes, no storage ids.
export function makeRecord(it) {
  const occurred = new Date(it.occurred_at).toISOString();
  const text = String(it.text ?? '');
  const title = String(it.title ?? '');
  const contentHash = sha256Hex(`${it.source}|${it.kind}|${occurred}|${title}|${text}`);
  const bodyHash = text.length > 120
    ? sha256Hex(foldHebrew(`${title.replace(/^\s*((re|fw|fwd)\s*:\s*)+/i, '')}\n${text}`).replace(/[^\p{L}\p{N}]+/gu, ' ').trim())
    : null;
  return {
    ref: it.ref || contentHash,
    source: it.source,
    kind: it.kind,
    occurred_at: occurred,
    title,
    text,
    snippet: snippetOf(text),
    direction: it.direction ?? null,
    amount: it.amount ?? null,
    currency: it.currency ?? null,
    confidence: it.confidence ?? 1,
    thread_key: it.thread_key ?? null,
    thread_subject: it.thread_subject ?? null,
    meta: it.meta ?? null,
    entities: it.entities || [],
    content_hash: contentHash,
    body_hash: bodyHash,
  };
}

export function emptyStats() {
  return { read: 0, added: 0, skipped: 0, errors: 0 };
}

// Drops records whose content_hash or ref was already seen (same as the
// "idempotent import" of the desktop archive). Returns { records, skipped }.
export function dedupeRecords(records, seen = new Set()) {
  const out = [];
  let skipped = 0;
  for (const r of records) {
    if (seen.has(r.content_hash) || seen.has(`ref:${r.source}:${r.ref}`)) { skipped++; continue; }
    seen.add(r.content_hash);
    seen.add(`ref:${r.source}:${r.ref}`);
    out.push(r);
  }
  return { records: out, skipped };
}
