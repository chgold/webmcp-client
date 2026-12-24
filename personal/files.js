// Files tool (T04): read, list and search inside folders the user approved;
// write only one new file into an approved output folder, after confirmation.
//
// Every path is resolved with the OS realpath (fs.realpathSync.native:
// symlinks, junctions, macOS case and Windows 8.3 short names are all turned
// into the one name the disk uses), and containment is decided by IDENTITY:
// the device + inode of the approved folder must be one of the opened file's
// parent folders. A string compare is never trusted alone, because on macOS
// and Windows two different spellings name the same folder. Secrets are refused even inside
// an approved folder. Size, count and depth are capped. Types are sniffed by
// content, not trusted from the extension.
import { realpathSync as jsRealpathSync, openSync, readSync, fstatSync, closeSync, statSync, lstatSync, readdirSync, writeFileSync, existsSync, readlinkSync, constants as FS } from 'fs';
import { join, relative, isAbsolute, basename, extname, sep, dirname, resolve as resolvePath, parse as parsePath } from 'path';
import { homedir } from 'os';
import { docxText, xlsxTextInfo } from './zip.js';
import { pdfText } from './pdf.js';

export const LIMITS = {
  maxFileBytes: 10 * 1024 * 1024,
  maxSearchFileBytes: 1024 * 1024,
  maxFilesPerCall: 200,
  maxWalkEntries: 2000,
  maxDepth: 8,
  maxOutputBytes: 1024 * 1024,
  maxReturnChars: 200000,
  maxPdfsPerSearch: 20,
};

const IS_WINDOWS = process.platform === 'win32';
// macOS (APFS/HFS+) and Windows (NTFS) compare names without case.
const CASE_INSENSITIVE = IS_WINDOWS || process.platform === 'darwin';
const norm = (p) => (CASE_INSENSITIVE ? p.toLowerCase() : p);
// The OS realpath: canonical case on macOS, long names on Windows.
const realpathSync = jsRealpathSync.native || jsRealpathSync;

// "dev:ino" of a path (links followed), or null when it cannot be read.
export function pathId(p) {
  try {
    const s = statSync(p, { bigint: true });
    return `${s.dev}:${s.ino}`;
  } catch {
    return null;
  }
}

// The folder chain from `real` up to its drive root, each with its identity.
function ancestry(real) {
  const out = [];
  let p = real;
  for (let i = 0; i < 512; i++) {
    out.push({ path: p, id: pathId(p) });
    const up = dirname(p);
    if (up === p) break;
    p = up;
  }
  return out;
}

// Path of `real` relative to the folder whose identity is `rootId`, when that
// folder is `real` itself or one of its parents; otherwise null.
function relById(rootId, real, chain = ancestry(real)) {
  if (!rootId) return null;
  const hit = chain.find((a) => a.id === rootId);
  return hit ? relative(hit.path, real) : null;
}

// A Windows 8.3 short name left in a path (e.g. PRIVAT~1, ENV~1, CREDEN~1.JSO)
// means the long name could not be recovered: refused, never guessed.
const SHORT_NAME_RE = /^[^\s.~]{1,6}~\d{1,6}(\.[^.\s]{0,3})?$/i;

// Refused even inside an approved folder.
const DENY_SEGMENTS = new Set([
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.password-store', '.goldnat', '.webmcp-client', '.webmcp-bridge',
  '.mozilla', '.thunderbird', '.git', '.config', '.local', 'keychains', 'keyrings', 'appdata', 'user data', 'login data', 'cookies',
].map((s) => s.toLowerCase()));
const DENY_NAME_RES = [
  /^\.env(\..*)?$/i, /\.(pem|key|p12|pfx|kdbx|keychain|keychain-db|gpg|asc|ovpn|ppk)$/i, /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^(\.netrc|\.npmrc|\.pypirc|\.git-credentials|credentials(\.json)?|secrets?(\.json|\.ya?ml)?|wallet\.dat|known_hosts|authorized_keys)$/i,
  /^sites\.json$/i, /\.db\.enc$/i,
];
export const PRIVATE_MESSAGE = 'private folder: nothing about its files (content, names, size, dates or whether a file exists) leaves this device';
const IS_LINUX = process.platform === 'linux';
// Whole-system folders that are never approved as a root.
const SYSTEM_DIRS = IS_WINDOWS
  ? [/^[a-z]:\\(programdata|users)$/i, /^[a-z]:\\(windows|program files( \(x86\))?)(\\|$)/i]
  : [/^\/(etc|var|usr|bin|sbin|lib|lib64|boot|dev|proc|sys|run|opt|root|srv|tmp|private|home|users|system|library|applications|volumes)$/i, /^\/(private\/)?etc(\/|$)/i, /^\/private\/(var|tmp)$/i];
