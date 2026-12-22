import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Failure, Methods, Result, SpeechTranscriberEvent, SpeechTranscriberStream, Subscription, Unavailable } from '../../application';
import { STILL_EVERY_MS, UNWANTED_AFTER_MS } from '../src/phrases/serving.ts';
import { ARRIVAL_MS, type Heard, Waiting } from '../src/phrases/waiting.ts';
import { SETTINGS_KEY } from '../src/settings.ts';
import { transcriber } from '../src/transcriber.ts';
import { APPLICATION, contextOf, eventually, FAKE_SILERO, fakeModel, fakePhraseFiles, type Harness, harness, methodsOf, pcm, PHRASE, PIECES, subscriberOf } from './harness.ts';

const WHISPER = fakeModel('whisper-base-en', 'Whisper');
const OTHER = fakeModel('moonshine-base-en', 'Moonshine');
const PHRASES = fakePhraseFiles(PIECES);

interface Room {
  h: Harness;
  stream: SpeechTranscriberStream;
  events: SpeechTranscriberEvent[];
  failures: (Failure | Unavailable)[];
  // Waits as an application does, and what it heard.
  wait: (phrases?: unknown, id?: string) => Promise<{ answer: Result<Subscription>; heard: Heard[] }>;
  // Lets the time pass that the engine waits for, of this many ms.
  pass: (ms: number) => void;
  say: (...parts: [ms: number, loudness: number][]) => Promise<void>;
  close: () => Promise<void>;
}

async function room(change: (h: Harness) => void = () => undefined, id: string | null = 'heard-1'): Promise<Room> {
  const h = harness();
  for (const { remote, bytes } of [...WHISPER.served, ...OTHER.served, ...PHRASES.served]) h.served.set(remote.url, bytes);
  const timers = new Set<{ ms: number; run: () => void }>();
  const { later } = h.machine;
  h.machine.later = (ms, run) => {
    if (ms !== STILL_EVERY_MS) return later(ms, run);
    const timer = { ms, run };
    timers.add(timer);
    return () => void timers.delete(timer);
  };
  change(h);
  const engine = transcriber(contextOf(h), h.machine, [WHISPER.model, OTHER.model], FAKE_SILERO.remote, PHRASES.files);
  for (let probed = await engine.probe(); !('ready' in probed && probed.ready); probed = await engine.probe()) await new Promise((done) => { setTimeout(done, 5); });
  const events: SpeechTranscriberEvent[] = [];
  const failures: (Failure | Unavailable)[] = [];
  const input = { id: id ?? undefined, language: 'en-US', publish: async (event: SpeechTranscriberEvent) => { events.push(event); return { ok: true as const, value: undefined }; }, fail: (failure: Failure | Unavailable) => { failures.push(failure); } };
  const stream = await engine.open(input as Parameters<typeof engine.open>[0]);
  assert.ok('write' in stream, JSON.stringify(stream));
  return {
    h, stream, events, failures,
    wait: async (phrases = ['hey frontier'], of = 'heard-1') => {
      const heard: Heard[] = [];
      return { answer: await h.methods.subscribe<Heard>(APPLICATION, 'wait-for-phrase', { id: of, phrases }, (message) => { heard.push(message); }), heard };
    },
    pass: (ms) => {
      for (const timer of [...timers]) if (timer.ms === ms && timers.delete(timer)) timer.run();
    },
    say: async (...parts) => {
      for (const [ms, loudness] of parts) for (let at = 0; at < ms; at += 100) await stream.write(pcm(Math.min(100, ms - at), loudness));
    },
    close: async () => {
      await stream.cancel();
      await engine.dispose?.();
    },
  };
}
const settled = () => new Promise((done) => { setTimeout(done, 20); });

