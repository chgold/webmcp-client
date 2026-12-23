// Small crypto helpers shared by the secret store and the personal module.
// AES-256-GCM with a random 96-bit IV; the auth tag is checked on decrypt,
// so any change to the ciphertext (or the AAD) makes decryption fail.
import { createCipheriv, createDecipheriv, createHash, randomBytes, hkdfSync, timingSafeEqual } from 'crypto';

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function randomKey() {
  return randomBytes(32);
}

export function encrypt(key, plaintext, aad = '') {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad, 'utf-8'));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]);
}

export function decrypt(key, blob, aad = '') {
  if (!Buffer.isBuffer(blob) || blob.length < 28) throw new Error('ciphertext too short');
  const iv = blob.subarray(0, 12);
  const tag = blob.subarray(12, 28);
  const ct = blob.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  if (aad) decipher.setAAD(Buffer.from(aad, 'utf-8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

// Derive a purpose-bound sub-key so one master key never encrypts two
// different kinds of data directly.
export function deriveKey(master, purpose) {
  return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), Buffer.from(`goldnat:${purpose}`, 'utf-8'), 32));
}

// Deterministic JSON: object keys sorted at every level. Used to bind a
// confirmation to exact arguments and to hash audit rows.
export function canonicalJson(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}