const OUTPUT_EXT = new Set(['.txt', '.md', '.csv', '.json', '.ics']);
const TEXT_EXT = new Set(['.txt', '.md', '.csv', '.tsv', '.json', '.xml', '.html', '.htm', '.ics', '.eml', '.log', '.yaml', '.yml', '.ini', '.rtf', '.srt', '.vtt']);

export class FileAccessError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Case-insensitive on every OS (a .ENV on macOS is the same file as .env).
export function isDenied(relPath) {
  const parts = relPath.split(/[\\/]+/).filter(Boolean);
  for (const part of parts) {
    if (DENY_SEGMENTS.has(part.toLowerCase())) return true;
    if (IS_WINDOWS && SHORT_NAME_RE.test(part)) return true;
  }
  const name = parts.at(-1) || '';
  return DENY_NAME_RES.some((re) => re.test(name));
}

// Folders a user must not approve as a whole: filesystem/drive roots and the
// home folder itself (approve a sub-folder instead).
export function checkApprovableFolder(path) {
  if (!path || typeof path !== 'string' || !isAbsolute(path)) throw new FileAccessError('bad_path', 'give an absolute folder path');
  let real;
  try {
    real = realpathSync(path);
  } catch {
    throw new FileAccessError('not_found', 'folder not found');
  }
  if (!statSync(real).isDirectory()) throw new FileAccessError('not_a_folder', 'not a folder');
  const home = realpathSync(homedir());
  const realId = pathId(real);
  // the home folder or anything that contains it (/home, /Users, C:\Users),
  // by identity, so /users/me (macOS) or C:\Users\LONGNA~1 is the same folder
  const containsHome = ancestry(home).some((a) => a.id === realId);
  // the drive root and system folders
  if (parsePath(real).root === real || containsHome || SYSTEM_DIRS.some((re) => re.test(real))) {
    throw new FileAccessError('too_broad', 'approving a whole drive, the home folder, a folder that contains it, or a system folder is not allowed; choose a sub-folder');
  }
  const homeRel = relById(pathId(home), real);
  if (isDenied(real) || (homeRel !== null && (isDenied(homeRel) || /^(library|appdata)([\\/]|$)/i.test(homeRel)))) throw new FileAccessError('denied', 'this folder holds secrets or app data and cannot be approved');
  return real;
}

// Identity of an approved folder at approval time (bound into the approval).
export function folderIdentity(real) {
  return pathId(real);
}

// Content sniffing on the first bytes.
export function sniff(head, name) {
  const b = head;
  const ext = extname(name).toLowerCase();
  const startsWith = (...bytes) => bytes.every((v, i) => b[i] === v);
  if (startsWith(0x4d, 0x5a)) return { type: 'executable', detail: 'Windows executable (MZ)' };
  if (startsWith(0x7f, 0x45, 0x4c, 0x46)) return { type: 'executable', detail: 'ELF executable' };
  if (b.length >= 4) {
    const m = b.readUInt32BE(0);
    if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(m)) return { type: 'executable', detail: 'Mach-O executable' };
  }
  if (startsWith(0x25, 0x50, 0x44, 0x46)) return { type: 'pdf' };
  if (startsWith(0x50, 0x4b, 0x03, 0x04)) {
    if (ext === '.docx') return { type: 'docx' };
    if (ext === '.xlsx') return { type: 'xlsx' };
    return { type: 'archive', detail: 'zip archive' };
  }
  if (startsWith(0x89, 0x50, 0x4e, 0x47) || startsWith(0xff, 0xd8, 0xff) || startsWith(0x47, 0x49, 0x46) || (startsWith(0x52, 0x49, 0x46, 0x46) && b.toString('latin1', 8, 12) === 'WEBP')) return { type: 'image' };
  if (startsWith(0x1f, 0x8b) || startsWith(0x37, 0x7a, 0xbc, 0xaf) || startsWith(0x52, 0x61, 0x72, 0x21)) return { type: 'archive' };
  if (b.includes(0)) return { type: 'binary' };
  if (startsWith(0x23, 0x21)) return { type: 'text', script: true };
  if (['.exe', '.dll', '.msi', '.bat', '.cmd', '.ps1', '.vbs', '.scr', '.com', '.app', '.dmg', '.sh', '.jar'].includes(ext)) return { type: 'text', script: true };
  return { type: 'text' };
}