test('an application waits for a phrase by its live transcription\'s id, hears which and when once it is said, then what is said after it, and can wait again', async () => {
  const { wait, say, events, h, close } = await room();
  for (let time = 0; time < 2; time += 1) {
    const { answer, heard } = await wait();
    assert.ok(answer.ok, JSON.stringify(answer));
    const before = events.length;
    const decoded = h.sherpa.decoded.length;
    await say([1500, 0], [2000, 0.5], [1500, 0]);
    await settled();
    assert.deepEqual([heard, events.length, h.sherpa.decoded.length], [[], before, decoded], 'nothing is heard, published or decoded while it waits');
    await say([600, PHRASE], [1500, 0.5], [1200, 0]);
    await eventually('the phrase', () => heard.length === 1);
    assert.equal(heard[0]?.phrase, 'hey frontier');
    await eventually('what was said after it', () => events.slice(before).some((event) => event.kind === 'final'));
    const final = events.slice(before).find((event) => event.kind === 'final');
    assert.ok(final?.kind === 'final' && final.startMs >= (heard[0]?.atMs ?? 0), 'both are timed in the same audio');
    await settled();
  }
  await close();
});

test('a phrase that cannot be waited for is refused by its field, and the live transcription goes on as it was', async () => {
  const { wait, say, events, failures, close } = await room();
  const refusal = async (phrases: unknown) => {
    const { answer } = await wait(phrases);
    return !answer.ok && 'field' in answer ? answer.field : null;
  };
  assert.deepEqual([await refusal([]), await refusal(['ok 42']), await refusal(['he'])], ['phrases', 'phrases', 'phrases']);
  await say([1200, 0.5], [1200, 0]);
  await eventually('what was said', () => events.some((event) => event.kind === 'final'));
  assert.deepEqual(failures, []);
  await close();
});

test('once its caller has gone it transcribes nothing, and ends soon after unless another waits', async () => {
  const { wait, say, pass, events, failures, close } = await room();
  const first = await wait();
  assert.ok(first.answer.ok);
  first.answer.value.unsubscribe();
  await say([600, PHRASE], [1500, 0.5], [1200, 0]);
  await settled();
  assert.deepEqual([events, first.heard], [[], []]);
  const second = await wait();
  assert.ok(second.answer.ok);
  pass(UNWANTED_AFTER_MS);
  await settled();
  assert.deepEqual(failures, [], 'another waits, so it is wanted');
  second.answer.value.unsubscribe();
  await settled();
  pass(UNWANTED_AFTER_MS);
  assert.deepEqual(failures, [{ ok: false, message: 'Nobody waits for a phrase on this live transcription any more.', retriable: true }]);
  await close();
});

test('a newer wait on the same live transcription takes the place of the one before it', async () => {
  const { wait, say, failures, close } = await room();
  const first = await wait();
  const second = await wait();
  assert.ok(first.answer.ok && second.answer.ok);
  await say([1500, 0], [600, PHRASE], [1200, 0]);
  await eventually('the phrase', () => second.heard.length === 1);
  assert.deepEqual([first.heard, failures], [[], []]);
  await close();
});

test('a host that started again has lost the wait, so the live transcription ends to be opened again, and one only away a moment has not', async () => {
  let host: Methods | null = null;
  const away: Result<never> = { ok: false, unavailable: true, message: 'starting' };
  const { wait, pass, failures, close } = await room((own) => {
    host = own.methods;
    own.methods = { call: async (...input) => (await host?.call(...input)) ?? away, subscribe: async (...input) => (await host?.subscribe(...input)) ?? away } as Methods;
  });
  assert.ok((await wait()).answer.ok);
  const before = host;
  host = null;
  for (let missed = 0; missed < 2; missed += 1) {
    pass(STILL_EVERY_MS);
    await settled();
  }
  host = before;
  pass(STILL_EVERY_MS);
  await settled();
  assert.deepEqual(failures, []);
  host = methodsOf(new Waiting());
  pass(STILL_EVERY_MS);
  await settled();
  assert.deepEqual(failures, [{ ok: false, message: 'The wait for a phrase was lost. Open the live transcription again.', retriable: true }]);
  await close();
});

