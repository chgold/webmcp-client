// `goldnat-client --personal`: the opt-in personal MCP server (stdio).
// Separate from the sites client, so existing users get no file or mail
// access unless they install / start this mode.
//
// CLI for the user (no AI involved, so no confirmation page):
//   goldnat-client --personal add-folder <path> [--output] [--private]
//   goldnat-client --personal add-mail --user me@gmail.com [--host H] [--port 993] [--starttls] [--private]
//       (--starttls: port 143 with STARTTLS required; plain IMAP is allowed only to 127.0.0.1)
//       (password: GOLDNAT_MAIL_PASSWORD or one line on stdin; never argv)
//   goldnat-client --personal folders | export | verify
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
  return PersonalContext.open({ dir, secrets, extraTools: [...mailTools(), ...calendarTools()], ...options });
}

function flag(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

async function readPassword() {
  if (process.env.GOLDNAT_MAIL_PASSWORD) return process.env.GOLDNAT_MAIL_PASSWORD;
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
    } else {
      console.error('usage: goldnat-client --personal [add-folder <path> [--output] [--private] | add-mail --user ADDRESS [--host H] [--port N] [--starttls] [--private] | folders | export | verify]');
      process.exitCode = 2;
    }
  } finally {
    ctx.close();
  }
}

export async function runPersonalServer(argv = process.argv.slice(process.argv.indexOf('--personal') + 1)) {
  if (argv.length) return runCli(argv);
  const ctx = await openContext();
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
