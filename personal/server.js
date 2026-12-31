// `goldnat-client --personal`: the opt-in personal MCP server (stdio).
// Separate from the sites client, so existing users get no file or mail
// access unless they install / start this mode.
//
// CLI for the user (no AI involved, so no confirmation page):
//   goldnat-client --personal add-folder <path> [--output] [--private]
//   goldnat-client --personal add-mail --user me@gmail.com [--host H] [--port 993] [--starttls] [--private]
//       (--starttls: port 143 with STARTTLS required; plain IMAP is allowed only to 127.0.0.1)
//       (password: GOLDNAT_MAIL_PASSWORD or one line on stdin; never argv)
//   goldnat-client --personal archive import <files or folders...> --me me@example.com
//   goldnat-client --personal archive index-meaning | stats | search <words>
//   goldnat-client --personal folders | export | verify | audit-ack
//       (audit-ack: after verify reported that the action log no longer matches
//        the head kept in the keychain, the user acknowledges it; until then
//        every tool call is refused)
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { homedir } from 'os';
import { join } from 'path';
import { openSecretStore } from '../lib/secret-store.js';
import { PersonalContext, toMcpResult } from './tools.js';
import { checkApprovableFolder } from './files.js';
import { mailTools, mailboxTarget, passwordAccount, KNOWN_HOSTS, MailAccess } from './mail.js';
import { calendarTools } from './calendar.js';
import { archiveTools, archiveExists } from './archive/index.js';
import { runArchiveCli } from './archive/cli.js';

export const VERSION = '0.1.0-phase0';

function log(m) {
  console.error(`[goldnat-personal] ${m}`);
}

export function personalDir() {
  return process.env.GOLDNAT_PERSONAL_DIR || join(homedir(), '.goldnat');
}

export async function openContext(options = {}) {
  const dir = options.dir || personalDir();
  const secrets = options.secrets || openSecretStore({ dir, log });
  if (!secrets) throw new Error('the personal module needs a secret store (GOLDNAT_SECRET_BACKEND=plain is not supported here)');
  // the archive tools appear only after the user built an archive (CLI
  // "archive import"), so nothing changes for anyone who did not
  const archive = archiveExists(dir) ? archiveTools() : [];
  return PersonalContext.open({ dir, secrets, extraTools: [...mailTools(), ...calendarTools(), ...archive], ...options });
}