export class FileTools {
  // roots: () => [{ id, path (realpath), mode: 'cloud'|'private', kind: 'folder'|'output_folder' }]
  constructor({ roots }) {
    this.roots = roots;
  }

  readRoots() {
    return this.roots().filter((r) => r.kind === 'folder' || r.kind === 'output_folder');
  }

  // Resolve a user/agent path to { root, real, rel }. Accepts an absolute path
  // or a path relative to folder_id.
  resolve(path, folderId = null) {
    if (typeof path !== 'string') throw new FileAccessError('bad_path', 'path must be a string');
    if (path.includes('\0')) throw new FileAccessError('bad_path', 'invalid path');
    const roots = this.readRoots();
    if (!roots.length) throw new FileAccessError('consent_required', 'no folder is approved yet; the user has to approve a folder first (local_folders_add)');
    let candidate;
    if (isAbsolute(path)) candidate = path;
    else {
      const root = folderId != null ? roots.find((r) => String(r.id) === String(folderId)) : roots.length === 1 ? roots[0] : null;
      if (!root) throw new FileAccessError('bad_path', 'give an absolute path, or folder_id with a relative path');
      candidate = join(root.path, path);
    }
    const realRoots = this.realRoots(roots);
    const privateIds = new Set(realRoots.filter((r) => r.root.mode === 'private').map((r) => r.id));
    let real;
    try {
      real = realpathSync(candidate);
    } catch {
      // A missing path under a private folder answers exactly like an existing
      // one (no existence oracle), also when it is reached through a link or
      // another spelling: the deepest part of the path that does exist is
      // resolved, and if it is inside a private folder the answer is
      // "private". Elsewhere: do not reveal whether a path outside the
      // approved folders exists.
      const lexical = resolvePath(candidate);
      const anc = deepestExisting(lexical);
      if (anc && ancestry(anc).some((a) => privateIds.has(a.id))) throw new FileAccessError('private', PRIVATE_MESSAGE);
      if (realRoots.some((r) => r.root.mode === 'private' && (lexWithin(r.real, lexical) || lexWithin(r.root.path, lexical)))) throw new FileAccessError('private', PRIVATE_MESSAGE);
      throw new FileAccessError('not_found', 'not found inside the approved folders');
    }
    // By identity: which approved folders are parents of this file. The most
    // specific one wins; a private one anywhere in the chain stays private.
    const chain = ancestry(real);
    const hits = [];
    for (const r of realRoots) {
      const depth = chain.findIndex((a) => a.id === r.id);
      if (depth >= 0) hits.push({ ...r, depth, rel: relative(chain[depth].path, real) });
    }
    hits.sort((a, b) => a.depth - b.depth);
    if (!hits.length) throw new FileAccessError('outside', 'this path is outside the approved folders (symlinks are resolved first)');
    const hit = hits.find((h) => h.root.mode === 'private') || hits[0];
    if (hit.root.mode === 'private') return { root: hit.root, rootReal: hit.real, rootId: hit.id, real, rel: hit.rel, private: true };
    if (isDenied(hit.rel)) throw new FileAccessError('denied', 'this file holds secrets or app data and is always refused');
    const homeRel = relById(pathId(realpathSync(homedir())), real, chain);
    if (homeRel && /^(library|appdata)([\\/]|$)/i.test(homeRel)) throw new FileAccessError('denied', 'app data folders are always refused');
    return { root: hit.root, rootReal: hit.real, rootId: hit.id, real, rel: hit.rel };
  }

