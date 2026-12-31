// `goldnat-personal archive ...` - run by the user on his own computer, no AI
// involved. Sources are only read.
//   archive import <file|folder>... --me me@example.com [--me other@...] [--profile il-card-generic]
//   archive index-meaning          (local model; downloads the model file once)
//   archive stats
//   archive search <words...> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--words-only]
import { openArchive, importAll, indexMeaning, pickEmbedder, E5Embedder } from './index.js';

function flags(argv, name) {
  const out = [];
  argv.forEach((a, i) => { if (a === name && argv[i + 1]) out.push(argv[i + 1]); });
  return out;
}

export async function runArchiveCli(argv, { dir, secrets }) {
  const cmd = argv[0];
  const store = await openArchive({ dir, secrets });
  try {
    if (cmd === 'import') {
      const skip = new Set();
      argv.forEach((a, i) => { if (a.startsWith('--')) { skip.add(i); skip.add(i + 1); } });
      const paths = argv.slice(1).filter((_a, i) => !skip.has(i + 1));
      const r = await importAll(store, paths, { me: flags(argv, '--me'), profile: flags(argv, '--profile')[0] || null });
      console.log(JSON.stringify(r, null, 2));
    } else if (cmd === 'index-meaning') {
      const r = await indexMeaning(store, new E5Embedder({ threads: 2 }), { onProgress: (n, t) => process.stderr.write(`\r${n}/${t}`) });
      store.save();
      console.log(JSON.stringify(r));
    } else if (cmd === 'stats') console.log(JSON.stringify(store.stats(), null, 2));
    else if (cmd === 'search') {
      const words = argv.slice(1).filter((a, i, all) => !a.startsWith('--') && !(all[i - 1] || '').match(/^--(from|to)$/)).join(' ');
      const r = await store.search({ query: words, from: flags(argv, '--from')[0], to: flags(argv, '--to')[0], embedder: argv.includes('--words-only') ? null : pickEmbedder(store) });
      console.log(JSON.stringify(r, null, 2));
    } else throw new Error('archive commands: import, index-meaning, stats, search');
  } finally {
    store.close();
  }
}
