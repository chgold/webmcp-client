// @goldnat/archive-core - hand-written types. Pure functions: text / bytes in
// memory in, derived records out. No storage, files, network or keys.

export type Bytes = string | Uint8Array | ArrayBuffer;
export const PROTOCOL_VERSION: 1;

// ---------- normaliser ----------
export function foldHebrew(s: unknown): string;
export function rawTokens(text: string): string[];
/** All index forms of one already-folded token (itself + Hebrew prefix-stripped forms / English stems). */
export function forms(tok: string): string[];
/** Text for a word index: every token with all its forms, space separated. */
export function indexText(text: string): string;
/** Query words without stop words; each word is a list of alternative forms (best-first: the word, then stems). */
export function queryTerms(text: string): string[][];
/** FTS-style MATCH string: forms of a word OR-ed, words OR-ed. null when there is nothing to search. */
export function ftsMatch(terms: string[][]): string | null;
/** Key to match names of people / organisations across sources. */
export function nameKey(name: string): string;

// ---------- extraction ----------
export interface Amount { value: number; currency: 'ILS' | 'USD' | 'EUR'; at: number }
export function parseNumber(s: unknown): number | null;
export function currencyOf(s: string): 'ILS' | 'USD' | 'EUR' | null;
export function amounts(text: string): Amount[];
/** A deadline in a sentence relative to when it was written; ISO date-time (Israel evening) or null. */
export function deadline(sentence: string, writtenAt: string | number | Date): string | null;
export function sentences(text: string): string[];
export const INVOICE_RE: RegExp;
export const RECEIPT_RE: RegExp;

// ---------- mail ----------
export function decodeWords(v: string): string;
export function parseHeaders(headText: string): Record<string, string | string[]>;
export interface ParsedMessage { headers: Record<string, any>; text: string; attachments: { filename: string; type: string; size: number }[] }
/** `raw` is the message as a byte-string (latin1 view of the bytes). Prefer parseMail() with bytes. */
export function parseMessage(raw: string): ParsedMessage;
export function parseAddressList(v: string): { name: string | null; email: string }[];
export function mboxMessages(text: string): Generator<string>;
export function htmlToText(html: string): string;

export type NotificationType =
  | 'card_purchase' | 'card_refund' | 'card_declined' | 'cash_withdrawal'
  | 'standing_order' | 'transfer_in' | 'transfer_out';
export interface Notification {
  type: NotificationType;
  direction: 'in' | 'out' | null;
  amount: number;
  currency: string;
  /** set when the charge was in a foreign currency (the first amount in the text) */
  charged_in?: string;
  merchant: string | null;
  card_last4: string | null;
  account_last4: string | null;
  /** YYYY-MM-DD: from the text, else the mail's Date header */
  date: string | null;
  date_from_body: boolean;
  time: string | null;
  issuer: string | null;
}
/** Bank / card notification mail (Hebrew + English) -> structured data, or null when it is not one. */
export function parseNotification(input: { subject?: string; body?: string; from?: string; date?: string | number | Date | null }): Notification | null;

// ---------- records ----------
export type RecordKind = 'mail' | 'invoice' | 'transaction' | 'event' | 'reminder' | 'contact' | 'file';
export type RecordSource = 'mail' | 'bank' | 'card' | 'calendar' | 'reminders' | 'contacts' | 'files';
export interface EntityRef {
  type: 'person' | 'org' | 'account' | 'amount';
  name?: string | null;
  email?: string | null;
  value?: number;
  currency?: string | null;
  is_me?: boolean;
  role?: string;
  aliases?: string[];
  other_emails?: string[];
}
/** The derived data of one source item. `text` is the extracted plain text (you passed it in; drop it if you do not need it). */
export interface ArchiveRecord {
  /** stable id inside its source: Message-ID, UID, statement line id, "path:size:mtime"; else content_hash */
  ref: string;
  source: RecordSource;
  kind: RecordKind;
  occurred_at: string; // ISO
  title: string;
  text: string;
  snippet: string;
  direction: 'in' | 'out' | null;
  amount: number | null;
  currency: string | null;
  confidence: number;
  thread_key: string | null;
  thread_subject: string | null;
  meta: Record<string, any> | null;
  entities: EntityRef[];
  /** sha256 of source|kind|time|title|text: same content = same hash */
  content_hash: string;
  /** sha256 of the folded body (bodies > 120 chars): same text, other message = same hash */
  body_hash: string | null;
}
export interface ImportStats { read: number; added: number; skipped: number; errors: number; profile?: string | null; confidence?: number }
export interface ImportResult { records: ArchiveRecord[]; stats: ImportStats }