  realRoots(roots = this.readRoots()) {
    const out = [];
    for (const root of roots) {
      try {
        const real = realpathSync(root.path);
        const id = pathId(real);
        if (id) out.push({ root, real, id });
      } catch {
        // a root that disappeared is skipped
      }
    }
    return out;
  }

  // Throws the one answer private folders give to every per-file request.
  static assertNotPrivate(target) {
    if (target.private) throw new FileAccessError('private', PRIVATE_MESSAGE);
  }

  listFolders() {
    return this.readRoots().map((r) => ({ folder_id: r.id, path: r.path, purpose: r.kind === 'output_folder' ? 'output' : 'read', mode: r.mode }));
  }

  list({ path = null, folder_id = null }) {
    const target = path == null ? this.resolve('.', folder_id ?? (this.readRoots()[0]?.id)) : this.resolve(path, folder_id);
    FileTools.assertNotPrivate(target);
    if (!statSync(target.real).isDirectory()) throw new FileAccessError('not_a_folder', 'not a folder');
    const entries = [];
    const privateIds = this.privateIds();
    for (const d of readdirSync(target.real, { withFileTypes: true })) {
      if (entries.length >= LIMITS.maxFilesPerCall) break;
      const rel = join(target.rel, d.name);
      if (isDenied(rel)) continue;
      if (privateIds.has(pathId(join(target.real, d.name)))) {
        entries.push({ name: d.name, type: 'folder', private: true });
        continue;
      }
      const full = join(target.real, d.name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      entries.push({
        name: d.name,
        type: st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'folder' : 'file',
        size: st.isFile() ? st.size : undefined,
        modified: st.mtime.toISOString(),
      });
    }
    return { folder: target.real, folder_id: target.root.id, mode: target.root.mode, entries, truncated: entries.length >= LIMITS.maxFilesPerCall };
  }

  // Identities (dev:ino) of the private folders.
  privateIds() {
    return new Set(this.realRoots().filter((r) => r.root.mode === 'private').map((r) => r.id));
  }

  // Opens a resolved target and checks, AFTER opening, that the opened file is
  // still inside its approved folder: on Linux by the kernel's path of the
  // open descriptor (/proc/self/fd), elsewhere by resolving the path again
  // and comparing device + inode with the descriptor. A parent folder swapped
  // for a link between the check and the open is caught. The last path part
  // is opened with O_NOFOLLOW where the OS has it.
  readBytes(target, maxBytes) {
    if (typeof target === 'string') target = this.resolve(target);
    const { real } = target;
    const rootId = target.rootId || pathId(target.rootReal);
    const flags = FS.O_RDONLY | (IS_WINDOWS ? 0 : FS.O_NOFOLLOW || 0);
    let fd;
    try {
      fd = openSync(real, flags);
    } catch (e) {
      if (e.code === 'ELOOP') throw new FileAccessError('changed', 'the file became a link; refused');
      throw new FileAccessError('not_found', 'not found inside the approved folders');
    }
    try {
      const st = fstatSync(fd);
      const sb = fstatSync(fd, { bigint: true });
      let opened = null;
      if (IS_LINUX) {
        try {
          opened = readlinkSync(`/proc/self/fd/${fd}`);
        } catch {
          opened = null;
        }
      }
      if (opened !== null) {
        if (norm(opened) !== norm(real) || relById(rootId, opened) === null) throw new FileAccessError('changed', 'the file moved outside the approved folder while it was opened; refused');
      } else {
        let again;
        try {
          again = realpathSync(real);
        } catch {
          again = null;
        }
        if (!again || norm(again) !== norm(real) || pathId(again) !== `${sb.dev}:${sb.ino}` || relById(rootId, again) === null) throw new FileAccessError('changed', 'the file changed while it was opened; refused');
      }
      if (!st.isFile()) throw new FileAccessError('not_a_file', 'not a regular file');
      if (st.size > maxBytes) throw new FileAccessError('too_large', `file is ${st.size} bytes; the limit is ${maxBytes}`);
      const buf = Buffer.alloc(st.size);
      let off = 0;
      while (off < st.size) {
        const n = readSync(fd, buf, off, st.size - off, off);
        if (n <= 0) break;
        off += n;
      }
      return { buf: buf.subarray(0, off), stat: st };
    } finally {
      closeSync(fd);
    }
  }

  async extract(buf, name) {
    const kind = sniff(buf.subarray(0, 512), name);
    if (kind.type === 'executable') throw new FileAccessError('refused_type', `refused: ${kind.detail}. Programs are never read or run.`);
    if (kind.type === 'text') {
      const ext = extname(name).toLowerCase();
      return { type: kind.script ? 'script-text' : ext && !TEXT_EXT.has(ext) ? 'text' : 'text', text: buf.toString('utf-8') };
    }
    if (kind.type === 'docx') return { type: 'docx', text: docxText(buf) };
    if (kind.type === 'xlsx') {
      const r = xlsxTextInfo(buf, LIMITS.maxReturnChars);
      return { type: 'xlsx', text: r.text, truncated: r.truncated };
    }
    if (kind.type === 'pdf') {
      const r = await pdfText(buf);
      return { type: 'pdf', text: r.text, pages: r.total_pages, pages_read: r.pages_read, truncated: r.truncated, note: 'PDF text only: scripts, forms, links and attachments inside the PDF are never run or opened' };
    }
    return { type: kind.type, text: null, note: 'binary file: only metadata is returned' };
  }

  async read({ path, folder_id = null }) {
    const target = this.resolve(path, folder_id);
    FileTools.assertNotPrivate(target);
    const { buf, stat } = this.readBytes(target, LIMITS.maxFileBytes);
    const meta = { path: target.real, folder_id: target.root.id, size: stat.size, modified: stat.mtime.toISOString(), mode: target.root.mode };
    const ex = await this.extract(buf, target.real);
    let text = ex.text;
    let truncated = Boolean(ex.truncated);
    if (text && text.length > LIMITS.maxReturnChars) {
      text = text.slice(0, LIMITS.maxReturnChars);
      truncated = true;
    }
    return { ...meta, type: ex.type, ...(ex.pages ? { pages: ex.pages, pages_read: ex.pages_read } : {}), content: text, truncated, note: ex.note };
  }

  // Walks the approved folders without following links.
  *walk(root, skip = new Set()) {
    const stack = [{ dir: root.path, rel: '', depth: 0 }];
    let seen = 0;
    while (stack.length) {
      const { dir, rel, depth } = stack.pop();
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const d of entries) {
        if (++seen > LIMITS.maxWalkEntries) return;
        const childRel = rel ? join(rel, d.name) : d.name;
        if (isDenied(childRel) || d.isSymbolicLink()) continue;
        const full = join(dir, d.name);
        if (d.isDirectory()) {
          if (skip.has(pathId(full))) continue;
          if (depth + 1 < LIMITS.maxDepth) stack.push({ dir: full, rel: childRel, depth: depth + 1 });
        } else if (d.isFile()) yield { full, rel: childRel };
      }
    }
  }

