import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { SpeechTranscriberEvent, SpeechTranscriberImplementation, SpeechTranscriberStream } from '../../application';
import { whisper } from '../src/transcriber.ts';
import { contextOf, eventually, harness, type Harness, pcm, remoteOf } from './harness.ts';

const FILES = ['distil-large-v3-encoder.int8.onnx', 'distil-large-v3-decoder.int8.onnx', 'distil-large-v3-tokens.txt', 'silero_vad.onnx'].map((name) => remoteOf(name, `the contents of ${name}`));

function served(h: Harness): void {
  for (const { remote, bytes } of FILES) h.served.set(remote.url, bytes);
}

async function ready(h: Harness): Promise<SpeechTranscriberImplementation> {
  served(h);
  return whisper(contextOf(h), h.machine, FILES.map(({ remote }) => remote));
}

async function opened(engine: SpeechTranscriberImplementation, events: SpeechTranscriberEvent[], language = 'en-US'): Promise<SpeechTranscriberStream> {
  let probed = await engine.probe();
  for (const deadline = Date.now() + 3000; !('ready' in probed && probed.ready); probed = await engine.probe()) {
    assert.ok(Date.now() < deadline, `Whisper never became ready: ${JSON.stringify(probed)}`);
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
  const stream = await engine.open({ language, publish: async (event) => { events.push(event); return { ok: true, value: undefined }; }, fail: (failure) => { throw new Error(`failed: ${failure.message}`); } });
  assert.ok('write' in stream, `expected a stream, got ${JSON.stringify(stream)}`);
  return stream;
}

async function say(stream: SpeechTranscriberStream, ...parts: [number, number][]): Promise<void> {
  for (const [ms, loudness] of parts) {
    for (let done = 0; done < ms; done += 100) {
      assert.equal(await stream.write(pcm(100, loudness)), undefined);
      await new Promise((resolve) => { setTimeout(resolve, 2); });
    }
  }
}

test('Whisper downloads its model to the engine\'s directory and loads it from there, in English, with Silero beside it', async () => {
  const h = harness();
  const engine = await ready(h);
  const events: SpeechTranscriberEvent[] = [];
  await opened(engine, events);
  const config = h.sherpa.recognizerConfigs[0] as { modelConfig: { whisper: { encoder: string; language: string }; tokens: string } };
  assert.equal(config.modelConfig.whisper.encoder, join(h.directories.placed, 'distil-large-v3-encoder.int8.onnx'));
  assert.equal(config.modelConfig.whisper.language, 'en');
  assert.equal(config.modelConfig.tokens, join(h.directories.placed, 'distil-large-v3-tokens.txt'));
  assert.equal((h.sherpa.vadConfigs[0] as { sileroVad: { model: string } }).sileroVad.model, join(h.directories.placed, 'silero_vad.onnx'));
  assert.deepEqual(await engine.probe(), { ready: true });
});

test('what is said is published as it is heard: speech-started, a partial, speech-ended and its final, timed in the stream\'s audio', async () => {
  const h = harness();
  const events: SpeechTranscriberEvent[] = [];
  const stream = await opened(await ready(h), events);
  assert.equal(stream.sampleRate, 16000);
  assert.equal(stream.judgesTurns, false);
  await say(stream, [1000, 0], [2000, 0.5], [1000, 0]);
  assert.equal(await stream.end(), undefined);
  const kinds = events.map((event) => event.kind);
  assert.deepEqual(kinds.filter((kind) => kind !== 'partial'), ['speech-started', 'speech-ended', 'final']);
  assert.ok(kinds.indexOf('partial') > 0 && kinds.indexOf('partial') < kinds.indexOf('final'), kinds.join());
  const started = events[0] as { atMs: number };
  assert.ok(started.atMs >= 900 && started.atMs <= 1100, `started at ${started.atMs}`);
  const final = events.find((event) => event.kind === 'final') as Extract<SpeechTranscriberEvent, { kind: 'final' }>;
  assert.equal(final.utteranceId, 'u1');
  assert.ok(final.startMs >= 950 && final.startMs <= 1050 && final.endMs >= 2950 && final.endMs <= 3050, JSON.stringify(final));
  assert.equal(final.text, `heard ${final.endMs - final.startMs} ms`);
  assert.equal((events.find((event) => event.kind === 'partial') as { utteranceId: string }).utteranceId, 'u1');
});

test('two things said apart are two utterances, silence is nothing, and what Whisper makes of noise is no final', async () => {
  const h = harness();
  const events: SpeechTranscriberEvent[] = [];
  const stream = await opened(await ready(h), events);
  await say(stream, [2000, 0]);
  assert.equal(events.length, 0);
  await say(stream, [600, 0.5], [800, 0], [600, 0.5], [800, 0]);
  await stream.end();
  assert.deepEqual(events.filter((event) => event.kind === 'final').map((event) => (event as { utteranceId: string }).utteranceId), ['u1', 'u2']);
  const noisy = harness();
  noisy.sherpa.heardAs = () => ' [Music] ';
  const heard: SpeechTranscriberEvent[] = [];
  const third = await opened(await ready(noisy), heard);
  await say(third, [600, 0.5], [800, 0]);
  await third.end();
  assert.deepEqual(heard.map((event) => event.kind), ['speech-started', 'speech-ended']);
});

test('flush settles what is being said at once, and cancel publishes nothing more', async () => {
  const h = harness();
  const events: SpeechTranscriberEvent[] = [];
  const stream = await opened(await ready(h), events);
  await say(stream, [500, 0], [1000, 0.5]);
  assert.equal(await stream.flush(), undefined);
  assert.deepEqual(events.map((event) => event.kind).filter((kind) => kind !== 'partial'), ['speech-started', 'speech-ended', 'final']);
  const cancelled: SpeechTranscriberEvent[] = [];
  const other = await opened(await ready(harness()), cancelled);
  await say(other, [600, 0.5], [600, 0]);
  const before = cancelled.length;
  assert.equal(await other.cancel(), undefined);
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(cancelled.some((event) => event.kind === 'final'), false);
  assert.ok(cancelled.length <= before + 1);
});

test('another language is refused, naming the field, and until Whisper is ready it answers Unavailable saying why', async () => {
  const h = harness();
  const engine = await ready(h);
  assert.deepEqual(await engine.open({ language: 'fr-FR', publish: async () => ({ ok: true, value: undefined }), fail: () => undefined }), { ok: false, message: 'Whisper distil-large-v3 hears English alone, not fr-FR', retriable: false, field: 'language' });

  const offline = harness();
  const waiting = whisper(contextOf(offline), offline.machine, FILES.map(({ remote }) => remote));
  await eventually('the download is tried', () => offline.fetched.length > 0);
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  const reason = 'Getting Whisper ready on this worker did not finish: models.test answered 404 for distil-large-v3-encoder.int8.onnx. It is tried again in 1 min.';
  assert.deepEqual(await waiting.probe(), { ready: false, reason });
  assert.deepEqual(await waiting.open({ language: 'en', publish: async () => ({ ok: true, value: undefined }), fail: () => undefined }), { ok: false, unavailable: true, message: reason });
  await waiting.dispose?.();

  const bare = harness({ installed: false });
  const unInstalled = whisper(contextOf(bare), bare.machine, FILES.map(({ remote }) => remote));
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.deepEqual(await unInstalled.probe(), { ready: false, reason: 'Getting Whisper ready on this worker did not finish: npm is not on this worker, and the speech runtime is installed with it. It is tried again in 1 min.' });
});
