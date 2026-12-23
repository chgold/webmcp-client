// `goldnat-client --personal`: the opt-in personal MCP server (stdio).
// Separate from the sites client, so existing users get no file or mail
// access unless they install / start this mode.
//
// CLI for the user (no AI involved, so no confirmation page):
//   goldnat-client --personal add-folder <path> [--output] [--private]
//   goldnat-client --personal folders | export | verify
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { homedir } from 'os';
import { join } from 'path';
import { openSecretStore } from '../lib/secret-store.js';
import { PersonalContext, toMcpResult } from './tools.js';
import { checkApprovableFolder } from './files.js';
import { mailTools } from './mail.js';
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

async function runCli(argv) {
  const cmd = argv[0];
  const ctx = await openContext();
  try {
    if (cmd === 'add-folder') {
      const real = checkApprovableFolder(argv[1]);
      const c = ctx.db.addConsent({ kind: argv.includes('--output') ? 'output_folder' : 'folder', target: real, mode: argv.includes('--private') ? 'private' : 'cloud', evidence: 'cli' });
      ctx.audit({ name: 'cli_add_folder', source: 'consent' }, { path: 1 }, 'approved', 1);
      console.log(JSON.stringify(c, null, 2));
    } else if (cmd === 'folders') console.log(JSON.stringify(ctx.files.listFolders(), null, 2));
    else if (cmd === 'export') console.log(JSON.stringify(ctx.db.exportAll(), null, 2));
    else if (cmd === 'verify') {
      const v = ctx.db.verifyAudit();
      console.log(JSON.stringify(v, null, 2));
      process.exitCode = v.ok ? 0 : 1;
    } else {
      console.error('usage: goldnat-client --personal [add-folder <path> [--output] [--private] | folders | export | verify]');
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
