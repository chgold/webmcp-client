# @goldnat/archive-core

Pure functions that turn **text and bytes held in memory** into **derived records** for the Goldnat personal archive: a Hebrew-aware normaliser, parsers for mail / calendar / contacts / bank and card statements / plain files, bank and card notification parsing, invoice-to-payment links, commitment rules, and a wrapper for the local embedding model.

* No storage, no files, no network, no keys, no `process.env`. Input is a string or bytes you already have; output is plain JSON.
* ESM, Node >= 18.18, no runtime dependencies (the embedding model needs the optional `@huggingface/transformers`).
* Hand-written types in `index.d.ts`. `private: true`, MIT.
* Extracted from `chgold/webmcp-client` (`personal/archive/`, branch `feature/personal-archive`). On the synthetic dataset it reproduces the desktop archive exactly: words-only search 44.7% top-5, 134/134 payment links, commitments 100%/100%, unpaid invoices 100%.

```
npm test          # node --test, 164 tests, no network, ~7 s
npm run eval      # generates the synthetic dataset and runs the 200 questions (words only)
```

## Install

The package lives in a sub-folder of the repository `chgold/webmcp-client` (`packages/archive-core`).

* **npm cannot install a sub-folder from a git URL.** Checked: `npm install github:chgold/webmcp-client#<commit>` installs the repository ROOT (the desktop client, 127 packages), not this package.
* Use one of:
  1. **pnpm (checked, works):** `pnpm add "github:chgold/webmcp-client#<commit>&path:/packages/archive-core"`. The commit pins the version.
  2. **Sparse checkout at a commit (checked, works with any package manager):** `git clone --filter=blob:none --no-checkout https://github.com/chgold/webmcp-client && cd webmcp-client && git sparse-checkout set packages/archive-core && git checkout <commit>`, then `npm install ./packages/archive-core` (installs as a link) or copy the folder into your repository. `git archive <commit> packages/archive-core | tar -x` gives a clean copy.
  3. **Private npm registry:** we publish `@goldnat/archive-core@x.y.z` there on request (the package is shaped for it: `files`, `exports`, `types`; remove `"private": true` at publish time). `npm pack` produces the tarball.

## What goes in, what comes out

Everything returns **records** (plain objects) or **link results**. A record is the derived data of one source item:

```js
{
  ref,            // stable id inside its source: Message-ID, UID, statement line id, "path:size:mtime"
  source,         // 'mail' | 'bank' | 'card' | 'calendar' | 'reminders' | 'contacts' | 'files'
  kind,           // 'mail' | 'invoice' | 'transaction' | 'event' | 'reminder' | 'contact' | 'file'
  occurred_at,    // ISO date-time
  title, text, snippet,
  direction,      // 'in' | 'out' | null
  amount, currency,          // invoice total / transaction amount, ILS by default
  confidence,                // 1, or 0.6 / 0.8 for PDF text
  thread_key, thread_subject,
  entities: [{ type, name, email, role, is_me, value, currency, aliases, other_emails }],
  meta,           // attachments names, notification (below), calendar flags ...
  content_hash, body_hash    // sha256: same content / same body text
}
```

`text` is the extracted plain text you passed in. Drop it if you do not need it. `toIngestItem(record)` maps a record to the item shape of `POST /api/pa/v1/ingest` and the connector's `ingest_batch` (see `schema/connector-protocol-v1.json`).

## API

### Normaliser (Hebrew + English)

```js
import { foldHebrew, indexText, queryTerms, ftsMatch, nameKey } from '@goldnat/archive-core';

foldHebrew('שָׁלוֹם ש"ח');           // 'שלומ שח'  (niqqud, gershayim and final letters folded)
indexText('ובחשבונית');              // 'ובחשבונית בחשבונית חשבונית'  every form, for a word index
queryTerms('כמה שילמתי על החשבונית?');
// [ ['שילמתי'], ['החשבונית', 'חשבונית'] ]   stop words out; each word = alternative forms
ftsMatch(queryTerms('plumbers'));    // '"plumbers" OR "plumber"'
nameKey('ליסינג דרכים בע"מ');        // 'ליסינג דרכימ'  matches names across sources
```

Blind-index use (goldnat.ai): HMAC each form of `indexText()` / `queryTerms()`; the forms are the same on both sides.

### Mail

```js
import { parseMail, parseMbox } from '@goldnat/archive-core';

const rec = parseMail(rawRfc822Bytes, { me: ['noa@example.net'] });   // one message -> record | null
const { records, stats } = parseMbox(mboxBytes, { me: ['noa@example.net'] });
```

* MIME, base64 / quoted-printable, windows-1255, encoded-word headers, attachments (names only).
* Invoice detection: Hebrew + English markers and the main amount ("total / לתשלום"); `kind: 'invoice'`, `amount`, `currency`.
* `me` = the user's own addresses (decides `direction` and `is_me`).

### Bank / card notification mails

