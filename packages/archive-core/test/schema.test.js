import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { validate } from './helpers/validate.js';
import { PROTOCOL_VERSION, parseMail, toIngestItem, fileTextRecord } from '../src/index.js';

const schema = JSON.parse(readFileSync(new URL('../schema/connector-protocol-v1.json', import.meta.url), 'utf8'));
// Optional cross-check with a real validator: AJV_FROM=/path/to/package.json that can resolve ajv (8.x)
let ajvValidate = null;
if (process.env.AJV_FROM) {
  const require = createRequire(process.env.AJV_FROM);
  const Ajv = require('ajv/dist/2020.js').default;
  ajvValidate = new Ajv({ strict: false }).compile(schema);
}
const ok = (m, label) => {
  assert.deepEqual(validate(schema, m), [], label);
  if (ajvValidate) assert.equal(ajvValidate(m), true, `ajv: ${label} ${JSON.stringify(ajvValidate.errors)}`);
};
const bad = (m, label) => {
  assert.notDeepEqual(validate(schema, m), [], label);
  if (ajvValidate) assert.equal(ajvValidate(m), false, `ajv should reject: ${label}`);
};
const T = '2026-12-31T10:00:00Z';

const tool = { name: 'local.archive_search', description: 'Search', input_schema: { type: 'object' }, required_scope: 'read', requires_confirmation: false, data_class: 'private_local' };

test('schema: versioned, draft 2020-12, version matches the package', () => {
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.match(schema.$id, /connector-protocol-v1\.json$/);
  assert.equal(schema['x-protocol-version'], 1);
  assert.equal(PROTOCOL_VERSION, 1);
});

test('G1: hello, call, result, ping/pong, revoke', () => {
  ok({ type: 'hello', protocol_version: 1, connector_id: 'c1', version: '2.4.0', os: 'linux', tools: [tool], folders: [{ folder_id: 'f1', mode: 'archive', label: 'Docs' }, { folder_id: 'f2', mode: 'private' }] }, 'hello');
  ok({ type: 'call', call_id: 'k1', run_id: 'r1', tool: 'local.files_list', args: { path: 'a' }, deadline_ts: T }, 'call');
  ok({ type: 'result', call_id: 'k1', status: 'ok', data: { files: [] }, data_class: 'untrusted_local' }, 'result ok');
  ok({ type: 'result', call_id: 'k1', status: 'error', data_class: 'untrusted_local', error: { code: 'not_found', message: 'x' } }, 'result error');
  ok({ type: 'ping' }, 'ping');
  ok({ type: 'pong', ts: T }, 'pong');
  ok({ type: 'revoke', reason: 'user revoked the device' }, 'revoke');
});

test('G1: malformed messages are rejected', () => {
  bad({ type: 'hello', protocol_version: 2, connector_id: 'c1', version: '1', os: 'linux', tools: [] }, 'wrong version');
  bad({ type: 'hello', protocol_version: 1, connector_id: 'c1', version: '1', os: 'beos', tools: [] }, 'unknown os');
  bad({ type: 'hello', protocol_version: 1, connector_id: 'c1', version: '1', os: 'linux', tools: [{ ...tool, name: 'files_list' }] }, 'tool without local. prefix');
  bad({ type: 'call', call_id: 'k1', run_id: 'r1', tool: 'files_list', args: {}, deadline_ts: T }, 'call tool without prefix');
  bad({ type: 'call', call_id: 'k1', run_id: 'r1', tool: 'local.x', args: {}, deadline_ts: 'tomorrow' }, 'bad deadline');
  bad({ type: 'result', call_id: 'k1', status: 'error', data_class: 'untrusted_local' }, 'error without error object');
  bad({ type: 'result', call_id: 'k1', status: 'maybe', data_class: 'untrusted_local' }, 'unknown status');
  bad({ type: 'result', call_id: 'k1', status: 'ok', data_class: 'trusted' }, 'unknown data class');
  bad({ type: 'result', call_id: 'k1', status: 'ok', data_class: 'untrusted_local', extra: 1 }, 'unknown field');
  bad({ type: 'nope' }, 'unknown type');
  bad({}, 'no type');
});

test('G3: confirmation_required carries a summary; the decision comes from the device', () => {
  ok({ type: 'result', call_id: 'k2', status: 'confirmation_required', data_class: 'untrusted_local', confirmation: { confirm_id: 'cf1', summary: 'Write report.txt', expires_ts: T } }, 'confirmation_required');
  bad({ type: 'result', call_id: 'k2', status: 'confirmation_required', data_class: 'untrusted_local' }, 'confirmation_required without confirmation');
  for (const decision of ['approved', 'rejected', 'expired']) ok({ type: 'confirm_update', call_id: 'k2', decision }, decision);
  bad({ type: 'confirm_update', call_id: 'k2', decision: 'auto' }, 'unknown decision');
});

