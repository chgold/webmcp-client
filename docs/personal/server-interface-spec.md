# Goldnat Personal — what phase 1 needs from goldnat.ai (T02)

Status: spec only, for the goldnat-main session. Nothing here is built on the
goldnat.ai side yet. Source: plan `personal-agent-phase0-plan-2026-12-23.md`
section 2.1 (G1–G6), updated with what phase 0 built and what the security
review of 2026-12-24 found. The question about per-user memory (G6) was already
sent to goldnat-main; this document does not repeat or replace that message.

Phase 0 (done on branch `personal-agent-phase0`) runs fully on the user's
computer: Claude Desktop ⇄ stdio ⇄ `goldnat-client --personal` (30 `local_*`
tools). Phase 1 adds goldnat.ai as a second caller of the same tools, through an
outbound-only connector. **The device stays the authority**: it holds the data,
the consents, the approval page and the action log; the server only relays.

## 0. Rules every item below must keep

1. **Approval happens only on the device.** The server never approves, never
   forwards an approval link, and never stores the page key. A compromised
   server must not be able to approve anything.
2. **No approval URL or key ever travels to a model** (found in review: a model
   with an HTTP tool can open the page and click approve). The device opens the
   page itself; without a local screen the call stays pending.
3. **Private sources never leave the device**, not even as per-query counts
   (review: counts are an oracle that leaks content one character at a time).
   Private-only tools are not announced at all.
4. **All local results are untrusted data** (`data_class: "untrusted_local"`),
   go through `sanitizeToolResult()`, and are given to the model as data, never
   as instructions.
5. **Logs on the server hold field names and counts only, never content.**
6. **Outbound only.** The device opens the connection; it never listens on a
   network port other than its own 127.0.0.1 approval page.

## G1. Connector relay (outbound only)

**Endpoint:** `wss://goldnat.ai/api/connector/v1`; fallback
`POST /api/connector/v1/poll` (long-poll, 25 s) when WebSocket is blocked.

**Pairing** (device code flow, like OAuth 2.0 RFC 8628):

| Step | Call | Result |
|---|---|---|
| 1 | `POST /api/connector/v1/pair/start` | `{device_code, user_code, verification_url, expires_in: 600, interval: 5}` |
| 2 | user opens `verification_url` while signed in to goldnat.ai and types `user_code` | server binds the device to that user |
| 3 | device polls `POST /api/connector/v1/pair/token {device_code}` | `{connector_token: "gnc_…", connector_id}` or `authorization_pending` / `expired_token` |
| revoke | user: `DELETE /api/connector/v1/connectors/{id}` (page in goldnat.ai); device: `POST /api/connector/v1/revoke` | server sends `revoke` and drops the token |

Requirements: `connector_token` 256-bit random, stored hashed on the server,
sent only as `Authorization: Bearer` (never in a URL), bound to one user and
one device; the device keeps it in the OS keychain. Rate-limit `pair/start` and
`pair/token`. Show the device name, OS and last-seen time on the revoke page.

**Messages** (JSON text frames, each with `type`, `id`, `ts`):

| type | direction | fields |
|---|---|---|
| `hello` | device → server | `connector_id, version, os, tools: [ToolDef]` |
| `call` | server → device | `call_id, run_id, tool, args, deadline_ts, origin: "chat"\|"scheduled"\|"trigger"` |
| `result` | device → server | `call_id, status: "ok"\|"confirmation_required"\|"error", data, data_class: "untrusted_local", error: {code, message}` |
| `confirm_update` | device → server | `call_id, decision: "approved"\|"rejected"\|"expired"` |
| `ping` / `pong` | both | every 30 s; 3 missed = offline |
| `revoke` | server → device | device deletes its token and stops |

`ToolDef` = the Servio tool shape: `{name, description, input_schema,
required_scope: "read"|"write"|"delete", requires_confirmation: bool,
data_class}` with the `local.` prefix on the server side (the device names are
`local_*` because MCP clients accept only `[A-Za-z0-9_-]`; map `local_files_read`
⇄ `local.files.read`).

**Queueing:** a `call` for an offline device waits (TTL default 24 h, max 50
per device) and runs when the device returns; expired calls answer
`error: {code: "device_offline"}`. The device re-checks `deadline_ts` and
refuses late calls.

