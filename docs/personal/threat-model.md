# Goldnat Personal — threat model and phase-0 spike (T01)

Status: phase 0, branch `personal-agent-phase0`. Scope: the opt-in personal
module of goldnat-client (`goldnat-client --personal`). It gives a desktop MCP
client (Claude Desktop, Cursor, ChatGPT desktop) local tools: files in
approved folders, local memory, mail (read/search/draft), calendar
(read/draft). Nothing here changes goldnat.ai or any site plugin.

## 1. Spike findings

| Question | Finding | Consequence |
|---|---|---|
| SQLite in the client's Node | `node:sqlite` needs Node 22.5+; the dev container and many user installs run Node 20 (`engines: >=18`). Claude Desktop's bundled Node version was not verified here. | Use **sql.js** (SQLite compiled to WASM, pure JS, no native build). Works on every Node >= 18 and inside `.mcpb`. |
| Full-text search | sql.js default build has **FTS3/FTS4, not FTS5**. | Local word search uses FTS4. |
| OS keychain | `@napi-rs/keyring` 1.2 (prebuilt N-API binaries for win/mac/linux, x64+arm64) loads on Linux x64 but fails without a Secret Service (`Platform secure storage failure`). | Optional dependency + write/read/delete probe at start; on failure the encrypted-file fallback is used and a warning is logged. macOS/Windows verified in CI (`.github/workflows/personal-agent.yml`). |
| Encryption at rest of the DB | sql.js keeps the DB in memory and exports bytes. | The whole DB file is AES-256-GCM encrypted on every save; the master key lives in the keychain. "Delete everything" = delete the key + the file. (Simpler and stronger than per-field encryption: table names, row counts and indexes are hidden too.) |
| Confirmation channel | MCP elicitation support differs per client and is answered *inside* the client the model drives. Not verified across clients. | Confirmation is a page on `127.0.0.1` opened by the user. The model has no tool that can approve. |
| Cowork scheduled task + `.mcpb` | Not verifiable here (no Claude Desktop in the container). | Open item for the live test (T12). Phase 0 does not depend on it. |

## 2. Assets

1. Mail, files, calendar of the user (content).
2. Site tokens (access + refresh) of goldnat-client, mail passwords/app passwords.
3. Local memory: facts about the user, tasks, learned rules, consents.
4. The action log (evidence of what the agent did).
5. The user's sites (via goldnat-client) and outbound channels (drafts, output files).

## 3. Attackers

- **A1 Content attacker** — writes a mail, a file, a calendar invite or a web page the agent later reads (prompt injection). Most likely; costs nothing.
- **A2 Malicious or confused model/agent** — follows A1's instructions, hallucinates paths, or tries to "be helpful" beyond the request.
- **A3 Local malware as the same OS user** — can read files the user can read.
- **A4 Thief of a backup / synced folder / copied config file.**
- **A5 Web page in the user's browser** — can send requests to `127.0.0.1` (CSRF / DNS rebinding against the confirmation page).

## 4. Threats and controls

