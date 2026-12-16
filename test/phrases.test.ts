import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { floatOf } from '../src/pcm.ts';
import { Gate } from '../src/phrases/gate.ts';
import { PhraseListener } from '../src/phrases/listener.ts';
import { phrasesOf } from '../src/phrases/asked.ts';
import { PhraseModel } from '../src/phrases/model.ts';
import { cutOf, piecesOf } from '../src/phrases/pieces.ts';
import { FakeVad, fakePhraseFiles, harness, type Harness, pcm, PHRASE, PIECES } from './harness.ts';

const { files: FILES, served: SERVED } = fakePhraseFiles(PIECES);

function modelIn(h: Harness, files = FILES, served = SERVED, notes: string[] = []): PhraseModel {
  for (const { remote, bytes } of served) h.served.set(remote.url, bytes);
  return new PhraseModel(h.machine, h.directories.placed, (detail) => { notes.push(detail); }, files);
}

async function listening(h = harness()): Promise<PhraseListener> {
  const ready = await modelIn(h).spotter(h.sherpa, ['hey frontier'], 0.1);
  assert.ok(ready.ok, JSON.stringify(ready));
  return new PhraseListener(new FakeVad(), ready.spotter);
}

const windows = (ms: number, loudness: number): Float32Array[] => {
  const samples = floatOf(pcm(ms, loudness));
  return Array.from({ length: Math.floor(samples.length / 512) }, (_, index) => samples.slice(index * 512, (index + 1) * 512));
};
const toneOf = (hz: number, ms: number, loudness: number): Float32Array[] => {
  const samples = Float32Array.from({ length: 16 * ms }, (_, n) => Math.sin((2 * Math.PI * hz * n) / 16000) * loudness);
  return Array.from({ length: Math.floor(samples.length / 512) }, (_, index) => samples.slice(index * 512, (index + 1) * 512));
};

test('a phrase is cut into the pieces that score best together, as the model was trained', () => {
  const pieces = piecesOf(SERVED[4]?.bytes ?? new Uint8Array());
  assert.equal(pieces.size, Object.keys(PIECES).length);
  assert.ok(Math.abs((pieces.get('▁FR') ?? 0) + 7.2) < 1e-5);
  assert.deepEqual(cutOf('hey  Frontier', pieces), ['▁HEY', '▁FR', 'ON', 'T', 'I', 'ER']);
  assert.equal(cutOf('hey zoe', pieces), null, 'a letter the model has no piece for');
  assert.equal(cutOf(' ', pieces), null);
});

test('phrases are English words, in any case and spacing, and what cannot be one is refused saying so', () => {
  assert.deepEqual(phrasesOf([' Hey   Frontier', 'hey frontier', 'what’s up']), { ok: true, phrases: ['hey frontier', "what's up"] });
  for (const given of [undefined, 'hey frontier', [], Array(9).fill('hey frontier')]) assert.match((phrasesOf(given) as { reason: string }).reason, /^phrases is a list of 1 to 8 phrases$/);
  for (const given of ['', 'route 66', 'ça va', 'hey, you', 4, 'a'.repeat(61)]) assert.match((phrasesOf([given]) as { reason: string }).reason, /^a phrase is English words/);
});

test('the gate stays shut in a steady room, opens to what is louder than it, and takes a new hum as the room within ten seconds', () => {
  const gate = new Gate(16000, 512);
  for (const each of toneOf(1000, 3000, 0.01)) gate.hear(each);
  assert.ok(toneOf(1000, 5000, 0.01).every((each) => !gate.hear(each)), 'the room as it is');
  assert.ok(toneOf(1000, 300, 0.05).some((each) => gate.hear(each)), 'something said');
  assert.ok(toneOf(1000, 900, 0.01).every((each) => gate.hear(each)), 'and the pause after it');
  for (const each of toneOf(1000, 9500, 0.05)) gate.hear(each);
  assert.ok(toneOf(1000, 2000, 0.05).every((each) => !gate.hear(each)), 'a fan that was turned on');
});

test('a hum below a voice, a microphone\'s silence and its offset open nothing', () => {
  const gate = new Gate(16000, 512);
  for (const each of toneOf(1000, 3000, 0.002)) gate.hear(each);
  assert.ok(toneOf(50, 3000, 0.008).every((each) => !gate.hear(each)), 'a hum four times as loud');
  const silent = new Gate(16000, 512);
  for (const each of toneOf(1000, 3000, 0)) silent.hear(each);
  assert.ok(toneOf(1000, 3000, 0.0003).every((each) => !silent.hear(each)), 'nothing, then next to nothing');
  const offset = Array.from({ length: 200 }, () => new Float32Array(512).fill(0.5));
  for (const each of offset.slice(0, 60)) silent.hear(each);
  assert.ok(offset.every((each) => !silent.hear(each)));
});

test('a quiet room costs no model anything, a noise the voice detector alone, and a voice the keyword model', async () => {
  const listener = await listening();
  const hear = (parts: Float32Array[]): void => { for (const each of parts) assert.equal(listener.hear(each), null); };
  hear(windows(3000, 0.004));
  const first = { ...listener.work };
  assert.ok(first.voiced <= 75, `the first second or so, until the room is known: ${first.voiced}`);
  hear(windows(20_000, 0.004));
  assert.equal(listener.work.voiced, first.voiced, 'the room');
  assert.equal(listener.work.spotted, 0);
  hear(windows(500, 0.03));
  hear(windows(5000, 0.004));
  assert.ok(listener.work.voiced > first.voiced, 'a door');
  assert.equal(listener.work.spotted, 0);
  hear(windows(500, 0.5));
  hear(windows(10_000, 0.004));
  const { windows: all, voiced, spotted } = listener.work;
  assert.ok(spotted >= 40 && spotted <= 80, `what was said, with what came just before and after: ${spotted}`);
  assert.ok(all > 1200 && voiced < 250, `${voiced} of ${all}`);
});

