// Prints the regular client tool list (names, descriptions, input schemas) for an entry file,
// so CI can prove it equals master. The server version string is left out on purpose.
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
const home = mkdtempSync(join(tmpdir(), 'tl-'));
const t = new StdioClientTransport({ command: process.execPath, args: [process.argv[2]], env: { ...process.env, HOME: home, USERPROFILE: home, GOLDNAT_SECRET_BACKEND: 'file' }, stderr: 'pipe' });
const c = new Client({ name: 'tl', version: '1' }, { capabilities: {} });
await c.connect(t);
const { tools } = await c.listTools();
console.log(JSON.stringify({ tools: tools.map((x) => ({ name: x.name, description: x.description, inputSchema: x.inputSchema })) }, null, 1));
await c.close();
