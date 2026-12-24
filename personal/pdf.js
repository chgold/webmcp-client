// PDF text for the files tool. The parser (unpdf = a pure-JS pdf.js build)
// runs in a child process, so a hostile PDF can at worst cost a few seconds
// of one process that is then killed:
//   - at most PDF_LIMITS.maxWorkers children at a time (others wait in a
//     short queue; a full queue is refused);
//   - the child gets a minimal environment (no mail password, no tokens);
//   - heap cap (--max-old-space-size), plus a resident-memory cap: decoded
//     PDF streams live outside the JS heap, so the child also checks its own
//     RSS, the parent watches it on Linux, and before parsing the child
//     inflates every Flate stream with a running byte budget (a 300 KB file
//     that inflates to 300 MB is refused before pdf.js sees it);
//   - a kill timer in the parent AND a self-timeout in the child; the child
//     exits when the parent goes away (IPC disconnect), and the parent kills
//     its children on exit;
//   - page and character caps.
// Network blocking inside the child is JS-level only (every Node network API
// is replaced by one that throws before the parser loads); it is not an OS
// sandbox. The child has no tool that would use the network, and pdf.js is
// run with scripting and eval off.
import { spawn } from 'child_process';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { pdfChildEnv } from './child-env.js';

const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'pdf-worker.js');
export const PDF_LIMITS = {
  maxPages: 200,
  maxChars: 200000,
  timeoutMs: 20000,
  heapMb: 256,
  rssMb: 512,
  maxDecodedBytes: 96 * 1024 * 1024,
  maxOutputBytes: 2 * 1024 * 1024,
  maxWorkers: 2,
  maxQueue: 8,
};

const live = new Set();
let running = 0;
const queue = [];
process.once('exit', () => {
  for (const c of live) {
    try {
      c.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
});

function acquire(limits) {
  if (running < limits.maxWorkers) {
    running++;
    return Promise.resolve();
  }
  if (queue.length >= limits.maxQueue) return Promise.reject(Object.assign(new Error('too many PDFs are being read at once; try again in a moment'), { code: 'busy' }));
  return new Promise((resolve) => queue.push(resolve));
}

function release() {
  const next = queue.shift();
  if (next) next();
  else running--;
}

// For tests: how many children run right now.
export function pdfWorkersRunning() {
  return live.size;
}

export async function pdfText(buf, limits = PDF_LIMITS) {
  limits = { ...PDF_LIMITS, ...limits };
  await acquire(limits);
  try {
    return await runWorker(buf, limits);
  } finally {
    release();
  }
}

function rssKb(pid) {
  try {
    const m = readFileSync(`/proc/${pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

function runWorker(buf, limits) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [`--max-old-space-size=${limits.heapMb}`, '--disallow-code-generation-from-strings', WORKER], {
      stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
      env: pdfChildEnv({
        PDF_MAX_PAGES: String(limits.maxPages), PDF_MAX_CHARS: String(limits.maxChars), PDF_TIMEOUT_MS: String(limits.timeoutMs),
        PDF_RSS_MB: String(limits.rssMb), PDF_MAX_DECODED: String(limits.maxDecodedBytes),
      }),
      windowsHide: true,
    });
    live.add(child);
    let out = '';
    let done = false;
    const finish = (fn) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (watch) clearInterval(watch);
      live.delete(child);
      fn();
    };
    const stop = (code, message) => {
      child.kill('SIGKILL');
      finish(() => reject(Object.assign(new Error(message), { code })));
    };
    const timer = setTimeout(() => stop('too_complex', `the PDF took longer than ${limits.timeoutMs / 1000} s to read; stopped`), limits.timeoutMs);
    // Linux: the parent also watches the child's resident memory.
    const watch = process.platform === 'linux'
      ? setInterval(() => {
        if (rssKb(child.pid) > limits.rssMb * 1024) stop('too_complex', `the PDF needed more than ${limits.rssMb} MB of memory; stopped`);
      }, 50)
      : null;
    child.stdout.on('data', (c) => {
      out += c;
      if (out.length > limits.maxOutputBytes) stop('too_large', 'the PDF text is too large');
    });
    child.on('error', (e) => finish(() => reject(Object.assign(new Error(`PDF reader could not start: ${e.message}`), { code: 'pdf_error' }))));
    child.on('close', () => finish(() => {
      let r;
      try {
        r = JSON.parse(out.trim().split('\n').pop() || '{}');
      } catch {
        r = { ok: false, error: 'the PDF reader stopped (memory limit or a broken file)' };
      }
      if (!r.ok) return reject(Object.assign(new Error(`could not read the PDF: ${r.error || 'unknown error'}`), { code: r.code || 'pdf_error' }));
      resolve(r);
    }));
    child.stdin.on('error', () => {});
    child.stdin.end(buf);
  });
}
