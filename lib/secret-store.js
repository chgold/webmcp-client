// Secret store: OS keychain first, encrypted file only when no keychain.
//
// Backends (GOLDNAT_SECRET_BACKEND):
//   auto    (default) os keychain if it works, else encrypted file
//   os      OS keychain only (macOS Keychain, Windows Credential Manager,
//           Linux Secret Service) via the optional @napi-rs/keyring module
//   file    AES-256-GCM encrypted file in the config dir
//   memory  process memory only (tests)
//   plain   legacy: no store, secrets stay in sites.json (opt-out)
//
// The encrypted-file fallback keeps its key in a separate 0600 file, or
// derives it from GOLDNAT_SECRET_PASSPHRASE (scrypt) when that is set. A key
// next to the data protects against copies of the data file alone (backups,
// sync folders, a pasted sites.json), not against a process running as the
// same user — see docs/personal/threat-model.md.
import { createRequire } from 'module';
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, chmodSync, unlinkSync } from 'fs';
import { join } from 'path';
import { scryptSync, randomBytes } from 'crypto';
import { encrypt, decrypt } from './crypto.js';

const require = createRequire(import.meta.url);
const IS_WINDOWS = process.platform === 'win32';

export const DEFAULT_SERVICE = 'goldnat-client';
// scrypt cost for GOLDNAT_SECRET_PASSPHRASE (N=2^17, ~128 MB, a few hundred
// ms once per process). Files written with the old defaults (N=2^14) are
// read with those and rewritten with these on the next change.
export const SCRYPT_PARAMS = { N: 2 ** 17, r: 8, p: 1 };
const LEGACY_SCRYPT = { N: 2 ** 14, r: 8, p: 1 };

function writePrivate(path, data) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  if (!IS_WINDOWS) chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

class MemoryBackend {
  constructor() {
    this.kind = 'memory';
    this.map = new Map();
  }
  get(account) {
    return this.map.has(account) ? this.map.get(account) : null;
  }
  set(account, value) {
    this.map.set(account, value);
  }
  delete(account) {
    this.map.delete(account);
  }
}

class OsBackend {
  constructor(service, keyring) {
    this.kind = 'os';
    this.service = service;
    this.keyring = keyring;
  }
  entry(account) {
    return new this.keyring.Entry(this.service, account);
  }
  get(account) {
    try {
      const v = this.entry(account).getPassword();
      return v === undefined ? null : v;
    } catch (e) {
      if (/no.*(entry|matching|password)|not found/i.test(e.message)) return null;
      throw e;
    }
  }
  set(account, value) {
    this.entry(account).setPassword(value);
  }
  delete(account) {
    try {
      this.entry(account).deletePassword();
    } catch (e) {
      if (!/no.*(entry|matching|password)|not found/i.test(e.message)) throw e;
    }
  }
}

class EncryptedFileBackend {
  constructor(dir) {
    this.kind = 'file';
    this.dir = dir;
    this.dataPath = join(dir, 'secrets.enc');
    this.keyPath = join(dir, 'secrets.key');
    this.cache = null;
  }
  key(salt, kdf = SCRYPT_PARAMS) {
    const pass = process.env.GOLDNAT_SECRET_PASSPHRASE;
    if (pass) return scryptSync(pass, salt, 32, { ...kdf, maxmem: 256 * 1024 * 1024 });
    if (!existsSync(this.keyPath)) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writePrivate(this.keyPath, randomBytes(32).toString('base64'));
    }
    return Buffer.from(readFileSync(this.keyPath, 'utf-8').trim(), 'base64');
  }
  load() {
    if (this.cache) return this.cache;
    if (!existsSync(this.dataPath)) {
      this.cache = { salt: randomBytes(16).toString('base64'), values: {} };
      return this.cache;
    }
    const file = JSON.parse(readFileSync(this.dataPath, 'utf-8'));
    const salt = Buffer.from(file.salt, 'base64');
    const plain = decrypt(this.key(salt, file.kdf || LEGACY_SCRYPT), Buffer.from(file.data, 'base64'), 'goldnat-secrets-v1');
    this.cache = { salt: file.salt, values: JSON.parse(plain.toString('utf-8')) };
    return this.cache;
  }
  exists() {
    return existsSync(this.dataPath);
  }
  persist() {
    const state = this.load();
    const blob = encrypt(this.key(Buffer.from(state.salt, 'base64'), SCRYPT_PARAMS), Buffer.from(JSON.stringify(state.values)), 'goldnat-secrets-v1');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writePrivate(this.dataPath, JSON.stringify({ v: 1, salt: state.salt, ...(process.env.GOLDNAT_SECRET_PASSPHRASE ? { kdf: SCRYPT_PARAMS } : {}), data: blob.toString('base64') }));
  }
  get(account) {
    const v = this.load().values[account];
    return v === undefined ? null : v;
  }
  set(account, value) {
    this.load().values[account] = value;
    this.persist();
  }
  delete(account) {
    const state = this.load();
    if (account in state.values) {
      delete state.values[account];
      this.persist();
    }
  }
  destroy() {
    for (const p of [this.dataPath, this.keyPath]) if (existsSync(p)) unlinkSync(p);
    this.cache = null;
  }
}

function loadKeyring() {
  try {
    return require('@napi-rs/keyring');
  } catch {
    return null;
  }
}

// Writes, reads back and deletes a probe value: a keychain that loads but
// cannot store (Linux without a Secret Service, a locked keychain) fails here.
function probeOs(backend) {
  const account = `probe-${process.pid}-${Date.now()}`;
  try {
    backend.set(account, 'ok');
    const ok = backend.get(account) === 'ok';
    backend.delete(account);
    return ok ? null : 'read-back mismatch';
  } catch (e) {
    return e.message.split('\n')[0];
  }
}

export function openSecretStore({ dir, service = process.env.GOLDNAT_KEYCHAIN_SERVICE || DEFAULT_SERVICE, backend = process.env.GOLDNAT_SECRET_BACKEND || 'auto', log = () => {} } = {}) {
  const wanted = String(backend).toLowerCase();
  if (wanted === 'plain') return null;
  if (wanted === 'memory') return new MemoryBackend();
  if (wanted === 'file') return new EncryptedFileBackend(dir);

  const keyring = loadKeyring();
  let reason = 'the @napi-rs/keyring module is not installed';
  if (keyring) {
    const os = new OsBackend(service, keyring);
    const failure = probeOs(os);
    if (!failure) return os;
    reason = failure;
  }
  if (wanted === 'os') throw new Error(`OS keychain unavailable: ${reason}`);
  log(`OS keychain unavailable (${reason}); secrets are kept in an encrypted file in ${dir}.`);
  return new EncryptedFileBackend(dir);
}

// A specific backend, to read secrets stored by an earlier run that used a
// different one (e.g. the keychain became available after the file fallback
// was used). Returns null when that backend is not usable here.
export function openBackend(kind, { dir, service = process.env.GOLDNAT_KEYCHAIN_SERVICE || DEFAULT_SERVICE } = {}) {
  if (kind === 'file') {
    const f = new EncryptedFileBackend(dir);
    return f.exists() ? f : null;
  }
  if (kind === 'os') {
    const keyring = loadKeyring();
    if (!keyring) return null;
    const os = new OsBackend(service, keyring);
    return probeOs(os) ? null : os;
  }
  return null;
}
