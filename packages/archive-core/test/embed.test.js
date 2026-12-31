import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HashEmbedder, E5Embedder, E5_MODEL, cosine, normalise, quantise, dequantise, rankVectors, fuseRankings, passageText, FUSION } from '../src/index.js';

test('HashEmbedder: deterministic, unit length, query/passage prefixes do not matter', async () => {
  const e = new HashEmbedder(64);
  const [a] = await e.embed(['חשבונית של האינסטלטור']);
  const b = await e.embedQuery('חשבונית של האינסטלטור');
  const [c] = await e.embedPassages(['חשבונית של האינסטלטור']);
  assert.deepEqual([...a], [...b]);
  assert.deepEqual([...a], [...c]);
  assert.ok(Math.abs(cosine(a, a) - 1) < 1e-5);
  assert.equal(a.length, 64);
  const close = await e.embedQuery('חשבונית של האינסטלטור גל');
  const far = await e.embedQuery('completely different english words here');
  assert.ok(cosine(a, close) > cosine(a, far));
});

test('E5Embedder: needs a model path, never downloads, loads lazily, adds query/passage prefixes', async () => {
  assert.throws(() => new E5Embedder({}), /modelPath/);
  const calls = [];
  let loads = 0;
  const e = new E5Embedder({
    batch: 2,
    loader: async () => { loads++; return async (texts) => { calls.push(texts); const d = 384; const data = new Float32Array(texts.length * d); texts.forEach((t, i) => { data[i * d + (t.length % d)] = 1; }); return { data, dims: [texts.length, d] }; }; },
  });
  assert.equal(loads, 0, 'nothing is loaded in the constructor');
  assert.equal(e.id, `${E5_MODEL}#q8`);
  const q = await e.embedQuery('שלום');
  assert.deepEqual(calls[0], ['query: שלום']);
  assert.equal(q.length, 384);
  const ps = await e.embedPassages(['a', 'bb', 'ccc']);
  assert.equal(ps.length, 3);
  assert.deepEqual(calls.slice(1).map((c) => c.length), [2, 1], 'batches of 2');
  assert.deepEqual(calls[1], ['passage: a', 'passage: bb']);
  assert.equal(loads, 1, 'the pipeline is loaded once');
});

test('E5Embedder with a real path but no transformers package gives a clear error (no network)', async () => {
  const e = new E5Embedder({ modelPath: '/nonexistent/model-dir' });
  await assert.rejects(e.embedQuery('x'), /@huggingface\/transformers|ENOENT|not found|Could not locate|local_files_only|file was not found/i);
});

test('vector helpers: quantise round trip, centred ranking, fusion constants', () => {
  const v = normalise(Float32Array.from([3, 4, 0]));
  assert.ok(Math.abs(v[0] - 0.6) < 1e-6);
  const back = dequantise(quantise(v));
  assert.ok(cosine(v, back) > 0.999);
  const docs = [{ id: 'a', vec: [1, 0.1, 0] }, { id: 'b', vec: [0, 1, 0.1] }, { id: 'c', vec: [0.9, 0, 0.2] }];
  const r = rankVectors([1, 0, 0], docs, { k: 2 });
  assert.equal(r.length, 2);
  assert.equal(r[0][0], 'a');
  assert.deepEqual(rankVectors([1], []), []);
  const fused = fuseRankings([['x', 9], ['y', 5]], [['y', 0.9], ['z', 0.8]]);
  assert.equal(fused[0][0], 'y', 'an item found by both lists wins');
  assert.equal(fused.length, 3);
  assert.deepEqual({ k: FUSION.k, wWords: FUSION.wWords, wVec: FUSION.wVec, coord: FUSION.coord }, { k: 10, wWords: 1, wVec: 2, coord: 2 });
});

test('passageText: title, context, first 600 chars of the text, one line', () => {
  const t = passageText({ title: 'חשבונית', text: `שורה1\nשורה2 ${'x'.repeat(700)}` }, 'גל-מים');
  assert.ok(t.startsWith('חשבונית (גל-מים) שורה1 שורה2'));
  assert.ok(t.length < 640);
  assert.ok(!t.includes('\n'));
});