test('where a lost subscription says so nothing beats: one that waits ends at once to be opened again, and one that does not is served again and can wait after', async () => {
  const lost: ((failure: Failure) => void)[] = [];
  const served: string[] = [];
  let host = new Waiting();
  const dropped: Failure = { ok: false, message: 'the host went away', retriable: true };
  const calls: string[] = [];
  const { wait, pass, failures, close } = await room((own) => {
    own.methods = {
      call: async (...input: Parameters<Methods['call']>) => { calls.push(input[1]); return methodsOf(host).call(...input); },
      subscribe: async (...input: Parameters<Methods['subscribe']>) => {
        const answer = await methodsOf(host).subscribe(...input);
        if (input[1] !== 'serve-phrases' || !answer.ok) return answer;
        served.push(input[1]);
        return { ok: true, value: { ...answer.value, onLost: (handler: (failure: Failure) => void) => { lost.push(handler); } } };
      },
    } as Methods;
    const { later } = own.machine;
    own.machine.later = (ms, run) => later(ms === 5000 ? 5 : ms, run);
  });
  await eventually('the first serving', () => lost.length === 1);
  host = new Waiting();
  lost[0]?.(dropped);
  await eventually('it to be served again', () => lost.length === 2);
  assert.deepEqual([failures, served.length], [[], 2]);
  assert.ok((await wait()).answer.ok);
  const asked = calls.length;
  pass(STILL_EVERY_MS);
  await settled();
  assert.equal(calls.length, asked, 'it says that it waits once, and beats no more');
  lost[1]?.(dropped);
  assert.deepEqual(failures, [{ ok: false, message: 'The wait for a phrase was lost. Open the live transcription again.', retriable: true }]);
  await settled();
  assert.equal(served.length, 2, 'and what is over is not served again');
  await close();
});

test('changed settings end a live transcription that waits, for its application to open it again with them, and leave one that does not', async () => {
  const changed = { ok: false, message: 'The settings of Transcription changed. Open the live transcription again.', retriable: true };
  for (const value of [{ model: 'whisper-base-en', phraseThreshold: 0.3 }, { model: 'moonshine-base-en' }]) {
    const waits = await room();
    assert.ok((await waits.wait()).answer.ok);
    await waits.h.store.putJson({ key: SETTINGS_KEY, value });
    await eventually('its end', () => waits.failures.length > 0);
    assert.deepEqual(waits.failures, [changed]);
    await waits.close();
  }
  const talks = await room();
  await talks.h.store.putJson({ key: SETTINGS_KEY, value: { model: 'moonshine-base-en' } });
  await eventually('the other model', () => talks.h.sherpa.recognizerConfigs.length === 2);
  await settled();
  assert.deepEqual(talks.failures, []);
  await talks.say([1200, 0.5], [1200, 0]);
  await eventually('what was said', () => talks.events.some((event) => event.kind === 'final'));
  assert.equal((await talks.wait()).answer.ok, false, 'it cannot wait with the model that is gone');
  assert.deepEqual(talks.failures, [changed]);
  await talks.close();
});

test('the host waits a moment for the engine of one just opened, and says so where there is none', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const waiting = new Waiting();
  const caller = subscriberOf<Heard>(() => undefined);
  const asked = waiting.wait({ id: 'heard-1', phrases: ['hey frontier'] }, caller.subscriber);
  const engine = subscriberOf<{ wait: number }>(({ wait }) => { waiting.report({ id: 'heard-1', wait, kind: 'waiting' }); });
  assert.equal(waiting.serve('heard-1', engine.subscriber), undefined);
  assert.equal(await asked, undefined);
  assert.equal((waiting.serve('heard-1', subscriberOf(() => undefined).subscriber) as Failure).field, 'id', 'and nobody else can serve it');
  engine.end();
  assert.equal(caller.ended(), true, 'its end ends the wait');
  const nobody = waiting.wait({ id: 'heard-2', phrases: ['hey frontier'] }, subscriberOf<Heard>(() => undefined).subscriber);
  t.mock.timers.tick(ARRIVAL_MS);
  assert.deepEqual(await nobody, { ok: false, unavailable: true, message: 'Transcription has no live transcription with this id open.' });
  assert.equal(((await waiting.wait({ phrases: ['hey frontier'] }, subscriberOf<Heard>(() => undefined).subscriber)) as Failure).field, 'id');
});

test('a Frontier that gives a live transcription no id transcribes as ever, and asks nothing of the host', async () => {
  const { say, events, close } = await room((h) => { h.methods = { call: () => assert.fail('called'), subscribe: () => assert.fail('subscribed') } as unknown as Methods; }, null);
  await say([1200, 0.5], [1200, 0]);
  await eventually('what was said', () => events.some((event) => event.kind === 'final'));
  await close();
});