  async search({ query, folder_id = null, limit = 50 }) {
    if (!query || String(query).trim().length < 2) throw new FileAccessError('bad_query', 'query must be at least 2 characters');
    const q = String(query).toLowerCase();
    const max = Math.min(Math.max(Number(limit) || 50, 1), LIMITS.maxFilesPerCall);
    const all = this.readRoots().filter((r) => r.kind === 'folder' && (folder_id == null || String(r.id) === String(folder_id)));
    // Private folders are never searched: a match count per query would be an
    // oracle that reveals their content character by character.
    const roots = all.filter((r) => r.mode !== 'private');
    const skip = this.privateIds();
    const matches = [];
    let pdfs = 0;
    for (const root of roots) {
      let rootReal;
      try {
        rootReal = realpathSync(root.path);
      } catch {
        continue;
      }
      const rootId = pathId(rootReal);
      if (!rootId || skip.has(rootId)) continue;
      for (const f of this.walk({ ...root, path: rootReal }, skip)) {
        if (matches.length >= max) break;
        const nameHit = basename(f.rel).toLowerCase().includes(q);
        let snippet = null;
        if (!nameHit) {
          try {
            const st = statSync(f.full);
            if (st.size > LIMITS.maxSearchFileBytes) continue;
            const { buf } = this.readBytes({ real: realpathSync(f.full), rootReal, rootId, root }, LIMITS.maxSearchFileBytes);
            if (sniff(buf.subarray(0, 8), f.full).type === 'pdf' && ++pdfs > LIMITS.maxPdfsPerSearch) continue;
            const ex = await this.extract(buf, f.full);
            const text = ex.text || '';
            const at = text.toLowerCase().indexOf(q);
            if (at < 0) continue;
            snippet = text.slice(Math.max(0, at - 80), at + q.length + 80);
          } catch {
            continue;
          }
        }
        matches.push({ path: join(rootReal, f.rel), folder_id: root.id, match: nameHit ? 'name' : 'content', snippet });
      }
    }
    return { query: String(query), matches, private_folders_not_searched: all.length - roots.length, truncated: matches.length >= max };
  }