test('folder text to archive: relative paths, text, modified; ack with rejects', () => {
  ok({ type: 'folder_text', folder_id: 'f1', cursor: 'c-1', files: [{ path: 'לקוחות/הצעה.txt', modified: T, bytes: 120, text: 'שלום', confidence: 1 }, { path: 'old.md', modified: T, text: '', deleted: true }] }, 'folder_text');
  bad({ type: 'folder_text', folder_id: 'f1', files: [] }, 'no files');
  bad({ type: 'folder_text', folder_id: 'f1', files: [{ path: 'a.txt', text: 'x' }] }, 'no modified');
  bad({ type: 'folder_text', folder_id: 'f1', files: [{ path: 'a.txt', modified: T, text: 'x', content_base64: 'AAAA' }] }, 'binaries are not part of the message');
  ok({ type: 'folder_text_ack', folder_id: 'f1', cursor: 'c-1', accepted: 1, rejected: [{ index: 1, reason: 'too large' }] }, 'ack');
});

test('ingest_batch / ingest_ack: items built by archive-core validate', () => {
  const rec = parseMail('From: "אור" <billing@or-dror.example>\nTo: noa@example.net\nSubject: חשבונית 1\nDate: Mon, 06 Jan 2025 09:00:00 +0000\nMessage-ID: <a@x>\n\nסה"כ לתשלום: 90.00 ₪', { me: ['noa@example.net'] });
  const file = fileTextRecord({ path: 'a/b.txt', text: 'hi', modified: T });
  ok({ type: 'ingest_batch', source_id: 's1', cursor: 'x', items: [toIngestItem(rec), toIngestItem(file)] }, 'batch');
  ok({ type: 'ingest_ack', source_id: 's1', cursor: 'x', accepted: 2, duplicates: 0, rejected: [] }, 'ack');
  bad({ type: 'ingest_batch', source_id: 's1', items: [] }, 'empty batch');
  bad({ type: 'ingest_batch', source_id: 's1', items: [{ source_ref: 'a', kind: 'spam', occurred_at: T }] }, 'unknown kind');
  bad({ type: 'ingest_batch', source_id: 's1', items: Array.from({ length: 501 }, (_, i) => ({ source_ref: String(i), kind: 'note', occurred_at: T })) }, 'more than 500 items');
});

test('private folder query / answer: the answer is never stored', () => {
  ok({ type: 'call', call_id: 'k3', run_id: 'r1', tool: 'local.archive_search', args: { query: 'חשבונית', from: '2026-01-01', to: '2026-12-31', limit: 10 }, deadline_ts: T, persist: false }, 'private query');
  bad({ type: 'call', call_id: 'k3', run_id: 'r1', tool: 'local.archive_search', args: { query: 'x' }, deadline_ts: T, persist: true }, 'persist true');
  bad({ type: 'call', call_id: 'k3', run_id: 'r1', tool: 'local.archive_export', args: {}, deadline_ts: T, persist: false }, 'not a query tool');
  ok({ type: 'result', call_id: 'k3', status: 'ok', data: { hits: [] }, data_class: 'private_local', persist: false, stored_placeholder: '[private local result — not stored]' }, 'private answer');
  bad({ type: 'result', call_id: 'k3', status: 'ok', data: { hits: [] }, data_class: 'private_local' }, 'private answer without persist=false');
  bad({ type: 'result', call_id: 'k3', status: 'ok', data: {}, data_class: 'private_local', persist: true, stored_placeholder: '[private local result — not stored]' }, 'persist true');
  bad({ type: 'result', call_id: 'k3', status: 'ok', data: {}, data_class: 'private_local', persist: false, stored_placeholder: 'the hits were: ...' }, 'stored text must be the placeholder');
});

test('pairing messages (REST)', () => {
  const def = (n) => ({ $ref: `#/$defs/${n}`, $defs: schema.$defs });
  const v = (n, m) => validate({ ...schema, oneOf: undefined, $ref: `#/$defs/${n}` }, m, schema);
  assert.deepEqual(v('pair_start_response', { device_code: 'a'.repeat(32), user_code: 'ABCD-1234', verification_url: 'https://goldnat.ai/connect', expires_in: 600 }), []);
  assert.notDeepEqual(v('pair_start_response', { device_code: 'short', user_code: 'ABCD-1234', verification_url: 'https://goldnat.ai/connect', expires_in: 600 }), []);
  assert.deepEqual(v('pair_token_request', { device_code: 'a'.repeat(32) }), []);
  assert.deepEqual(v('pair_token_response', { connector_token: 'gnc_abc123', connector_id: 'c1' }), []);
  assert.notDeepEqual(v('pair_token_response', { connector_token: 'abc123', connector_id: 'c1' }), []);
  assert.ok(def);
});