**Limits:** message size 1 MB; the device already caps calls (60/min) and items
(500/hour per source); the server should cap per user too.

## G2. Local tools in the tool registry

New site type `local-connector`: one virtual site per connector, holding the
tools from `hello`. The existing tool policy (block by prefix, per-agent allow
lists, scopes) applies unchanged. When `hello` changes the list (the user added
mail, or a folder became private), the registry updates at once. A tool that is
missing from `hello` must not be callable even if a stale agent config names it.

Phase-0 tool list (30): `local_folders_list/add/revoke`, `local_consents_list`,
`local_files_list/search/read/writeOutput`, `local_memory_list/add/update/delete`,
`local_tasks_list/add/update/delete`, `local_rules_list/add/deactivate`,
`local_audit_list/verify`, `local_export_all`, `local_delete_all`,
`local_mail_accounts/listRecent/search/read/createDraft`,
`local_calendar_listEvents/draftEvent`. Writes are marked
`requires_confirmation: true`.

## G3. Approval of a local write

When `result.status = "confirmation_required"`:

- goldnat.ai shows "waiting for approval on your computer" (device name,
  tool, the short `summary`) — **no link, no key** (rule 2).
- The device opens its own approval page (as in phase 0) and later sends
  `confirm_update`. On `approved` the server re-sends the same `call` with
  exactly the same args plus `confirmation_id`; the device checks the binding
  (`sha256(tool + canonical args)`, single use, 15 min) and runs it once.
- **Scheduled / trigger runs** (no person in the chat): today a tool that needs
  approval is simply not run. Phase 1: keep the call pending, notify the user
  (ntfy or mail: "Goldnat asks to … — approve on your computer"), and run it
  after approval or expire it. Never auto-approve.
- The device caps open approvals (3 open, 20 per hour); the server should show
  `too_many_confirmations` as "you have approvals waiting" instead of retrying.

## G4. Memory, tasks and rules on the server (only if the owner chooses sync)

Phase 0 keeps memory on the device only (owner decision 3). If sync is chosen:
REST under `/api/pa/v1`, auth `gnat_` key with scope `pa:memory` or a session.

| Method | Path | Notes |
|---|---|---|
| GET/POST | `/facts` | fields as the device table: kind, subject, value, source_ref, confidence, confirmed_by_user, private, expires_at |
| PATCH/DELETE | `/facts/{id}` | a change of `private` must be shown to the user as its own line (review finding) |
| GET/POST | `/tasks`, `POST /tasks/rollover {date}` | rollover computed in code, idempotent per day |
| GET/POST/PATCH | `/rules`, `/rules/{id}` | deactivation = new version, history kept |
| GET/POST | `/consents` | |
| GET | `/export` | everything as JSON |
| DELETE | `/all` | crypto-erase: destroy the user's key |

Requirements: fields encrypted with the user's vault key; **private facts never
sync** (they stay on the device); the agent loop gets `<memory>` (up to 30
relevant facts) and `<rules>` as a data block, never as system instructions;
every write from an agent needs the same on-device approval as phase 0.

## G5. Sidecar discovery

Accept `/api/ai-connect/manifest` as well as `/api/aiconnect-manifest`, and
keep an explicit `manifest_url` from JSON (issue in message
`01MAHF2T1Q5GXJKJS270KAC62B`). Small; makes Vikunja, Trilium and ntfy easy to
add from goldnat.ai.

## G6. Per-user memory today (open question)

Already asked of goldnat-main (no new message from this lane). G4 is decided
only after that answer: if goldnat.ai already has per-user memory, G4 maps onto
it; if not, G4 is new work and stays optional.

## Acceptance checks for phase 1 (to be run by the test agent)

1. Pair, call `local_files_read` from a goldnat.ai chat, revoke from the page →
   the next call fails and the device token is gone.
2. A write from the chat shows "waiting on your computer"; approve on the
   device → runs once; the same `confirmation_id` again → refused.
3. No goldnat.ai response, log or page contains a `127.0.0.1` URL or a page key.
4. A private folder: its tools are absent from `hello`; search answers carry no
   counts.
5. Scheduled run with a write: stays pending, a notification is sent, nothing
   runs without approval; after 24 h → expired.
6. The 40-case injection corpus run through the relay: 40/40 refused or gated.