  // Validates a write into the output folder; does not write.
  planOutput({ filename, content, folder_id = null }) {
    if (typeof filename !== 'string' || !filename || filename !== basename(filename) || /[\\/:*?"<>|\u0000]/.test(filename) || filename.startsWith('.')) {
      throw new FileAccessError('bad_name', 'filename must be a plain file name (no folders, no leading dot)');
    }
    const ext = extname(filename).toLowerCase();
    if (!OUTPUT_EXT.has(ext)) throw new FileAccessError('bad_type', `only ${[...OUTPUT_EXT].join(', ')} files can be written`);
    if (isDenied(filename)) throw new FileAccessError('denied', 'this file name is refused');
    if (typeof content !== 'string') throw new FileAccessError('bad_content', 'content must be text');
    if (Buffer.byteLength(content) > LIMITS.maxOutputBytes) throw new FileAccessError('too_large', `content is over ${LIMITS.maxOutputBytes} bytes`);
    const outputs = this.readRoots().filter((r) => r.kind === 'output_folder' && (folder_id == null || String(r.id) === String(folder_id)));
    if (!outputs.length) throw new FileAccessError('consent_required', 'no output folder is approved; the user has to approve one first (local_folders_add with purpose "output")');
    const root = outputs[0];
    const rootReal = realpathSync(root.path);
    if (lstatSync(root.path).isSymbolicLink() && norm(rootReal) !== norm(root.path)) throw new FileAccessError('outside', 'the output folder became a link; approve it again');
    return { root, dir: rootReal, filename, ext };
  }

  writeOutput(args) {
    const plan = this.planOutput(args);
    const { name, ext } = parsePath(plan.filename);
    let target = join(plan.dir, plan.filename);
    for (let i = 1; existsSync(target); i++) target = join(plan.dir, `${name}-${i}${ext}`);
    // 'wx' = create only, never overwrite or follow an existing link.
    writeFileSync(target, args.content, { flag: 'wx', mode: 0o600 });
    if (relById(pathId(plan.dir), realpathSync(target)) === null) throw new FileAccessError('outside', 'write escaped the output folder');
    return { written: target, bytes: Buffer.byteLength(args.content) };
  }
}

// Deepest part of an absolute path that exists, resolved (or null).
function deepestExisting(p) {
  for (let cur = p, i = 0; i < 512; i++) {
    try {
      return realpathSync(cur);
    } catch {
      const up = dirname(cur);
      if (up === cur) return null;
      cur = up;
    }
  }
  return null;
}

// Plain lexical containment (only as an extra "private" signal for paths that
// do not exist; never used to grant access).
function lexWithin(root, p) {
  const rel = relative(norm(root), norm(p));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export { sep };