function flag(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

// The password is taken out of the environment as soon as it is read, so no
// child process (PDF reader, browser launcher) and no later code can see it.
export function takeMailPasswordFromEnv(env = process.env) {
  const v = env.GOLDNAT_MAIL_PASSWORD;
  delete env.GOLDNAT_MAIL_PASSWORD;
  return v;
}

async function readPassword() {
  const fromEnv = takeMailPasswordFromEnv();
  if (fromEnv) return fromEnv;
  if (process.stdin.isTTY) process.stderr.write('Mail password or app password, then Enter (tip: pipe it or set GOLDNAT_MAIL_PASSWORD so it is not shown): ');
  let data = '';
  for await (const chunk of process.stdin) {
    data += chunk;
    if (data.includes('\n')) break;
  }
  return data.split(/\r?\n/)[0];
}

async function addMail(ctx, argv) {
  const user = flag(argv, '--user');
  if (!user || !user.includes('@')) throw new Error('--user must be the full mail address');
  const known = KNOWN_HOSTS[user.split('@')[1].toLowerCase()] || {};
  const host = flag(argv, '--host') || known.host;
  if (!host) throw new Error('--host is required for this mail domain');
  // --no-tls is the old name of --starttls: TLS is never optional off this computer.
  const secure = !argv.includes('--starttls') && !argv.includes('--no-tls');
  const port = Number(flag(argv, '--port') || (secure ? 993 : 143));
  const pass = await readPassword();
  if (!pass) throw new Error('no password given');
  const consent = ctx.db.addConsent({ kind: 'mailbox', target: mailboxTarget({ user, host, port, secure }), mode: argv.includes('--private') ? 'private' : 'cloud', evidence: 'cli' });
  ctx.secrets.set(passwordAccount(consent.id), pass);
  if (!argv.includes('--no-check')) {
    try {
      await new MailAccess(ctx).withClient(new MailAccess(ctx).account(consent.id), async (c) => c.status('INBOX', { messages: true }));
    } catch (e) {
      ctx.db.revokeConsent(consent.id);
      ctx.secrets.delete(passwordAccount(consent.id));
      throw new Error(`could not log in, nothing was saved: ${e.responseText || e.message}`);
    }
  }
  ctx.audit({ name: 'cli_add_mail', source: 'consent' }, { user: 1, host: 1 }, 'approved', 1);
  return { account_id: consent.id, user, host, port, secure, mode: consent.mode };
}

async function runCli(argv) {
  const cmd = argv[0];
  if (cmd === 'archive') {
    const dir = personalDir();
    return runArchiveCli(argv.slice(1), { dir, secrets: openSecretStore({ dir, log }) });
  }
  const ctx = await openContext();
  try {
    if (cmd === 'add-folder') {
      const real = checkApprovableFolder(argv[1]);
      const c = ctx.db.addConsent({ kind: argv.includes('--output') ? 'output_folder' : 'folder', target: real, mode: argv.includes('--private') ? 'private' : 'cloud', evidence: 'cli' });
      ctx.audit({ name: 'cli_add_folder', source: 'consent' }, { path: 1 }, 'approved', 1);
      console.log(JSON.stringify(c, null, 2));
    } else if (cmd === 'add-mail') {
      console.log(JSON.stringify(await addMail(ctx, argv), null, 2));
    } else if (cmd === 'folders') console.log(JSON.stringify(ctx.files.listFolders(), null, 2));
    else if (cmd === 'export') console.log(JSON.stringify(ctx.db.exportAll(), null, 2));
    else if (cmd === 'verify') {
      const v = ctx.db.verifyAudit();
      console.log(JSON.stringify(v, null, 2));
      process.exitCode = v.ok ? 0 : 1;
    } else if (cmd === 'audit-ack') {
      const r = ctx.db.acknowledgeAuditBreak();
      console.log(JSON.stringify({ ...r, verify: ctx.db.verifyAudit() }, null, 2));
    } else {
      console.error('usage: goldnat-client --personal [add-folder <path> [--output] [--private] | add-mail --user ADDRESS [--host H] [--port N] [--starttls] [--private] | folders | export | verify | audit-ack]');
      process.exitCode = 2;
    }
  } finally {
    ctx.close();
  }
}

// Claude Desktop extension settings (goldnat-personal.mcpb): the USER picks
// folders and enters the mailbox in the Desktop settings screen (the password
// field is stored by Claude Desktop in the OS keychain and passed in the
// environment). Those choices become consents with evidence
// "desktop-settings"; a folder or mailbox removed from the settings is
// revoked at the next start. The model never sees or sets any of this.
//   args: --serve [--folders DIR...] [--output DIR] [--private-folders DIR...]
//   env:  GOLDNAT_MAIL_USER, GOLDNAT_MAIL_HOST, GOLDNAT_MAIL_PORT, GOLDNAT_MAIL_STARTTLS=true, GOLDNAT_MAIL_PASSWORD
const FROM_SETTINGS = 'desktop-settings';

function listFlag(argv, name) {
  const i = argv.indexOf(name);
  if (i < 0) return [];
  const out = [];
  for (let j = i + 1; j < argv.length && !argv[j].startsWith('--'); j++) {
    const v = argv[j].trim();
    if (v && !v.includes('${')) out.push(v);
  }
  return out;
}

export function settingsFromArgs(argv, env = process.env) {
  const mailUser = (env.GOLDNAT_MAIL_USER || '').trim();
  const usable = (v) => v && !v.includes('${');
  return {
    folders: listFlag(argv, '--folders'),
    privateFolders: listFlag(argv, '--private-folders'),
    output: listFlag(argv, '--output')[0] || null,
    mail: usable(mailUser) && usable(env.GOLDNAT_MAIL_PASSWORD) ? {
      user: mailUser,
      host: usable(env.GOLDNAT_MAIL_HOST) ? env.GOLDNAT_MAIL_HOST.trim() : (KNOWN_HOSTS[mailUser.split('@')[1]?.toLowerCase()] || {}).host,
      starttls: String(env.GOLDNAT_MAIL_STARTTLS || '').toLowerCase() === 'true',
      port: usable(env.GOLDNAT_MAIL_PORT) ? Number(env.GOLDNAT_MAIL_PORT) : null,
      password: env.GOLDNAT_MAIL_PASSWORD,
    } : null,
  };
}

export function applyDesktopSettings(ctx, settings) {
  const wanted = [];
  const add = (kind, path, mode) => {
    try {
      const real = checkApprovableFolder(path);
      wanted.push(`${kind}|${real}|${mode}`);
      if (!ctx.db.activeConsents(kind).some((c) => c.target === real && c.mode === mode)) ctx.db.addConsent({ kind, target: real, mode, evidence: FROM_SETTINGS });
    } catch (e) {
      log(`settings: folder not used (${e.message}): ${path}`);
    }
  };
  for (const f of settings.folders) add('folder', f, 'cloud');
  for (const f of settings.privateFolders) add('folder', f, 'private');
  if (settings.output) add('output_folder', settings.output, 'cloud');
  if (settings.mail?.host) {
    const secure = !settings.mail.starttls;
    const target = mailboxTarget({ user: settings.mail.user, host: settings.mail.host, port: settings.mail.port || (secure ? 993 : 143), secure });
    wanted.push(`mailbox|${target}|cloud`);
    let c = ctx.db.activeConsents('mailbox').find((x) => x.target === target);
    if (!c) c = ctx.db.addConsent({ kind: 'mailbox', target, mode: 'cloud', evidence: FROM_SETTINGS });
    ctx.secrets.set(passwordAccount(c.id), settings.mail.password);
  } else if (settings.mail) log('settings: the mail host is missing for this address');
  // revoke what came from the settings and is no longer there
  for (const c of ctx.db.activeConsents()) {
    if (c.evidence !== FROM_SETTINGS || wanted.includes(`${c.kind}|${c.target}|${c.mode}`)) continue;
    ctx.db.revokeConsent(c.id);
    if (c.kind === 'mailbox') ctx.secrets.delete(passwordAccount(c.id));
  }
}

export async function runPersonalServer(argv = process.argv.slice(process.argv.indexOf('--personal') + 1)) {
  const serve = argv[0] === '--serve';
  if (argv.length && !serve) return runCli(argv);
  const ctx = await openContext();
  if (serve) {
    const settings = settingsFromArgs(argv);
    // the password is in the keychain now (or not used): out of the environment
    takeMailPasswordFromEnv();
    applyDesktopSettings(ctx, settings);
  } else takeMailPasswordFromEnv();
  const server = new Server({ name: 'Goldnat Personal', version: VERSION }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ctx.listTools() }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => toMcpResult(await ctx.call(req.params.name, req.params.arguments || {})));
  await server.connect(new StdioServerTransport());
  const shutdown = () => {
    ctx.close();
    process.exit(0);
  };
  process.stdin.on('end', shutdown);
  process.on('SIGTERM', shutdown);
  log(`ready: ${ctx.tools.size} local tools, data in ${ctx.dir}`);
}
