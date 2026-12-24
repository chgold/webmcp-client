// PDF text for the files tool. The parser (unpdf = a pure-JS pdf.js build)
// runs in a child process with a heap cap and a hard timeout, so a hostile
// PDF can at worst cost a few seconds of one process that is then killed.
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'pdf-worker.js');
export const PDF_LIMITS = { maxPages: 200, maxChars: 200000, timeoutMs: 20000, heapMb: 256, maxOutputBytes: 2 * 1024 * 1024 };

export function pdfText(buf, limits = PDF_LIMITS) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [`--max-old-space-size=${limits.heapMb}`, '--disallow-code-generation-from-strings', WORKER], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, PDF_MAX_PAGES: String(limits.maxPages), PDF_MAX_CHARS: String(limits.maxChars), NODE_OPTIONS: '' },
      windowsHide: true,
    });
    let out = '';
    let done = false;
    const finish = (fn) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(Object.assign(new Error(`the PDF took longer than ${limits.timeoutMs / 1000} s to read; stopped`), { code: 'too_complex' })));
    }, limits.timeoutMs);
    child.stdout.on('data', (c) => {
      out += c;
      if (out.length > limits.maxOutputBytes) {
        child.kill('SIGKILL');
        finish(() => reject(Object.assign(new Error('the PDF text is too large'), { code: 'too_large' })));
      }
    });
    child.on('error', (e) => finish(() => reject(Object.assign(new Error(`PDF reader could not start: ${e.message}`), { code: 'pdf_error' }))));
    child.on('close', () => finish(() => {
      let r;
      try {
        r = JSON.parse(out.trim().split('\n').pop() || '{}');
      } catch {
        r = { ok: false, error: 'the PDF reader stopped (memory limit or a broken file)' };
      }
      if (!r.ok) return reject(Object.assign(new Error(`could not read the PDF: ${r.error || 'unknown error'}`), { code: 'pdf_error' }));
      resolve(r);
    }));
    child.stdin.on('error', () => {});
    child.stdin.end(buf);
  });
}
