#!/usr/bin/env node
// `goldnat-personal` = `goldnat-client --personal`
import { runPersonalServer } from './server.js';

runPersonalServer(process.argv.slice(2)).catch((e) => {
  console.error(`[goldnat-personal] ${e.message}`);
  process.exit(1);
});
