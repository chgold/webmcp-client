// Meaning vectors. Nothing is downloaded here: E5Embedder loads the model
// lazily from a directory the caller gives (modelPath), through the optional
// package @huggingface/transformers. HashEmbedder is a deterministic stand-in
// for tests (character n-grams hashed into a vector; it has no real notion of
// meaning, its numbers are not the model's).
//
// Model: intfloat/multilingual-e5-small (MIT, 384 dims, ~100 languages incl.
// Hebrew), ONNX export "Xenova/multilingual-e5-small", int8 file ~118 MB.
import { createHash } from 'node:crypto';
import { dirname, basename } from 'node:path';
import { foldHebrew } from './normalize.js';

export const E5_MODEL = 'Xenova/multilingual-e5-small';

export function normalise(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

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

// modelPath: directory of the ONNX model (config.json, tokenizer.json,
// onnx/model_quantized.onnx). It is never fetched from the network.
// `loader` (optional) replaces the transformers pipeline: async () => pipe,
// where pipe(texts, opts) -> { data, dims } (used by tests).
export class E5Embedder {
  constructor({ modelPath, threads = 2, batch = 16, loader = null } = {}) {
    if (!modelPath && !loader) throw new Error('E5Embedder needs modelPath (a local directory with the model)');
    this.modelPath = modelPath || null;
    this.threads = Math.min(2, threads);
    this.batch = batch;
    this.loader = loader;
    this.id = `${E5_MODEL}#q8`;
    this.dim = 384;
    this.pipe = null;
  }
  async load() {
    if (this.pipe) return this.pipe;
    if (this.loader) {
      this.pipe = await this.loader();
      return this.pipe;
    }
    let tf;
    try {
      tf = await import('@huggingface/transformers');
    } catch {
      throw new Error('the meaning index needs the optional package @huggingface/transformers (npm install @huggingface/transformers)');
    }
    tf.env.allowRemoteModels = false;
    tf.env.allowLocalModels = true;
    tf.env.localModelPath = dirname(this.modelPath);
    this.pipe = await tf.pipeline('feature-extraction', basename(this.modelPath), {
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

// Text that is embedded for one record (title + context + start of the body).
export function passageText(rec, context = '') {
  return `${rec.title || ''}${context ? ` (${context})` : ''}\n${String(rec.text || '').slice(0, 600)}`.replace(/\s+/g, ' ').trim();
}

// int8 storage helpers (x*127): 4x smaller than float32, cosine survives.
export function quantise(v) {
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) q[i] = Math.max(-127, Math.min(127, Math.round(v[i] * 127)));
  return q;
}
export function dequantise(q) {
  return Float32Array.from(q, (x) => x / 127);
}

export function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

// Fusion constants of the evaluated hybrid search (reciprocal-rank fusion of
// the word ranking and the meaning ranking, centred vectors).
export const FUSION = { k: 10, wWords: 1, wVec: 2, vecOnlyDepth: 1000, center: true, coord: 2 };

// Ranks `docs` ([{ id, vec }]) against a query vector. Vectors are centred
// (mean removed, renormalised) first: embedding spaces are anisotropic and
// short generic texts otherwise sit close to every query.
export function rankVectors(queryVec, docs, { k = 100, center = FUSION.center } = {}) {
  if (!docs.length) return [];
  const dim = docs[0].vec.length;
  const mean = new Float32Array(dim);
  if (center) for (const d of docs) for (let j = 0; j < dim; j++) mean[j] += d.vec[j] / docs.length;
  const q = Float32Array.from(queryVec, (x, j) => x - mean[j]);
  const scored = docs.map((d) => {
    let s = 0;
    let n = 0;
    for (let j = 0; j < dim; j++) { const x = d.vec[j] - mean[j]; s += x * q[j]; n += x * x; }
    return [d.id, center ? s / (Math.sqrt(n) || 1) : s];
  });
  return scored.sort((a, b) => b[1] - a[1]).slice(0, k);
}

// Reciprocal-rank fusion. words: [[id, score]...] best first; vec the same.
export function fuseRankings(words, vec, { k = FUSION.k, wWords = FUSION.wWords, wVec = FUSION.wVec } = {}) {
  const score = new Map();
  words.forEach(([id], r) => score.set(id, (score.get(id) || 0) + wWords / (k + r + 1)));
  vec.forEach(([id], r) => score.set(id, (score.get(id) || 0) + wVec / (k + r + 1)));
  return [...score.entries()].sort((a, b) => b[1] - a[1]);
}