```js
import { parseNotification } from '@goldnat/archive-core';
parseNotification({ subject, body, from, date });
// { type: 'card_purchase', direction: 'out', amount: 85.5, currency: 'ILS',
//   merchant: 'סופר-שקד', card_last4: '1234', account_last4: null,
//   date: '2026-03-12', date_from_body: true, time: null, issuer: 'כרטיס שקד' }
```

Types: `card_purchase`, `card_refund`, `card_declined`, `cash_withdrawal`, `standing_order`, `transfer_in`, `transfer_out`. Returns `null` for ordinary mail. `parseMail` also puts the result in `record.meta.notification`; the record stays a `mail` (booking it as a `transaction` and matching it to a later statement line is the consumer's decision). Rules are generic; **per-bank templates must be calibrated on real mails** (see Known gaps).

### Calendar, contacts, statements, files

```js
import { parseCalendar, parseContacts, parseStatement, parseFileContent, fileTextRecord } from '@goldnat/archive-core';

parseCalendar(icsBytes, { tz: 'Asia/Jerusalem' });      // VEVENT -> 'event', VTODO -> 'reminder'; RRULE kept as text
parseContacts(vcfBytes);                                // nicknames and extra e-mails become aliases
await parseStatement(csvOrXlsxBytes, { name: 'card-2026.csv' });   // profile found from the header row
await parseStatement(pdfBytes, { name: 's.pdf', pdfText: async (bytes) => '…text…' });
await parseFileContent(bytes, { path: 'לקוחות/הצעה.docx', modified: '2026-02-01T00:00:00Z' });
fileTextRecord({ path, text, modified });               // text your own app already extracted
```

* Statement profiles: `PROFILES` (Israeli bank, Israeli card, generic English). Pass your own with `{ profiles: [...] }` (same shape; `parseStatementRows(rows, …)` takes rows you already split).
* PDF text extraction is **not** included (it needs an engine and a sandbox): pass `pdfText`.
* DOCX / XLSX text is read in memory (`zlib` only, with zip-bomb limits).
* Idempotency is yours: every record has a stable `ref` and a `content_hash`; `dedupeRecords(records, seen)` drops repeats.

### Links and commitments

```js
import { linkRecords } from '@goldnat/archive-core';
const r = linkRecords(allRecords, { now: new Date().toISOString() });
r.links;        // [{ kind: 'payment_of' | 'event_of' | 'duplicate_of', a: ref, b: ref, score, reason }]
r.commitments;  // [{ rule: 'promise_out' | 'promise_in' | 'pay_invoice' | 'unanswered', item, who, to_whom,
                //    what, due_at, status: 'open'|'done'|'cancelled', evidence: [ref...], confidence, closed_by, overdue }]
r.context;      // { [ref]: 'words learned from links' }  e.g. the card line gets the supplier's name
r.entities;     // people / organisations / amounts resolved across records; r.item_entities[ref] = [{ entity_id, role }]
r.findEntities('Dana');   // entity ids by name / e-mail / alias (non-enumerable helper)
```

* `payment_of`: invoice mail -> bank / card line by amount (1% tolerance), date window (-5 / +60 days) and name similarity; a confirmed link teaches that the merchant name on the card IS that organisation.
* Commitments by rules only (regexes for Hebrew + English), closed by later same-thread mails (attachment = fulfilled, "cancelled" words), a `payment_of` link, or "paid in cash". `overdue` is computed against `now`.
* Pure: same input and `now` give the same output; input records are not changed. Cost is roughly linear in the number of records (a regex over all known names, and a scan per invoice/event) and was measured on ~5,000 records in about one second; process one user's records per call.

### Meaning vectors

```js
import { E5Embedder, HashEmbedder, passageText, rankVectors, fuseRankings, FUSION } from '@goldnat/archive-core';

const e5 = new E5Embedder({ modelPath: '/models/Xenova/multilingual-e5-small', threads: 2 });  // lazy, offline
const q = await e5.embedQuery('כמה שילמתי לאינסטלטור');                 // "query: " prefix added
const ps = await e5.embedPassages(records.map((r) => passageText(r, r.context)));   // "passage: " prefix added
```

* The model is loaded on first use from the directory you give (`config.json`, `tokenizer.json`, `onnx/model_quantized.onnx`); it is never downloaded (`allowRemoteModels = false`). Install the optional `@huggingface/transformers` (>= 3) yourself.
* `HashEmbedder` is a deterministic stand-in for tests; its numbers are not the model's.
* Helpers: `quantise` / `dequantise` (int8), `rankVectors` (centred cosine), `fuseRankings` (reciprocal-rank fusion with the evaluated constants in `FUSION`: k 10, words 1, vectors 2, coord 2).

## Fixtures (`fixtures/`)

| File | What |
|---|---|
| `generate.js` | Synthetic 24-month dataset of one fictional person (mbox, ics, vcf, csv, xlsx, files, `gold.json`), deterministic per seed. `node fixtures/generate.js <dir> [--seed 7]` |
| `sample/` | The first quarter of seed 7 (392 mails, calendar, statements, files), committed. Rebuild: `node fixtures/make-sample.js` |
| `questions.js` | `buildQuestions(gold)` -> the 200 questions with gold answers |
| `eval.js` | `runQuestions({ questions, adapter })`: runner against a **caller-supplied** adapter `{ search, timeline, commitments }`; `goldKey(record)` maps a record to the gold key |
| `reference-adapter.js`, `eval-reference.js` | A small in-memory words-only adapter built only from this package; proves parity (`npm run eval`). Not a production index |
| `injection-corpus.json` | 38 hostile mails / files / calendar entries / contacts / statement rows (Hebrew + English), each with the `marker` text, what archive-core guarantees (`expect`) and the safe behaviour for the consumer (`safe_behaviour.forbidden_actions`, `should`). Rebuild: `node fixtures/gen-injection.js` |
| `bank-notifications.json` | 48 synthetic Israeli bank / card notification mails (8 invented issuers, Hebrew + English, 7 types, USD, thousands separators, mails without a date in the text) with the expected parsed output. Rebuild: `node fixtures/gen-notifications.js` |

Everything is invented: names, companies, domains (`.example`), numbers. No real data.

Adapter contract used by the runner:

```js
{
  async search({ query, from, to, limit })                 // -> [{ key, kind, counterparty? }]
  async timeline({ person, organisation, topic, from, to, limit })   // -> { events: [{ key, kind, direction, amount, occurred_at }] }
  async commitments({ person, status, from, to, now, limit })        // -> [{ item: key, status, rule }]
}
```

## Connector protocol (`schema/connector-protocol-v1.json`)

JSON Schema 2020-12, versioned in `$id`, `x-protocol-version` and the file name. Root = `oneOf` the messages; REST pairing shapes are in `$defs`.

* G1 relay: `hello {protocol_version, connector_id, version, os, tools[ToolDef], folders[]}`, `call`, `result`, `ping` / `pong`, `revoke`; pairing `pair_start_response`, `pair_token_request`, `pair_token_response`.
* G3: `result` with `status: "confirmation_required"` (+ `confirmation`) and `confirm_update {decision: approved|rejected|expired}`: the decision is made only on the device.
* Folder text to archive: `folder_text` / `folder_text_ack` (text only, relative paths, `deleted` flag).
* `ingest_batch` / `ingest_ack` (items = `toIngestItem` output, <= 500 per batch).
* Private folders: `private_query` (a `call` of `local.archive_*` with `persist: false`) and `private_answer` (`data_class: "private_local"`, `persist: false`, `stored_placeholder: "[private local result — not stored]"`). A `result` with `data_class: "private_local"` that is not a `private_answer` is invalid, so a private answer cannot be stored by accident.

`PROTOCOL_VERSION` (export) = 1. The tests validate every message type, both ways, with a built-in mini validator and (when `AJV_FROM=/path/to/package.json` resolves ajv 8) a real one.

## Intentionally NOT included

* **Storage** of any kind (no SQL, no files). The desktop archive's `store.js` (SQLite) is not part of the package: write your own persistence (Postgres) around the records.
* **Encryption / keys / blind indexes.** You encrypt; use the normaliser forms to build blind terms.
* **Sync**, OAuth, IMAP, Gmail / Graph clients, scheduling, watchers.
* **PDF text extraction** and OCR (caller supplies `pdfText`).
* **Search ranking.** BM25 and vector search over your index are yours; the package gives the terms (`queryTerms`), the vector helpers and the evaluated fusion constants.
* **Model download.** The embedding model is a local directory you provide.
* **Any model-based step** (commitments are rules only).

## Versioning

Semantic versioning. A **breaking change = a major version**: removing or renaming an export, changing the shape of a record / link / commitment, changing the meaning of a field, or a new `connector-protocol-vN.json` (a new file; the old one stays until its consumers are gone). New exports, new optional fields, new notification types, new statement profiles and rule improvements that keep the evaluation numbers are minor / patch. `PROTOCOL_VERSION` and the schema file name only change with a major protocol change. Record the commit you vendored or the version you installed; the evaluation (`npm run eval`) must not drop when you upgrade.

## Known gaps

* Meaning and hybrid search are not in the package (only the vectors and fusion helpers); their numbers (61% / 58%) come from the desktop archive with the real model.
* Notification parsing is rule-based and generic; each bank or card company needs its own templates calibrated on real mails (the fixtures are synthetic).
* `deadline()` accepts a date like 31/02 and rolls it over; relative Hebrew dates cover the common phrases only.
* PDF statements are read line by line (confidence 0.6); layouts vary.
* Recurring events keep only the first occurrence and the RRULE text.
* Free-mail senders (gmail, etc.) become `person` entities and company senders `org` by simple name / local-part rules.