export function makeRecord(it: Partial<ArchiveRecord> & { source: string; kind: string; occurred_at: string | number | Date; ref?: string | null }): ArchiveRecord;
export function dedupeRecords(records: ArchiveRecord[], seen?: Set<string>): { records: ArchiveRecord[]; skipped: number };
export function snippetOf(text: string, width?: number): string;
export function decodeText(input: Bytes): string;

// ---------- importers ----------
/** One RFC 5322 message (bytes or string) -> record, or null when From / Date are unusable. `me`: the user's own addresses. */
export function parseMail(input: Bytes, opts?: { me?: string[] }): ArchiveRecord | null;
export function parseMbox(input: Bytes, opts?: { me?: string[] }): ImportResult;
export function parseCalendar(input: Bytes, opts?: { tz?: string }): ImportResult;
export function parseContacts(input: Bytes): ImportResult;
export interface StatementProfile {
  id: string; label?: string; source: 'bank' | 'card'; note?: string;
  columns: Record<string, string[]>; date_order: 'DMY' | 'MDY' | 'auto'; currency: string;
  amount_sign?: 'positive_is_expense' | 'negative_is_expense';
}
export const PROFILES: StatementProfile[];
export function parseCsv(text: string): string[][];
export function parseDateCell(s: string, order?: 'DMY' | 'MDY' | 'auto'): number;
export function parseStatementRows(rows: string[][], opts?: { fileName?: string; profile?: string | null; profiles?: StatementProfile[] | null }): ImportResult;
export function parsePdfStatementText(text: string, opts?: { fileName?: string }): ImportResult;
/** csv / tsv / xlsx / pdf statement. For pdf pass pdfText: async (bytes) => string | { text }. */
export function parseStatement(input: Bytes, opts?: { name?: string; profile?: string | null; profiles?: StatementProfile[] | null; pdfText?: ((bytes: Uint8Array) => Promise<string | { text: string }>) | null }): Promise<ImportResult>;
export const TEXT_EXT: Set<string>;
export const FILE_EXT: Set<string>;
/** One file's bytes -> record of kind 'file', or null for an unsupported extension. `path` is relative to the folder. */
export function parseFileContent(input: Bytes, opts: { path: string; modified?: number | string; pdfText?: ((bytes: Uint8Array) => Promise<string | { text: string }>) | null }): Promise<ArchiveRecord | null>;
/** Text a client already extracted (connector `folder_text` message) -> record. */
export function fileTextRecord(f: { path: string; text: string; modified?: number | string; bytes?: number | null; confidence?: number }): ArchiveRecord;
export function mainAmount(text: string): Amount | null;
export function docxText(buf: Uint8Array): string;
export function xlsxText(buf: Uint8Array, maxChars?: number): string;

