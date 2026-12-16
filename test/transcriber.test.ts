import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SpeechTranscriberEvent, SpeechTranscriberImplementation, SpeechTranscriberStream } from '../../application';
import type { ActivityRecord } from '../src/activity.ts';
import { MODELS } from '../src/models.ts';
import { SETTINGS_KEY } from '../src/settings.ts';
import { PhraseModel } from '../src/phrases/model.ts';
import { type PhraseStream, transcriber, type Waited } from '../src/transcriber.ts';
import { contextOf, eventually, FAKE_SILERO, fakeModel, fakePhraseFiles, harness, type Harness, pcm, PHRASE, PIECES } from './harness.ts';

const WHISPER = fakeModel('whisper', 'Whisper');
const OTHER = fakeModel('other', 'Other model');
const MODELS_HERE = [WHISPER.model, OTHER.model];

function served(h: Harness): void {
  for (const { remote, bytes } of [...WHISPER.served, ...OTHER.served]) h.served.set(remote.url, bytes);
}

async function ready(h: Harness): Promise<SpeechTranscriberImplementation> {
  served(h);
  return transcriber(contextOf(h), h.machine, MODELS_HERE, FAKE_SILERO.remote);
}

async function readied(engine: SpeechTranscriberImplementation): Promise<void> {
  let probed = await engine.probe();
  for (const deadline = Date.now() + 3000; !('ready' in probed && probed.ready); probed = await engine.probe()) {
    assert.ok(Date.now() < deadline, `the engine never became ready: ${JSON.stringify(probed)}`);
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
}

async function opened(engine: SpeechTranscriberImplementation, events: SpeechTranscriberEvent[], language = 'en-US'): Promise<SpeechTranscriberStream> {
  await readied(engine);
  const stream = await engine.open({ id: 'heard-1', language, publish: async (event) => { events.push(event); return { ok: true, value: undefined }; }, fail: (failure) => { throw new Error(`failed: ${failure.message}`); } });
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

const activityIn = (h: Harness): ActivityRecord | undefined => h.store.values.get('activity/worker-1') as ActivityRecord | undefined;
const decodingIn = (h: Harness): ActivityRecord | undefined => h.store.values.get('decoding/worker-1') as ActivityRecord | undefined;

test('the model the settings name is downloaded to a directory of its own and loaded from there, in English, with Silero beside it', async () => {
  const h = harness();
  h.store.values.set(SETTINGS_KEY, { model: 'other', settleMs: 900, vadThreshold: 0.4, threads: 3 });
  const engine = await ready(h);
  await opened(engine, []);
  const config = h.sherpa.recognizerConfigs[0] as { modelConfig: { whisper: { encoder: string; language: string }; tokens: string; numThreads: number } };
  assert.equal(config.modelConfig.whisper.encoder, join(h.directories.placed, 'other', 'other-encoder.onnx'));
  assert.equal(config.modelConfig.whisper.language, 'en');
  assert.equal(config.modelConfig.tokens, join(h.directories.placed, 'other', 'other-tokens.txt'));
  assert.equal(config.modelConfig.numThreads, 3);
  const vad = (h.sherpa.vadConfigs[0] as { sileroVad: { model: string; minSilenceDuration: number; threshold: number } }).sileroVad;
  assert.equal(vad.model, join(h.directories.placed, 'silero_vad.onnx'));
  assert.equal(vad.minSilenceDuration, 0.9);
  assert.equal(vad.threshold, 0.4);
  assert.deepEqual(await engine.probe(), { ready: true });
  assert.equal(h.fetched.some(({ url }) => url.includes('whisper')), false, 'the model not chosen is never downloaded');
  await engine.dispose?.();
});

test('with no settings it runs the default, Whisper base.en, settling after 0.7 s on all cores but one', async () => {
  const h = harness();
  const encoder = MODELS.find((model) => model.id === 'whisper-base-en')?.files[0];
  assert.ok(encoder);
  h.served.set(encoder.url, new Uint8Array(encoder.bytes));
  const engine = transcriber(contextOf(h), h.machine, MODELS, FAKE_SILERO.remote);
  await eventually('the download is tried', () => h.fetched.some(({ url }) => url === encoder.url));
  let reason = '';
  for (const deadline = Date.now() + 3000; !/did not finish/.test(reason); reason = ((await engine.probe()) as { reason?: string }).reason ?? '') {
    assert.ok(Date.now() < deadline, `the download was never checked: ${reason}`);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  assert.match(reason, /^Getting Whisper base\.en ready on this worker did not finish: base\.en-encoder\.int8\.onnx arrived damaged\./);
  await engine.dispose?.();
  const loaded = harness();
  await opened(await ready(loaded), []);
  assert.equal((loaded.sherpa.recognizerConfigs[0] as { modelConfig: { numThreads: number } }).modelConfig.numThreads, 3, 'four cores give three threads');
  assert.equal((loaded.sherpa.vadConfigs[0] as { sileroVad: { minSilenceDuration: number; threshold: number } }).sileroVad.minSilenceDuration, 0.7);
});

test('what is said is published as it is heard: speech-started, a partial, its final and speech-ended, timed in the stream\'s audio', async () => {
  const h = harness();
  const events: SpeechTranscriberEvent[] = [];
  const stream = await opened(await ready(h), events);
  assert.equal(stream.sampleRate, 16000);
  assert.equal(stream.judgesTurns, false);
  await say(stream, [1000, 0], [2000, 0.5], [1000, 0]);
  assert.equal(await stream.end(), undefined);
  const kinds = events.map((event) => event.kind);
  assert.deepEqual(kinds.filter((kind) => kind !== 'partial'), ['speech-started', 'final', 'speech-ended']);
  assert.ok(kinds.indexOf('partial') > 0 && kinds.indexOf('partial') < kinds.indexOf('final'), kinds.join());
  const started = events[0] as { atMs: number };
  assert.ok(started.atMs >= 900 && started.atMs <= 1100, `started at ${started.atMs}`);
  const final = events.find((event) => event.kind === 'final') as Extract<SpeechTranscriberEvent, { kind: 'final' }>;
  assert.equal(final.utteranceId, 'u1');
  assert.ok(final.startMs >= 950 && final.startMs <= 1050 && final.endMs >= 2950 && final.endMs <= 3050, JSON.stringify(final));
  assert.equal(final.text, `heard ${final.endMs - final.startMs + 400} ms`, 'with the 0.4 s before it');
  assert.equal((events.find((event) => event.kind === 'partial') as { utteranceId: string }).utteranceId, 'u1');
  assert.ok((h.sherpa.decoded[0] ?? 0) >= 16000, `the first partial decodes a second of the utterance, not ${h.sherpa.decoded[0]} samples`);
});

test('a final is of what was said and the 0.4 s before it, though never of what the final before it held', async () => {
  const h = harness();
  const events: SpeechTranscriberEvent[] = [];
  const stream = await opened(await ready(h), events);
  await say(stream, [200, 0], [1000, 0.5], [600, 0], [1000, 0.5], [800, 0]);
  await stream.end();
  const finals = events.filter((event) => event.kind === 'final');
  const [first, second] = finals;
  assert.ok(first && second && finals.length === 2, JSON.stringify(events));
  const lengthOf = (final: typeof first): number => Number(/\d+/.exec(final.text)?.[0]);
  assert.ok(Math.abs(lengthOf(first) - first.endMs) <= 1, `all there was before it, ${first.endMs} ms, not ${first.text}`);
  assert.equal(lengthOf(second), second.endMs - second.startMs + Math.min(400, second.startMs - first.endMs));
});

test('partials come no more often than the settings say', async () => {
  const counted = async (partialEveryMs: number): Promise<number> => {
    const h = harness();
    h.store.values.set(SETTINGS_KEY, { partialEveryMs });
    const events: SpeechTranscriberEvent[] = [];
    const stream = await opened(await ready(h), events);
    await say(stream, [300, 0], [3000, 0.5], [800, 0]);
    await stream.end();
    return events.filter((event) => event.kind === 'partial').length;
  };
  const often = await counted(100);
  const seldom = await counted(2000);
  assert.ok(seldom >= 1 && seldom <= 2, `every 2 s gave ${seldom} partials`);
  assert.ok(often > seldom * 3, `every 100 ms gave ${often}, every 2 s ${seldom}`);
});

test('the first partial of each utterance comes after a second of it, however seldom the next may come and however long the last decode took', async () => {
  const h = harness();
  h.sherpa.decodeMs = 60;
  h.store.values.set(SETTINGS_KEY, { partialEveryMs: 5000 });
  const events: SpeechTranscriberEvent[] = [];
  const stream = await opened(await ready(h), events);
  const partials = (): string[] => events.flatMap((event) => (event.kind === 'partial' ? [event.utteranceId] : []));
  const finals = (): number => events.filter((event) => event.kind === 'final').length;
  await say(stream, [1400, 0.5]);
  await eventually('the first words of the first', () => partials().length === 1);
  await say(stream, [800, 0]);
  await eventually('the first to be settled', () => finals() === 1);
  await say(stream, [1400, 0.5]);
  await eventually('the first words of the second', () => partials().length === 2);
  await say(stream, [800, 0]);
  await stream.end();
  assert.deepEqual(partials(), ['u1', 'u2']);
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
  const heardAs = async (text: string): Promise<string[]> => {
    const noisy = harness();
    noisy.sherpa.heardAs = () => text;
    const heard: SpeechTranscriberEvent[] = [];
    const third = await opened(await ready(noisy), heard);
    await say(third, [600, 0.5], [800, 0]);
    await third.end();
    return heard.map((event) => (event.kind === 'final' ? event.text : event.kind));
  };
  for (const sound of [' [Music] ', '(wind blowing)', '*sigh*', '(beep', '*sigh* (sigh', '♪ la la ♪', ' . ', '']) assert.deepEqual(await heardAs(sound), ['speech-started', 'speech-ended'], sound);
  for (const words of ['*sigh* All right.', 'Call it (the one with two', '* Fix the test', '42']) assert.deepEqual(await heardAs(words), ['speech-started', words, 'speech-ended'], words);
});

test('speech has ended once its words are published, and only once when the person speaks again before they are', async () => {
  const h = harness();
  h.sherpa.decodeMs = 150;
  h.store.values.set(SETTINGS_KEY, { partialEveryMs: 2000 });
  const events: SpeechTranscriberEvent[] = [];
  const stream = await opened(await ready(h), events);
  await say(stream, [600, 0.5], [800, 0]);
  assert.deepEqual(events.map((event) => event.kind), ['speech-started'], 'nothing says speech ended while its words are still decoding');
  await say(stream, [600, 0.5]);
  await eventually('the first words', () => events.some((event) => event.kind === 'final'));
  await say(stream, [800, 0]);
  await stream.end();
  const last = events.at(-1) as { kind: string; atMs: number };
  assert.deepEqual(events.map((event) => event.kind).filter((kind) => kind !== 'partial'), ['speech-started', 'speech-started', 'final', 'final', 'speech-ended']);
  assert.ok(last.atMs > 1900 && last.atMs < 2100, `ended at ${last.atMs}`);
});

test('flush settles what is being said at once, and cancel publishes nothing more', async () => {
  const h = harness();
  const events: SpeechTranscriberEvent[] = [];
  const stream = await opened(await ready(h), events);
  await say(stream, [500, 0], [1000, 0.5]);
  assert.equal(await stream.flush(), undefined);
  assert.deepEqual(events.map((event) => event.kind).filter((kind) => kind !== 'partial'), ['speech-started', 'final', 'speech-ended']);
  const cancelled: SpeechTranscriberEvent[] = [];
  const other = await opened(await ready(harness()), cancelled);
  await say(other, [600, 0.5], [600, 0]);
  const before = cancelled.length;
  assert.equal(await other.cancel(), undefined);
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(cancelled.some((event) => event.kind === 'final'), false);
  assert.ok(cancelled.length <= before + 1);
});

test('another language is refused, naming the field, and until the model is ready it answers Unavailable saying why', async () => {
  const h = harness();
  const engine = await ready(h);
  assert.deepEqual(await engine.open({ id: 'heard-1', language: 'fr-FR', publish: async () => ({ ok: true, value: undefined }), fail: () => undefined }), { ok: false, message: 'Whisper hears English alone, not fr-FR', retriable: false, field: 'language' });
  await engine.dispose?.();

  const offline = harness();
  const waiting = transcriber(contextOf(offline), offline.machine, MODELS_HERE, FAKE_SILERO.remote);
  await eventually('the download is tried', () => offline.fetched.some(({ url }) => url.includes('whisper')));
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  const reason = 'Getting Whisper ready on this worker did not finish: models.test answered 404 for whisper-encoder.onnx. It is tried again in 1 min.';
  assert.deepEqual(await waiting.probe(), { ready: false, reason });
  assert.deepEqual(await waiting.open({ id: 'heard-1', language: 'en', publish: async () => ({ ok: true, value: undefined }), fail: () => undefined }), { ok: false, unavailable: true, message: reason });
  await eventually('the failure is in the activity', () => activityIn(offline)?.events.some((event) => event.kind === 'failed'));
  await waiting.dispose?.();

  const bare = harness({ installed: false });
  const unInstalled = transcriber(contextOf(bare), bare.machine, MODELS_HERE, FAKE_SILERO.remote);
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.deepEqual(await unInstalled.probe(), { ready: false, reason: 'Getting Whisper ready on this worker did not finish: npm is not on this worker, and the speech runtime is installed with it. It is tried again in 1 min.' });
  await unInstalled.dispose?.();
});

test('choosing another model prepares it, saying so, while a live transcription goes on, then frees the old one\'s files once it is ready', async () => {
  const h = harness();
  const engine = await ready(h);
  const events: SpeechTranscriberEvent[] = [];
  const stream = await opened(engine, events);
  assert.ok(existsSync(join(h.directories.placed, 'whisper', 'whisper-encoder.onnx')));
  h.served.delete(OTHER.served[0]!.remote.url);
  await h.store.putJson({ key: SETTINGS_KEY, value: { model: 'other' } });
  await eventually('the switch is tried', () => h.fetched.some(({ url }) => url.includes('other-encoder')));
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  const probed = await engine.probe();
  assert.deepEqual(probed, { ready: false, reason: 'Getting Other model ready on this worker did not finish: models.test answered 404 for other-encoder.onnx. It is tried again in 1 min.' });
  assert.deepEqual(await engine.open({ id: 'heard-1', language: 'en', publish: async () => ({ ok: true, value: undefined }), fail: () => undefined }), { ok: false, unavailable: true, message: (probed as { reason: string }).reason });
  assert.ok(existsSync(join(h.directories.placed, 'whisper', 'whisper-encoder.onnx')), 'the old model stays until the new one is ready');

  await say(stream, [600, 0.5], [800, 0]);
  await stream.end();
  assert.equal(events.filter((event) => event.kind === 'final').length, 1, 'the open stream finishes with the model it opened with');

  h.served.set(OTHER.served[0]!.remote.url, OTHER.served[0]!.bytes);
  await h.store.putJson({ key: SETTINGS_KEY, value: { model: 'whisper' } });
  await readied(engine);
  await h.store.putJson({ key: SETTINGS_KEY, value: { model: 'other' } });
  await eventually('the other model loads', () => (h.sherpa.recognizerConfigs.at(-1) as { modelConfig: { tokens: string } } | undefined)?.modelConfig.tokens.endsWith('other-tokens.txt'));
  await readied(engine);
  assert.deepEqual(readdirSync(h.directories.placed).sort(), ['other', 'silero_vad.onnx']);
  const said = await eventually('the switch is in the activity', () => {
    const engineWide = activityIn(h)?.events.filter((event) => event.stream === '') ?? [];
    return engineWide.some((event) => event.kind === 'freed' && event.detail.startsWith('Removed whisper ')) && engineWide;
  });
  const kinds = said.map((event) => event.kind);
  assert.ok(kinds.includes('switching') && kinds.includes('settings'), kinds.join());
  assert.deepEqual(said.filter((event) => event.kind === 'freed').map((event) => event.detail), ['Removed other from this worker: 0 MB.', 'Removed whisper from this worker: 0 MB.']);
  assert.equal(said.find((event) => event.kind === 'switching')?.detail, 'From Whisper to Other model.');
  await engine.dispose?.();
  assert.equal(h.store.watching, 0, 'its watches end with it');
});

test('another number of threads loads the model again without downloading it, and another pause applies to the next live transcription', async () => {
  const h = harness();
  const engine = await ready(h);
  await readied(engine);
  const fetchedBefore = h.fetched.length;
  await h.store.putJson({ key: SETTINGS_KEY, value: { threads: 2, settleMs: 1200 } });
  await eventually('the model loads again', () => h.sherpa.recognizerConfigs.length === 2);
  assert.equal((h.sherpa.recognizerConfigs[1] as { modelConfig: { numThreads: number } }).modelConfig.numThreads, 2);
  assert.equal(h.fetched.length, fetchedBefore);
  await opened(engine, []);
  assert.equal((h.sherpa.vadConfigs.at(-1) as { sileroVad: { minSilenceDuration: number } }).sileroVad.minSilenceDuration, 1.2);
  await h.store.putJson({ key: SETTINGS_KEY, value: { threads: 2, settleMs: 1200, partialEveryMs: 1000 } });
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  assert.equal(h.sherpa.recognizerConfigs.length, 2, 'what does not touch the model loads nothing');
  await engine.dispose?.();
});

test('a model an earlier version kept beside Silero is taken into its own directory rather than downloaded again', async () => {
  const h = harness();
  mkdirSync(h.directories.placed, { recursive: true });
  for (const { remote, bytes } of WHISPER.served) writeFileSync(join(h.directories.placed, remote.name), bytes);
  writeFileSync(join(h.directories.placed, FAKE_SILERO.remote.name), FAKE_SILERO.bytes);
  const engine = transcriber(contextOf(h), h.machine, MODELS_HERE, FAKE_SILERO.remote);
  await readied(engine);
  assert.deepEqual(h.fetched, []);
  assert.deepEqual(readdirSync(join(h.directories.placed, 'whisper')).sort(), WHISPER.served.map(({ remote }) => remote.name).sort());
  await engine.dispose?.();
});

test('one log says what happened to what was said, with how long its final took, and the other how its audio arrived and how long each decode took', async () => {
  const h = harness();
  h.sherpa.decodeMs = 30;
  const engine = await ready(h);
  const stream = await opened(engine, []);
  // As a microphone sends it: a tenth of a second at a time, once with a pause.
  let chunks = 0;
  for (const [ms, loudness] of [[400, 0], [1500, 0.5], [800, 0]] as const) {
    for (let done = 0; done < ms; done += 100) {
      chunks += 1;
      await new Promise((resolve) => { setTimeout(resolve, chunks === 8 ? 450 : 100); });
      assert.equal(await stream.write(pcm(100, loudness)), undefined);
    }
  }
  await stream.end();
  await engine.dispose?.();
  const record = activityIn(h);
  const decoding = decodingIn(h);
  assert.ok(record && decoding);
  for (const each of [record, decoding]) {
    assert.equal(each.workerId, 'worker-1');
    assert.equal(each.workerName, 'Laptop');
    assert.equal(each.model, 'Whisper');
  }
  const own = record.events.filter((event) => event.stream === 's1');
  const kinds = own.map((event) => event.kind);
  assert.deepEqual(kinds.filter((kind) => kind !== 'partial' && kind !== 'queued' && kind !== 'skipped'), ['opened', 'speech-started', 'speech-ended', 'final', 'latency', 'ended'], 'no audio and no decode is among them');
  assert.ok(kinds.includes('partial'), kinds.join());
  assert.equal(own[0]?.model, 'Whisper');
  for (const heard of own.filter((event) => event.kind === 'partial' || event.kind === 'final')) assert.match(heard.detail, /^u1: “heard \d+ ms”(, not published, as speech had ended\.)?$/, 'what was heard, and nothing of its decode');
  const steady = decoding.events;
  assert.deepEqual([...new Set(steady.map((event) => `${event.stream} ${event.kind}`))].sort(), ['s1 audio', 's1 decoded']);
  assert.equal(new Set([...own, ...steady].map((event) => event.openedAt)).size, 1, 'each says when its live transcription opened');
  const decoded = steady.filter((event) => event.kind === 'decoded');
  assert.equal(decoded.length, h.sherpa.decoded.length, 'every decode is there');
  const final = decoded.at(-1);
  assert.ok(final && final.ms !== undefined && final.ms >= 25 && final.audioMs !== undefined && final.audioMs > 1000, JSON.stringify(final));
  assert.match(final.detail, /^u1, for its final: \d\.\d\d s of audio in \d+ ms, real-time factor 0\.\d\d\.$/);
  assert.equal(final.model, 'Whisper');
  assert.match(decoded[0]?.detail ?? '', /^u1, for its partial: /);
  const audio = steady.filter((event) => event.kind === 'audio');
  assert.ok(audio.length >= 2 && audio.length <= 4, `${audio.length} audio events for 2.7 s of audio: ${JSON.stringify(audio)}`);
  assert.ok(audio.slice(0, -1).every((event) => (event.ms ?? 0) >= 1000), JSON.stringify(audio));
  assert.ok(audio.some((event) => /longest wait between pieces was (4[5-9]\d|[5-9]\d\d) ms/.test(event.detail) && (event.audioMs ?? 0) / (event.ms ?? 1) < 0.9), JSON.stringify(audio));
  const latency = own.find((event) => event.kind === 'latency');
  assert.ok(latency && (latency.ms ?? 0) >= 25, JSON.stringify(latency));
  const engineWide = record.events.filter((event) => event.stream === '').map((event) => event.kind);
  assert.deepEqual(engineWide.filter((kind) => kind !== 'downloading'), ['preparing', 'downloaded', 'loading', 'ready', 'disposed']);
  const downloading = engineWide.filter((kind) => kind === 'downloading').length;
  assert.ok(downloading >= 1 && downloading <= 10, `a download's progress is noted in at most ten steps, not ${downloading}`);
});

test('decodes that wait their turn are noted, a partial whose speech ended before its turn is skipped, and a cleared log starts again from what comes next while the other keeps what it had', async () => {
  const h = harness();
  h.sherpa.decodeMs = 300;
  const engine = await ready(h);
  const first = await opened(engine, []);
  const second = await opened(engine, []);
  await Promise.all([say(first, [600, 0.5], [800, 0]), say(second, [600, 0.5], [800, 0])]);
  await Promise.all([first.end(), second.end()]);
  await eventually('the activity is written', () => activityIn(h)?.events.filter((event) => event.kind === 'ended').length === 2);
  const queued = activityIn(h)?.events.filter((event) => event.kind === 'queued') ?? [];
  assert.ok(queued.length > 0 && queued.every((event) => /^u\d: its (partial|final) waits for (1 decode|\d+ decodes) ahead of it\.$/.test(event.detail)), JSON.stringify(queued));
  const skipped = activityIn(h)?.events.filter((event) => event.kind === 'skipped') ?? [];
  assert.ok(skipped.length > 0 && skipped.every((event) => /^u\d: its partial was not decoded, as speech ended before its turn\.$/.test(event.detail)), JSON.stringify(activityIn(h)?.events.map((event) => `${event.stream} ${event.kind}`)));
  assert.equal(h.sherpa.decoded.length, activityIn(h)?.events.filter((event) => event.kind === 'partial' || event.kind === 'final').length, 'a skipped partial is never decoded');
  const steady = await eventually('every decode is written', () => {
    const events = decodingIn(h)?.events ?? [];
    return events.filter((event) => event.kind === 'decoded').length === h.sherpa.decoded.length && events;
  });
  await h.store.delete('activity/worker-1');
  const third = await opened(engine, []);
  await third.end();
  await eventually('the activity is written again', () => activityIn(h)?.events.some((event) => event.kind === 'ended'));
  assert.deepEqual([...new Set(activityIn(h)?.events.map((event) => event.stream))], ['s3']);
  assert.deepEqual(decodingIn(h)?.events.slice(0, steady.length), steady);
  await h.store.delete('decoding/worker-1');
  const fourth = await opened(engine, []);
  await say(fourth, [600, 0.5], [800, 0]);
  await fourth.end();
  await engine.dispose?.();
  assert.deepEqual([...new Set(decodingIn(h)?.events.map((event) => event.stream))], ['s4']);
  assert.deepEqual([...new Set(activityIn(h)?.events.map((event) => event.stream))], ['s3', 's4', ''], 'clearing one leaves the other');
});

test('of two people speaking at once, what one has finished saying is decoded before the partial of the other, which is then of all they have said by its turn', async () => {
  const h = harness();
  h.machine.cores = 1;
  h.sherpa.decodeMs = 150;
  const engine = await ready(h);
  const yours: SpeechTranscriberEvent[] = [];
  const first = await opened(engine, []);
  const second = await opened(engine, yours);
  // The first's partial is being decoded when the second asks for one, and the first finishes meanwhile.
  await say(first, [1300, 0.5]);
  await say(second, [1300, 0.5]);
  await say(first, [800, 0]);
  await say(second, [900, 0.5]);
  await eventually('the second has a partial', () => yours.some(({ kind }) => kind === 'partial'));
  await Promise.all([first.end(), second.end()]);
  await engine.dispose?.();
  const decoded = (decodingIn(h)?.events ?? []).filter(({ kind }) => kind === 'decoded').map(({ stream, detail }) => `${stream} ${/partial|final/.exec(detail)?.[0]}`);
  assert.deepEqual(decoded.slice(0, 3), ['s1 partial', 's1 final', 's2 partial']);
  const partial = yours.find((event) => event.kind === 'partial');
  assert.ok(partial?.kind === 'partial' && Number(/\d+/.exec(partial.text)?.[0]) > 1500, JSON.stringify(partial));
});

test('two things one person said are published in the order they were said, though the second is decoded first, with no partial of the second before the final of the first', async () => {
  const h = harness();
  h.machine.cores = 24;
  h.sherpa.decodeMs = 5;
  const engine = await ready(h);
  const events: SpeechTranscriberEvent[] = [];
  const stream = await opened(engine, events);
  h.sherpa.decodeMs = 400;
  await say(stream, [400, 0.5], [800, 0]);
  h.sherpa.decodeMs = 5;
  await say(stream, [1500, 0.5], [800, 0]);
  await stream.end();
  await engine.dispose?.();
  const said = events.filter((event) => event.kind === 'partial' || event.kind === 'final').map((event) => `${event.kind} ${event.utteranceId}`);
  assert.deepEqual(said.filter((each) => each.startsWith('final')), ['final u1', 'final u2']);
  assert.equal(said[0], 'final u1', said.join());
  const decoded = (decodingIn(h)?.events ?? []).filter(({ kind }) => kind === 'decoded').map(({ detail }) => detail.slice(0, 2));
  assert.equal(decoded[0], 'u2', 'the second was decoded while the first still was');
});

test('a decode that fails ends the stream and shows with what happened to speech, not with the decoding', async () => {
  const h = harness();
  h.sherpa.heardAs = () => { throw new Error('the model ran out of memory'); };
  const engine = await ready(h);
  await readied(engine);
  const failures: string[] = [];
  const stream = await engine.open({ id: 'heard-1', language: 'en-US', publish: async () => ({ ok: true, value: undefined }), fail: (failure) => { failures.push(failure.message); } });
  assert.ok('write' in stream);
  await say(stream, [600, 0.5], [800, 0]);
  await stream.end();
  await engine.dispose?.();
  const message = 'Whisper could not transcribe: the model ran out of memory';
  assert.deepEqual(failures, [message]);
  assert.deepEqual(activityIn(h)?.events.filter((event) => event.kind === 'error').map((event) => event.detail), [message]);
  assert.deepEqual(decodingIn(h)?.events.filter((event) => event.kind !== 'audio') ?? [], []);
});

test('settings that cannot be read leave the defaults in use, saying so, and invalid ones are their defaults', async () => {
  const h = harness();
  h.store.failReads = 'the store is offline';
  const engine = await ready(h);
  await readied(engine);
  assert.match((h.sherpa.recognizerConfigs[0] as { modelConfig: { tokens: string } }).modelConfig.tokens, /whisper-tokens\.txt$/);
  await eventually('the failure is in the activity', () => activityIn(h)?.events.some((event) => event.kind === 'error' && event.detail === 'The settings could not be read, so those in use stay: the store is offline'));
  h.store.failReads = null;
  await h.store.putJson({ key: SETTINGS_KEY, value: { model: 'whisper-huge', settleMs: 'long', threads: 99 } });
  await eventually('the threads apply', () => h.sherpa.recognizerConfigs.length === 2);
  assert.equal((h.sherpa.recognizerConfigs[1] as { modelConfig: { numThreads: number; tokens: string } }).modelConfig.numThreads, 32);
  await opened(engine, []);
  assert.equal((h.sherpa.vadConfigs.at(-1) as { sileroVad: { minSilenceDuration: number } }).sileroVad.minSilenceDuration, 0.7);
  await engine.dispose?.();
});

async function phraseStream(h: Harness, events: SpeechTranscriberEvent[]): Promise<{ engine: SpeechTranscriberImplementation; stream: PhraseStream; wait: () => ReturnType<PhraseStream['waitFor']> }> {
  const engine = await ready(h);
  const stream = (await opened(engine, events)) as PhraseStream;
  const { files, served: phraseFiles } = fakePhraseFiles(PIECES);
  for (const { remote, bytes } of phraseFiles) h.served.set(remote.url, bytes);
  const spotted = await new PhraseModel(h.machine, h.directories.placed, () => undefined, files).spotter(h.sherpa, ['hey frontier'], 0.1);
  assert.ok(spotted.ok);
  return { engine, stream, wait: () => stream.waitFor(['hey frontier'], spotted.spotter) };
}

test('while it waits for a phrase nothing is decoded, published or noted, and then what is said after it is transcribed, timed in the stream\'s audio', async () => {
  const h = harness();
  const events: SpeechTranscriberEvent[] = [];
  const { engine, stream, wait } = await phraseStream(h, events);
  const waiting = await wait();
  assert.ok(waiting);
  let waited: Waited | null = null;
  void waiting.ended.then((ended) => { waited = ended; });
  await say(stream, [1500, 0], [3000, 0.5], [2000, 0]);
  assert.deepEqual([events, h.sherpa.decoded, waited], [[], [], null]);
  await say(stream, [600, PHRASE], [1500, 0.5], [1200, 0]);
  await stream.end();
  assert.equal((waited as Waited | null)?.kind, 'heard');
  const { phrase, atMs } = waited as unknown as { phrase: string; atMs: number };
  assert.equal(phrase, 'hey frontier');
  assert.ok(Math.abs(atMs - 7150) <= 70, `heard by ${atMs}`);
  const finals = events.filter((event) => event.kind === 'final');
  assert.equal(finals.length, 1, JSON.stringify(events));
  const [final] = finals;
  assert.ok(final && Math.abs(final.endMs - 8600) <= 80, `said until 8.6 s, not ${final?.endMs}`);
  assert.ok(final.startMs >= atMs, 'of nothing before the phrase was over');
  const ms = Number(/\d+/.exec(final.text)?.[0]);
  assert.ok(ms <= final.endMs - atMs + 5, `${ms} ms were decoded, the phrase not among them`);
  await engine.dispose?.();
  const kinds = [activityIn(h), decodingIn(h)].flatMap((record) => record?.events ?? []).filter((event) => event.stream === 's1').sort((a, b) => a.at - b.at).map((event) => event.kind);
  assert.deepEqual(kinds.slice(0, kinds.indexOf('phrase-heard') + 1), ['opened', 'phrase-waiting', 'phrase-heard']);
});

test('a phrase that two live transcriptions waiting for it both hear wakes the nearest, and the other waits on for the next', async () => {
  const h = harness();
  const { engine, stream: wall, wait } = await phraseStream(h, []);
  const wallWaits = await wait();
  const { files } = fakePhraseFiles(PIECES);
  const spotted = await new PhraseModel(h.machine, h.directories.placed, () => undefined, files).spotter(h.sherpa, ['hey frontier'], 0.1);
  assert.ok(spotted.ok);
  const events: SpeechTranscriberEvent[] = [];
  const laptop = (await opened(engine, events)) as PhraseStream;
  const laptopWaits = await laptop.waitFor(['hey frontier'], spotted.spotter);
  assert.ok(wallWaits && laptopWaits);
  let woken: Waited | null = null;
  void laptopWaits.ended.then((ended) => { woken = ended; });
  await Promise.all([say(wall, [2000, 0], [600, PHRASE], [300, 0]), say(laptop, [2000, 0.02], [600, PHRASE], [300, 0.02])]);
  assert.equal((await wallWaits.ended).kind, 'heard');
  await say(laptop, [2000, 0.02], [1500, 0.5], [1200, 0.02]);
  assert.deepEqual([woken, events], [null, []], 'what the person said to the wall is not for the laptop');
  await say(laptop, [600, PHRASE], [300, 0.02]);
  assert.equal((await laptopWaits.ended).kind, 'heard', 'the next one is, as only it waits');
  await laptop.end();
  await wall.end();
  await engine.dispose?.();
  const elsewhere = [activityIn(h)?.events ?? []].flat().filter((event) => event.kind === 'phrase-elsewhere');
  assert.deepEqual(elsewhere.map(({ stream, detail }) => [stream, detail]), [['s2', '“hey frontier” was heard better by another surface that waits for it, so this one waits on.']]);
});

test('a wait settles what was being said first, and one that is over for any reason but the phrase leaves the stream hearing nothing', async () => {
  const h = harness();
  const events: SpeechTranscriberEvent[] = [];
  const { engine, stream, wait } = await phraseStream(h, events);
  await say(stream, [500, 0], [1500, 0.5]);
  const first = await wait();
  assert.ok(first);
  assert.deepEqual(events.filter((event) => event.kind !== 'partial').map((event) => event.kind), ['speech-started', 'final', 'speech-ended'], 'settled by the time it waits');
  const before = events.length;
  const second = await wait();
  assert.ok(second);
  assert.deepEqual(await first.ended, { kind: 'ended' }, 'a newer wait takes over');
  first.stop();
  await say(stream, [500, 0], [600, PHRASE], [300, 0]);
  assert.equal((await second.ended).kind, 'heard');
  second.stop();
  await say(stream, [300, 0], [1000, 0.5], [1000, 0]);
  await stream.flush();
  assert.equal(events.slice(before).filter((event) => event.kind === 'final').length, 1);
  const third = await wait();
  assert.ok(third);
  const after = events.length;
  third.stop();
  assert.deepEqual(await third.ended, { kind: 'ended' });
  await say(stream, [500, 0], [600, PHRASE], [1500, 0.5], [1000, 0]);
  await stream.flush();
  assert.equal(events.length, after, 'nobody waits, so nobody is transcribed');
  const fourth = await wait();
  assert.ok(fourth);
  await stream.end();
  assert.deepEqual(await fourth.ended, { kind: 'ended' });
  const last = (await opened(engine, [])) as PhraseStream;
  await last.cancel();
  const { files } = fakePhraseFiles(PIECES);
  const spotted = await new PhraseModel(h.machine, h.directories.placed, () => undefined, files).spotter(h.sherpa, ['hey frontier'], 0.1);
  assert.ok(spotted.ok);
  assert.equal(await last.waitFor(['hey frontier'], spotted.spotter), null);
});
