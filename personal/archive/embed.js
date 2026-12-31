// Meaning index: LOCAL text embeddings only. Nothing is sent anywhere; the only
// network use is the one-time download of the model file from Hugging Face
// (cached on disk), and only when the optional packages are installed.
//
// Model: intfloat/multilingual-e5-small (MIT licence, 384 dims, ~100 languages
// including Hebrew), ONNX export "Xenova/multilingual-e5-small", int8-quantised
// file ~118 MB, run with @huggingface/transformers (Apache-2.0) on
// onnxruntime-node (MIT). Both packages are optional: without them the archive
// still works with the word index only.
//
// HashEmbedder is a deterministic stand-in (character n-grams hashed into a
// vector). It is used by CI so the vector code paths run without the model; it
// has no real notion of meaning and its numbers are not the model's numbers.
import { createHash } from 'crypto';
import { foldHebrew } from './normalize.js';

export const E5_MODEL = 'Xenova/multilingual-e5-small';

export class HashEmbedder {
  constructor(dim = 256) {
    this.dim = dim;
    this.id = `hash-ngram-${dim}`;
  }
  async embed(texts) {
    return texts.map((t) => {
      const v = new Float32Array(this.dim);
      const s = ` ${foldHebrew(t).replace(/^(query|passage): /, '').replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
      for (let i = 0; i + 3 <= s.length; i++) {
        const h = createHash('md5').update(s.slice(i, i + 3)).digest();
        v[h.readUInt16LE(0) % this.dim] += h[2] & 1 ? 1 : -1;
      }
      return normalise(v);
    });
  }
  async embedQuery(q) { return (await this.embed([q]))[0]; }
  async embedPassages(ps) { return this.embed(ps); }
}

export class E5Embedder {
  constructor({ model = E5_MODEL, threads = 2, cacheDir = null, batch = 16 } = {}) {
    this.model = model;
    this.threads = Math.min(2, threads);
    this.cacheDir = cacheDir;
    this.batch = batch;
    this.id = `${model}#q8`;
    this.dim = 384;
    this.pipe = null;
  }
  async load() {
    if (this.pipe) return this.pipe;
    let tf;
    try {
      tf = await import('@huggingface/transformers');
    } catch {
      throw new Error('the meaning index needs the optional package @huggingface/transformers (npm install @huggingface/transformers); the word index works without it');
    }
    if (this.cacheDir) tf.env.cacheDir = this.cacheDir;
    tf.env.allowRemoteModels = process.env.GOLDNAT_ARCHIVE_OFFLINE !== '1';
    this.pipe = await tf.pipeline('feature-extraction', this.model, {
      dtype: 'q8',
      session_options: { intraOpNumThreads: this.threads, interOpNumThreads: 1 },
    });
    return this.pipe;
  }
  async embed(texts) {
    const pipe = await this.load();
    const out = [];
    for (let i = 0; i < texts.length; i += this.batch) {
      const t = await pipe(texts.slice(i, i + this.batch), { pooling: 'mean', normalize: true });
      const [n, d] = t.dims;
      for (let j = 0; j < n; j++) out.push(Float32Array.from(t.data.subarray(j * d, (j + 1) * d)));
    }
    return out;
  }
  async embedQuery(q) { return (await this.embed([`query: ${q}`]))[0]; }
  async embedPassages(ps) { return this.embed(ps.map((p) => `passage: ${p}`)); }
}

export function normalise(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

// Vectors are stored as int8 (x*127) to keep the DB 4x smaller; cosine on
// unit vectors survives this with negligible loss.
export function quantise(v) {
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) q[i] = Math.max(-127, Math.min(127, Math.round(v[i] * 127)));
  return Buffer.from(q.buffer);
}

export function dequantInto(buf, out, offset) {
  const q = new Int8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i < q.length; i++) out[offset + i] = q[i] / 127;
}
