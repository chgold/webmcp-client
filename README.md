# goldnat-client v2.3.0 (branch personal-agent-phase0, not published) (formerly webmcp-client)

Meta MCP Client for WebMCP-compliant servers. Configure **once** in any MCP client, then add/remove any number of WebMCP sites dynamically. No restart required.

**Renamed:** the npm package is now `goldnat-client`. The old package `webmcp-client` is deprecated. The commands `webmcp-client` and `webmcp-bridge` still work as aliases.

## Installation

### Claude Desktop: one-click install (no Node.js, no config file)

Download **[goldnat-client.mcpb](https://github.com/chgold/webmcp-client/releases/latest/download/goldnat-client.mcpb)**
and double-click it (or drag it into Claude Desktop → Settings → Extensions). Claude Desktop shows an
install dialog; click **Install**. It runs with Claude Desktop's built-in Node.js, so nothing else has to
be installed. Then ask Claude: *"add my site https://example.com"*.

The bundle is built from the published npm package by [`mcpb/build.sh`](mcpb/build.sh) and validated
with the official `@anthropic-ai/mcpb` CLI. Each release lists the file's SHA-256.

### npm (Claude Code, Cursor, other MCP clients, or a manual Claude Desktop setup)

```bash
npm install -g goldnat-client
```

This installs the `goldnat-client` command (plus the `webmcp-client` / `webmcp-bridge` aliases) globally.
### Upgrading from webmcp-client

If the old `webmcp-client` package is already installed, `npm install -g goldnat-client` fails with
`EEXIST`, because both packages install the same command names. Remove the old package first:

```bash
npm uninstall -g webmcp-client
npm install -g goldnat-client
```

Your existing sites in `~/.webmcp-client/sites.json` are kept (they live in your home folder, which
`npm uninstall` does not touch), and the old command names keep working as aliases.

## Claude Desktop Configuration (set once, never change)

After installing globally:

```json
{
  "mcpServers": {
    "webmcp": {
      "command": "goldnat-client"
    }
  }
}
```

Or if you cloned the repo manually, point to the `index.js` directly:

```json
{
  "mcpServers": {
    "webmcp": {
      "command": "node",
      "args": ["/path/to/webmcp-client/index.js"]
    }
  }
}
```

### Behind a Corporate SSL Proxy?

If you're behind an SSL proxy, the bridge may fail with `unable to get local issuer certificate`. Fix it by setting `NODE_TLS_REJECT_UNAUTHORIZED`:

```json
{
  "mcpServers": {
    "webmcp": {
      "command": "goldnat-client",
      "env": {
        "NODE_TLS_REJECT_UNAUTHORIZED": "0"
      }
    }
  }
}
```

## How sites are managed

- **Set up once, no site arguments.** The normal MCP config is just `"command": "goldnat-client"` (above). You don't edit it again to add or remove a site.
- **Add a site by asking the AI in chat.** Say *"Connect to example.com"*. The AI calls `webmcp_startAuth`, which returns a sign-in link; open it in your browser, log in to the site and approve, then give the AI the code the site shows, and it calls `webmcp_completeAuth`. If you already have a token, the AI can call `webmcp_addSite` instead.
- **Remove, refresh, list.** *"Remove site example"* → `webmcp_removeSite`. *"Refresh my sites"* → `webmcp_refreshSites` (picks up new tools). *"Which sites are connected?"* → `webmcp_listSites`.
- **Where sites are stored.** In `~/.webmcp-client/sites.json` (older installs: `~/.webmcp-bridge/sites.json`), readable only by you — not in the MCP config. Changes apply without a restart.
- **Tokens renew automatically** when a refresh token is stored (sign-in stores one) — see [Tokens and automatic refresh](#tokens-and-automatic-refresh).
- **Only when you ask.** The AI calls these tools when you ask it to, and your MCP client shows every call.
- **`--site` is optional.** It only preloads sites at start-up (one `--site` per site) and saves them to the same file — see [Pre-loading sites via CLI](#pre-loading-sites-via-cli). The [live demo](https://demo.gold-t.co.il/try/) uses it so visitors can try without signing in, with a public read-only demo token. If you remove a preloaded site in chat, also drop its `--site`, or it is added again on the next start.

## Usage

### Meta Client Mode (default)

Start with no arguments — the client manages sites via `~/.webmcp-client/sites.json`:

```bash
node index.js
```

Six meta-tools are always available in your MCP client:

| Tool | Description |
|------|-------------|
| `webmcp_addSite` | Add **or update** a WebMCP site — fetches manifest, loads tools, notifies the client. Takes `name`, `manifest_url`, `token`, and (strongly recommended) `refresh_token` |
| `webmcp_listSites` | List configured sites with tool counts |
| `webmcp_removeSite` | Remove a site and its tools |
| `webmcp_startAuth` | Begin OAuth (PKCE) authorization — returns a URL to approve in a browser |
| `webmcp_completeAuth` | Exchange the authorization code for tokens and register the site |
| `webmcp_refreshSites` | Re-fetch manifests for one site (`name`) or all sites, picking up newly added tools |

Once a site is added, its tools appear as `{site_name}_{tool_name}`, e.g. `drupal-prod_drupal_searchNodes`.

### Connecting a site with OAuth (no token pasting)

If the site's manifest advertises an `auth` block, you can authorize without handling tokens
manually. The client implements the PKCE authorization-code flow:

```
webmcp_startAuth      name: "gold-t.co.il"
                      manifest_url: "https://gold-t.co.il/api/aiconnect-manifest"
→ returns an authorization URL; open it and approve

webmcp_completeAuth   name: "gold-t.co.il"
                      code: "<the code the site gave you>"
→ exchanges the code, stores access + refresh tokens, registers the site
```

The client generates a fresh `code_verifier` per attempt, sends only the S256 `code_challenge` to the
authorization endpoint, picks `client_id` from `auth.registered_clients`, and requests every scope the
manifest declares. Pending authorizations expire after 15 minutes. A site registered this way behaves
exactly like one added via `webmcp_addSite`, including automatic token refresh.

### Tokens and automatic refresh

Access tokens are typically short-lived (about 1 hour). **Always pass `refresh_token` in addition to
`token`** — otherwise the site stops working once the access token expires:

```
webmcp_addSite
  name:          "gold-t.co.il"
  manifest_url:  "https://gold-t.co.il/api/aiconnect-manifest"
  token:         "Bearer xfa_..."
  refresh_token: "xfr_..."
```

With a refresh token stored, the client:

- refreshes proactively when the access token is within a minute of expiry,
- refreshes reactively on a `401`/`403` and transparently retries the call once,
- reads the token endpoint from the manifest's `auth.token_url` and picks a `client_id` from
  `auth.registered_clients` (preferring `claude-ai`),
- **persists the rotated `refresh_token` immediately** — the server revokes the old pair on each
  refresh, so this is what keeps the connection alive long-term,
- de-duplicates concurrent refreshes, so parallel tool calls trigger exactly one token exchange.

`webmcp_listSites` shows the auth state of every site and warns about any site missing a refresh token.

The manifest itself is also fetched with the `Authorization` header, so sites that protect their
manifest endpoint can be registered too. A token pasted without the `Bearer ` prefix is normalized
automatically.

### Tool naming

Published tool names are constrained to `[A-Za-z0-9_-]` with a 64-character maximum, which is the
strictest limit across MCP clients. The client guarantees:

- **No collisions.** If two sites would produce the same published name (e.g. site `a_b` + tool `c`
  vs. site `a` + tool `b.c`), *both* get a short identity hash appended so neither is lost.
- **Length safety.** Names longer than 64 characters are truncated and hash-suffixed.
- **Stability.** The hash is derived from the `(site, tool)` pair only — never from load order — so a
  tool keeps the same published name across restarts and regardless of the order sites were added.

The original, unmodified tool name is always what gets sent to the site's `tools_endpoint`.

### Pre-loading sites via CLI

```bash
node index.js --site name=drupal-prod,manifest=https://site.com/api/ai-connect/v1/manifest,token=Bearer_dpc_xxx
```

`--site` may be repeated to register several sites at once:

```bash
node index.js \
  --site name=site-a,manifest=https://a.com/manifest,token=Bearer_aaa \
  --site name=site-b,manifest=https://b.com/manifest,token=Bearer_bbb
```

Sites are saved to `~/.webmcp-client/sites.json` and loaded immediately.

### Config file

Config is stored in `~/.webmcp-client/sites.json` (new installs) or `~/.webmcp-bridge/sites.json` (existing installs — automatically detected). The file is created automatically on first run:

```json
{
  "sites": {
    "drupal-prod": {
      "manifest": "https://your-site.com/api/ai-connect/v1/manifest",
      "token": "Bearer dpc_your_token_here",
      "refresh_token": "dpr_your_refresh_token_here",
      "token_url": "https://your-site.com/api/aiconnect-oauth",
      "client_id": "claude-ai",
      "expires_at": 1785000000000
    }
  }
}
```

**Permissions (since 2.2.2):** `sites.json` holds access and refresh tokens, so the client creates the
directory with mode `0700` and the file with mode `0600` (owner only). Files created by older versions are
tightened automatically on the next start. On Windows POSIX modes do not apply — the file is protected by
your user-profile permissions.

`token_url`, `client_id` and `expires_at` are filled in automatically from the manifest and the token
responses — you only need to supply `manifest`, `token` and `refresh_token`.

## Legacy Single-Site Mode

For backward compatibility, the original `--manifest` flag still works:

```bash
node index.js \
  --manifest https://your-site.com/api/ai-connect/v1/manifest \
  --token "Bearer dpc_your_token_here" \
  [--name "My Server"]
```

In this mode, tools are exposed without a site prefix (as in v1.0).

> **Changed in v2.1:** single-site mode now posts `{"name": "...", "arguments": {...}}` to the bare
> `tools_endpoint`, matching meta-client mode and the WebMCP convention. Previously it posted the raw
> arguments to `{tools_endpoint}/{tool_name}`. Tool names are also sanitized and length-capped here,
> so tools containing `.` are no longer rejected by strict clients.

## WebMCP Compatibility

Works with any WebMCP-compliant server:
- Drupal AI Connect module
- WordPress (WebMCP plugin)
- XenForo
- Any custom WebMCP implementation

## How It Works

1. On startup, reads all sites from `~/.webmcp-client/sites.json`
2. Fetches every manifest **in parallel**. The MCP handshake is never delayed more than ~2.5s, so
   slow or unreachable sites can't stall client startup — they finish loading in the background and
   announce themselves when ready.
3. Declares `capabilities.tools.listChanged = true` and exposes 4 meta-tools + all site tools via MCP stdio
4. When sites change (`webmcp_addSite`, `webmcp_removeSite`, `webmcp_refreshSites`, or an external
   edit to `sites.json`):
   - Updates the config file atomically (temp file + rename)
   - Rebuilds the whole tool registry from scratch
   - Sends `notifications/tools/list_changed` so the client refreshes immediately

### Multi-site guarantees

- **Unlimited sites.** Any number of sites can be registered; each tool routes to its own site with
  that site's own token.
- **Failure isolation.** An unreachable site, a malformed manifest, or an invalid tool schema affects
  only that site — every other site keeps working.
- **Non-destructive updates.** If re-adding an existing site fails (typo'd URL, expired token), the
  previously working configuration and its tools are preserved rather than wiped.
- **Cross-process sync.** `sites.json` is watched, so a site added from one MCP client appears in
  other running clients without a restart.

## Getting a Token (Drupal)

```bash
drush --uri=http://your-site.com php:eval "
\$t = \Drupal::service('ai_connect.oauth_service')->createAccessToken('ai-agent-default', 1, ['read','write']);
echo \$t['access_token'];
"
```

## MCP Client Compatibility

webmcp-client implements the MCP stdio transport and works with **any MCP-compatible client**:

| Client | Platform | Notes |
|--------|----------|-------|
| **Claude Desktop** | Desktop app | Full support, recommended |
| **Cursor** | IDE | Add to MCP settings |
| **Continue.dev** | VS Code / JetBrains | Add to `~/.continue/config.json` |
| **Windsurf** | IDE | Add to MCP settings |
| **Cline** | VS Code extension | Add to MCP settings |
| **Zed** | Editor | Add to settings.json |
| **Any MCP stdio client** | Various | Works with any client supporting stdio transport |

### Configuring in Other Clients

The configuration is always the same pattern. Point to the `webmcp-client` command:

```json
{
  "command": "goldnat-client"
}
```

Refer to your client's MCP documentation for the exact config file location.

### Continue.dev (`~/.continue/config.json`)

```json
{
  "mcpServers": [
    {
      "name": "webmcp",
      "command": "goldnat-client",
      "env": { "NODE_TLS_REJECT_UNAUTHORIZED": "0" }
    }
  ]
}
```

> **Note:** Continue.dev uses an array for `mcpServers` instead of an object (unlike Cline, Cursor, and other clients).

## Tests

```bash
npm install
npm test
```

The suite spins up mock WebMCP servers and a real MCP stdio client, then exercises multi-site
registration, name collisions, name-length truncation, malformed manifests, failed re-adds, startup
with unreachable sites, external config edits, persistence across restarts, authenticated manifest
fetches, and the full token-refresh lifecycle (proactive, reactive, rotation persistence and
concurrent de-duplication).

Two optional checks:

```bash
# replay a captured real-world manifest through two simultaneous sites
npm run test:replay

# end-to-end against a real WebMCP site (credentials via env, never committed)
WEBMCP_LIVE_MANIFEST="https://your-site/api/aiconnect-manifest" \
WEBMCP_LIVE_TOKEN="Bearer xfa_..." \
WEBMCP_LIVE_REFRESH="xfr_..." \
WEBMCP_LIVE_SITE="your-site" \
npm run test:live
```

## Requirements

- Node.js 18 or higher
- `@modelcontextprotocol/sdk` (included in `node_modules`)

## License

[MIT](LICENSE)

## Personal module (preview, phase 0 — branch `personal-agent-phase0`)

Opt-in local tools for your own computer, started separately so the regular
client never gets file or mail access:

```bash
goldnat-client --personal                      # MCP server (stdio) with local_* tools
goldnat-client --personal add-folder ~/Documents/Invoices [--private]
goldnat-client --personal add-folder ~/Documents/Goldnat-out --output
GOLDNAT_MAIL_PASSWORD=... goldnat-client --personal add-mail --user me@gmail.com   # Gmail: app password; --starttls for port 143
goldnat-client --personal verify               # check the action log
```

**Claude Desktop:** a separate extension, `goldnat-personal-<version>-<os>-<arch>.mcpb`
(`node mcpb/personal/build.mjs`; CI builds one per OS). Folders, the output folder and the
mailbox are chosen in the extension's settings screen; the mail password is kept by Claude
Desktop in the OS keychain. The regular `goldnat-client.mcpb` is unchanged.
Live test steps: [docs/personal/live-test-checklist.md](docs/personal/live-test-checklist.md).

- Reads: approved folders only (text, PDF, DOCX, XLSX), mail (IMAP), `.ics` calendars, local memory and tasks.
- Every write (output file, mail draft, `.ics` event, memory, tasks, rules, consents, delete-all) waits for **your** approval on a page this program opens in your browser; the page address never goes to the AI, and without a browser nothing can be approved. Nothing is sent, deleted or paid in phase 0.
- Content from mail/files is marked untrusted; "private" folders and mailboxes never send content, names, sizes, dates or per-search counts to the AI.
- Memory lives on this computer in an encrypted SQLite file; the key is in the OS keychain. Site tokens also move from `sites.json` to the keychain.
- **Personal archive (preview, branch `feature/personal-archive`):** imports offline exports into one
  encrypted local database and indexes them by time, words (Hebrew-aware) and meaning, with people,
  organisations, amounts, invoice-to-payment links and commitments (promised / to whom / by when / done or not).
  ```bash
  goldnat-client --personal archive import "All mail.mbox" calendar.ics contacts.vcf card-2026.csv bank.xlsx ~/Documents --me me@gmail.com
  npm install --no-save @huggingface/transformers@3.8.1   # optional: meaning index, local model (~120 MB, downloaded once)
  goldnat-client --personal archive index-meaning
  goldnat-client --personal archive search "החוזה של הליסינג"
  ```
  Read-only MCP tools `local_archive_search | timeline | commitments | item | stats` appear once an archive
  exists. Bank / card columns are mapped by profile files in `personal/archive/profiles/` (generic Israeli
  layouts; check them against your own export). Evaluation on synthetic data: `npm run eval:archive -- <dir> --embedder e5`.
- Threat model: [docs/personal/threat-model.md](docs/personal/threat-model.md). Tests: `npm run test:personal` (includes a 40-case prompt-injection corpus); live IMAP: `GOLDNAT_LIVE_IMAP=creds.json npm run test:live-imap`.