test('the phrase is heard among other talk, however the audio is cut, and what was said after it is handed on', async () => {
  for (const size of [512, 1600, 777]) {
    const listener = await listening();
    const parts = [pcm(4000, 0.001), pcm(700, 0.5), pcm(600, PHRASE), pcm(2000, 0.6)].map(floatOf);
    const samples = Float32Array.from(parts.flatMap((part) => [...part]));
    let found: ReturnType<PhraseListener['hear']> = null;
    let at = 0;
    for (; found === null && at < samples.length; at += size) found = listener.hear(samples.subarray(at, at + size));
    assert.ok(found, 'the phrase was heard');
    assert.equal(found.phrase, 'hey frontier');
    assert.ok(Math.abs(found.at - 5.3 * 16000) <= 1024, `it was over at 5.3 s, not ${found.at / 16000}`);
    const given = Math.min(at, samples.length);
    assert.deepEqual([...found.after], [...samples.subarray(found.at, given)], 'all that came since, and nothing twice');
  }
});

test('the voice detector starts afresh in front of a television, as it keeps all it hears of one voice', async () => {
  const vad = new FakeVad();
  let resets = 0;
  vad.reset = () => { resets += 1; };
  const h = harness();
  const ready = await modelIn(h).spotter(h.sherpa, ['hey frontier'], 0.1);
  assert.ok(ready.ok);
  const listener = new PhraseListener(vad, ready.spotter);
  for (const each of windows(1000, 0.001)) listener.hear(each);
  for (let second = 0; second < 65; second += 1) for (const each of windows(1000, second % 2 === 0 ? 0.5 : 0.9)) listener.hear(each);
  assert.equal(resets, 2);
});

test('the keyword model is downloaded once, when a phrase is first waited for, and is given each phrase as its pieces', async () => {
  const h = harness();
  const notes: string[] = [];
  const model = modelIn(h, FILES, SERVED, notes);
  const [first, second] = await Promise.all([model.spotter(h.sherpa, ['hey frontier', 'go frontier'], 0.1), model.spotter(h.sherpa, ['hey frontier', 'go frontier'], 0.1)]);
  assert.ok(first.ok && second.ok);
  assert.equal(first.spotter, second.spotter, 'the same phrases share what hears them');
  assert.equal(h.sherpa.spotterConfigs.length, 1);
  const config = h.sherpa.spotterConfigs[0] as { keywordsFile: string; keywordsThreshold: number; modelConfig: { transducer: { encoder: string }; numThreads: number } };
  assert.equal(config.modelConfig.transducer.encoder, join(h.directories.placed, 'phrases', 'encoder.onnx'));
  assert.equal(config.modelConfig.numThreads, 1);
  assert.equal(config.keywordsThreshold, 0.1);
  assert.equal(readFileSync(config.keywordsFile, 'utf8'), '▁HEY ▁FR ON T I ER #0.1 @hey_frontier\n▁GO ▁FR ON T I ER #0.1 @go_frontier\n');
  assert.equal(h.fetched.length, 5);
  assert.equal(notes.length, 1);
  assert.ok((await model.spotter(h.sherpa, ['frontier', 'hey frontier'], 0.2)).ok);
  assert.equal(readFileSync(config.keywordsFile, 'utf8'), '▁FR ON T I ER #0.4 @frontier\n▁HEY ▁FR ON T I ER #0.2 @hey_frontier\n', 'one word alone must be heard more surely');
  assert.equal(h.sherpa.spotterConfigs.length, 2, 'other phrases or another sensitivity, another spotter');
  assert.equal(h.fetched.length, 5);
});

test('a phrase the model cannot hear, or would hear in everything, is refused before the model is given it', async () => {
  const h = harness();
  const { files, served } = fakePhraseFiles(PIECES, ['Q']);
  const model = modelIn(h, files, served);
  assert.deepEqual(await model.spotter(h.sherpa, ['hey zoe'], 0.1), { ok: false, phrase: true, reason: '“hey zoe” has sounds the keyword model does not know' });
  assert.deepEqual(await model.spotter(h.sherpa, ['hey q frontier'], 0.1), { ok: false, phrase: true, reason: '“hey q frontier” has sounds the keyword model does not know' }, 'a piece its vocabulary lacks ends the process');
  assert.deepEqual(await model.spotter(h.sherpa, ['hey'], 0.1), { ok: false, phrase: true, reason: '“hey” is too short to tell from other talk: use two words or more' });
  assert.equal(h.sherpa.spotterConfigs.length, 0);
});

test('a download that fails says why, and the next wait tries again', async () => {
  const h = harness();
  const model = modelIn(h, FILES, SERVED.slice(1));
  assert.deepEqual(await model.spotter(h.sherpa, ['hey frontier'], 0.1), { ok: false, reason: 'The keyword model could not be downloaded: models.test answered 404 for encoder.onnx' });
  h.served.set(FILES.encoder.url, SERVED[0]?.bytes ?? new Uint8Array());
  assert.ok((await model.spotter(h.sherpa, ['hey frontier'], 0.1)).ok);
});