// ---------- linking and commitments ----------
export interface Entity { id: number; type: string; name: string | null; email: string | null; value: number | null; currency: string | null; is_me: boolean }
export interface Link { kind: 'payment_of' | 'event_of' | 'duplicate_of'; a: string; b: string; score: number; reason: string }
export interface Commitment {
  rule: 'promise_out' | 'promise_in' | 'pay_invoice' | 'unanswered';
  /** ref of the record the commitment was found in */
  item: string;
  who: string;
  to_whom: string | null;
  what: string;
  due_at: string | null;
  status: 'open' | 'done' | 'cancelled';
  evidence: string[];
  confidence: number;
  closed_by: string | null;
  /** status = open and due_at before `now` */
  overdue: boolean;
}
export interface LinkResult {
  entities: Entity[];
  /** record ref -> entity ids with their role */
  item_entities: Record<string, { entity_id: number; role: string }[]>;
  links: Link[];
  /** record ref -> words learned from links (e.g. the organisation behind a card line) */
  context: Record<string, string>;
  commitments: Commitment[];
  counts: Record<string, any>;
  /** non-enumerable helper: entity ids whose name / e-mail / alias contains the given words */
  findEntities(text: string, types?: string[]): number[];
}
export function linkRecords(records: ArchiveRecord[], opts?: { now?: string; tolerance?: number; windowBefore?: number; windowAfter?: number; windowDays?: number; unansweredDays?: number }): LinkResult;
export class EntityIndex {
  entities: Entity[];
  resolve(e: EntityRef): number | null;
  get(id: number): Entity;
  me(): Entity | null;
  merge(fromId: number, intoId: number): void;
  find(text: string, types?: string[]): number[];
}
export function nameSimilarity(a: string, b: string): number;
/** Only the new part of a reply (quoted history cut). */
export function ownText(body: string): string;

// ---------- ingest shape ----------
export interface IngestItem {
  source_ref: string;
  kind: RecordKind;
  occurred_at: string;
  title?: string;
  body_text?: string;
  direction?: 'in' | 'out' | 'none';
  thread_key?: string;
  participants?: { role: string; type?: 'person' | 'org'; name?: string; email?: string }[];
  amount?: number;
  currency?: string;
  confidence?: number;
  meta?: Record<string, any>;
}
export function toIngestItem(rec: ArchiveRecord): IngestItem;

// ---------- meaning vectors ----------
export interface Embedder {
  id: string;
  dim: number;
  embedQuery(q: string): Promise<Float32Array>;
  embedPassages(passages: string[]): Promise<Float32Array[]>;
}
export const E5_MODEL: string;
export class HashEmbedder implements Embedder {
  constructor(dim?: number);
  id: string; dim: number;
  embed(texts: string[]): Promise<Float32Array[]>;
  embedQuery(q: string): Promise<Float32Array>;
  embedPassages(ps: string[]): Promise<Float32Array[]>;
}
/** multilingual-e5-small. Loads lazily from `modelPath` (a local directory); never downloads. Needs the optional @huggingface/transformers. */
export class E5Embedder implements Embedder {
  constructor(opts: { modelPath?: string; threads?: number; batch?: number; loader?: (() => Promise<(texts: string[], o: object) => Promise<{ data: Float32Array; dims: number[] }>>) | null });
  id: string; dim: number;
  load(): Promise<unknown>;
  embed(texts: string[]): Promise<Float32Array[]>;
  embedQuery(q: string): Promise<Float32Array>;
  embedPassages(ps: string[]): Promise<Float32Array[]>;
}
export function passageText(rec: Pick<ArchiveRecord, 'title' | 'text'>, context?: string): string;
export function normalise(v: Float32Array): Float32Array;
export function quantise(v: Float32Array): Int8Array;
export function dequantise(q: Int8Array): Float32Array;
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number;
export const FUSION: { k: number; wWords: number; wVec: number; vecOnlyDepth: number; center: boolean; coord: number };
export function rankVectors(queryVec: ArrayLike<number>, docs: { id: string | number; vec: ArrayLike<number> }[], opts?: { k?: number; center?: boolean }): [string | number, number][];
export function fuseRankings(words: [string | number, number][], vec: [string | number, number][], opts?: { k?: number; wWords?: number; wVec?: number }): [string | number, number][];