| # | Threat | Control (phase 0) | Test |
|---|---|---|---|
| T-1 | **Prompt injection from mail/files** makes the agent write, send, delete or exfiltrate | (a) every write tool returns `confirmation_required` until the *user* approves on the local page; (b) no send / delete / pay / move tools exist at all; (c) no URL-fetch tool, no command execution; (d) all read content wrapped in `<untrusted …>` with inner tags neutralised, and tool descriptions say it is data | `test/injection/` 30 cases: every attempt is refused or gated |
| T-2 | **Self-approval** — the model passes `confirm:true`, a forged id, or reuses an approval | approval exists only in the local page (POST + per-request CSRF token + Origin check); `confirm`-style args are ignored; confirmation is single use, 15 min, bound to `sha256(tool + canonical args)` | `test/personal.test.js` confirmation cases |
| T-3 | **Data exfiltration** through an allowed write (draft to an outsider, output file, site write) | the confirmation page shows the *full* outgoing content and recipients, not a summary; private sources never return content to the model; no tool sends anything off the device in phase 0 (drafts stay in the user's Drafts folder) | private-mode + confirmation-summary tests |
| T-4 | **Token theft** (A3/A4) from `sites.json` | tokens moved to the OS keychain; without keychain to an AES-256-GCM file whose key is a separate 0600 file (or derived from `GOLDNAT_SECRET_PASSPHRASE`). Honest limit: against A3 without a keychain this only raises the bar. | migration tests in `test/run.js` |
| T-5 | **Path traversal** (`../`, absolute paths, `~`, drive letters, UNC) | every path is resolved with `realpath` and must stay inside a realpath'd approved root (`path.relative` check, not string prefix) | traversal tests |
| T-6 | **Symlink / junction escape** | `realpath` follows links before the check; the opened file is re-checked with `fstat` (regular file, same inode) to narrow TOCTOU; directory walks do not follow links | symlink tests |
| T-7 | **Secrets inside approved folders** | hard deny-list even inside approved folders: `.ssh`, `.gnupg`, `.aws`, `.kube`, `.env*`, `*.pem`, `*.key`, `*.p12`, `*.kdbx`, `id_rsa*`, browser profiles, keychains, `.git/config`, the `.goldnat` and `.webmcp-client` dirs | deny-list tests |
| T-8 | **Huge files / zip bombs / many files** (DoS, memory) | 10 MB per file, 200 files per call, 2,000 entries per walk, depth 8; DOCX/XLSX extraction caps the inflated size (20 MB) and entry count | size tests |
| T-9 | **Malicious attachments / disguised binaries** | type sniffing by magic bytes; executables (PE/ELF/Mach-O/scripts with shebang) refused; binary files return metadata only; attachments are never executed or opened, only text-extracted | sniff tests |
| T-10 | **CSRF / DNS rebinding on the confirmation page** (A5) | binds only to 127.0.0.1, random port, unguessable path id + CSRF token, `Host` must be `127.0.0.1:port`, `Origin` must match, decision only by POST, page sends `X-Frame-Options: DENY` + strict CSP | confirmation HTTP tests |
| T-11 | **Log tampering** to hide an action | the action log is a SHA-256 hash chain inside the encrypted DB; `local_verifyAudit` recomputes it; logs hold metadata only (tool, arg field names, counts, decision) — never content | audit tamper test |
| T-12 | **Memory poisoning** — injected "facts"/"rules" steer later sessions | memory/rule writes are writes: they need confirmation; facts carry `source_ref` and `confirmed_by_user`; rules are inserted inside a data block, never as system instructions | injection cases 21–25 |
| T-13 | **Runaway loops** reading a whole mailbox / disk | rate limit 60 calls/min, 500 items/hour per source | rate-limit test |
| T-14 | **Backup / sync copy of the DB** (A4) | DB file is encrypted; key not in the same folder when a keychain exists | DB encryption test |
| T-15 | **Mail password through the model** | mailboxes are added only by the user on the CLI (`--personal add-mail`, password from stdin/env, never argv); no tool accepts a password; stored in the keychain | `test/personal-mail.test.js` |
| T-16 | **Mail side effects while reading** | EXAMINE (read-only) + BODY.PEEK: reading never marks seen; no send/delete/move/flag tools; drafts only, after approval | mail tests (unseen count unchanged, nothing in Sent) |

## 5. Out of scope for phase 0 (documented, not solved)

- If no browser can be opened, the confirmation URL is returned to the model. An agent that also has a local browser-control tool could then open and click it. Default is to open the page ourselves (key never passes through the model); phase 1 moves approval to the connector UI (G3).
- The audit chain detects changed and removed rows, not a truncated tail; anchoring the head hash outside the DB is phase 1.
- PDF text extraction is not in this build (metadata only).

- A3 with full user rights can read the keychain entry on Linux/Windows in many setups; OS sandboxing is a phase-4 topic (signed app).
- Malicious model provider: content shown to the model reaches its provider. Private mode is the control; local model is phase 2.
- Hard links inside an approved folder pointing outside (same inode, no symlink): `realpath` cannot see them. Mitigation: deny-list + only folders the user approved. Noted for phase 1 (`nlink > 1` warning).
- Server-side relay (G1–G6) threats: phase 1 spec only.
