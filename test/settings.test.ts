import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesOf, DEFAULT_MODEL, MODELS, modelOf } from '../src/models.ts';
import { decodesAtOnce, DEFAULTS, RANGES, settingsOf, threadsFor } from '../src/settings.ts';

test('missing settings are the defaults: Whisper base.en, settling after 0.7 s, Silero at 0.5, a phrase at 0.1, partials at most every 0.3 s, automatic threads', () => {
  assert.deepEqual(DEFAULTS, { model: 'whisper-base-en', settleMs: 700, vadThreshold: 0.5, phraseThreshold: 0.1, partialEveryMs: 300, threads: 0 });
  for (const value of [null, undefined, 'settings', 42, [], {}]) assert.deepEqual(settingsOf(value), DEFAULTS, JSON.stringify(value));
});

test('each value that is missing or not valid falls back to its default, and the others are kept', () => {
  assert.deepEqual(settingsOf({ model: 'parakeet-tdt-0.6b-v2', settleMs: 'slow', vadThreshold: null, partialEveryMs: Number.NaN, threads: 4 }), { ...DEFAULTS, model: 'parakeet-tdt-0.6b-v2', threads: 4 });
  assert.equal(settingsOf({ model: 'whisper-huge' }).model, DEFAULT_MODEL);
  assert.equal(settingsOf({ model: 7 }).model, DEFAULT_MODEL);
  assert.equal(settingsOf({ settleMs: Number.POSITIVE_INFINITY }).settleMs, 700);
  assert.equal(settingsOf({ threads: '8' }).threads, 0);
});

test('each number is kept to its range, and whole where it counts milliseconds or threads', () => {
  assert.deepEqual(settingsOf({ settleMs: 5, vadThreshold: -1, phraseThreshold: 0, partialEveryMs: 0, threads: -3 }), { ...DEFAULTS, settleMs: RANGES.settleMs.min, vadThreshold: RANGES.vadThreshold.min, phraseThreshold: RANGES.phraseThreshold.min, partialEveryMs: RANGES.partialEveryMs.min, threads: 0 });
  assert.deepEqual(settingsOf({ settleMs: 1e9, vadThreshold: 3, partialEveryMs: 1e9, threads: 1000 }), { ...DEFAULTS, settleMs: RANGES.settleMs.max, vadThreshold: RANGES.vadThreshold.max, partialEveryMs: RANGES.partialEveryMs.max, threads: RANGES.threads.max });
  assert.deepEqual(settingsOf({ settleMs: 812.6, vadThreshold: 0.4567, phraseThreshold: 0.1549, partialEveryMs: 250.4, threads: 2.6 }), { ...DEFAULTS, settleMs: 813, vadThreshold: 0.46, phraseThreshold: 0.15, partialEveryMs: 250, threads: 3 });
});

test('a model list without the default falls back to its first model', () => {
  const only = [modelOf('moonshine-base-en')];
  assert.equal(settingsOf({}, only).model, 'moonshine-base-en');
  assert.equal(settingsOf({ model: 'whisper-base-en' }, only).model, 'moonshine-base-en');
});

test('automatic threads are all cores but one, from 1 to 8; a number asked for is taken as it is', () => {
  assert.equal(threadsFor(0, 1), 1);
  assert.equal(threadsFor(0, 4), 3);
  assert.equal(threadsFor(0, 24), 8);
  assert.equal(threadsFor(5, 2), 5);
});

test('as many are decoded at once as the cores beyond the threads allow, and one where there are none', () => {
  assert.deepEqual([[1, 1], [3, 4], [7, 8], [8, 10], [8, 11], [8, 24], [5, 2], [4, 4]].map(([threads, cores]) => decodesAtOnce(threads ?? 0, cores ?? 0)), [1, 2, 2, 2, 3, 3, 1, 1]);
});

test('every model is pinned: a Hugging Face URL at a fixed revision, a size and a SHA-256 for each file, and its recipe names only its own files', () => {
  assert.deepEqual(MODELS.map((model) => model.id), ['whisper-base-en', 'whisper-small-en', 'whisper-distil-large-v3', 'moonshine-base-en', 'parakeet-tdt-0.6b-v2']);
  assert.equal(new Set(MODELS.map((model) => model.id)).size, MODELS.length);
  for (const model of MODELS) {
    const names = new Set(model.files.map((file) => file.name));
    for (const file of model.files) {
      assert.match(file.url, /^https:\/\/huggingface\.co\/csukuangfj\/sherpa-onnx-[\w.-]+\/resolve\/[0-9a-f]{40}\//, file.url);
      assert.ok(file.url.endsWith(`/${file.name}`), file.url);
      assert.match(file.sha256, /^[0-9a-f]{64}$/);
      assert.ok(Number.isInteger(file.bytes) && file.bytes > 0);
    }
    const { kind, ...named } = model.recipe;
    assert.ok(kind.length > 0);
    for (const name of Object.values(named)) assert.ok(names.has(name), `${model.id} names ${name}`);
    assert.ok(model.about.length > 0 && model.title.length > 0);
  }
  assert.equal(Math.round(bytesOf(modelOf('whisper-base-en')) / 1e6), 161);
  assert.equal(Math.round(bytesOf(modelOf('whisper-distil-large-v3')) / 1e6), 984);
});
