import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Activity, type ActivityEvent, ActivityLog, type ActivityRecord, activityOf, type Kind, KINDS, logKey, LOGS, median, sinceOpened, slow, summary } from '../src/activity.ts';
import { FakeStore, storeOf } from './harness.ts';

// A clock a test moves by hand: later() runs once now() has passed its moment.
function clock() {
  let now = 1_000_000;
  const timers: { at: number; fn: () => void }[] = [];
  return {
    now: () => now,
    later(ms: number, fn: () => void) {
      const timer = { at: now + ms, fn };
      timers.push(timer);
      return () => { timers.splice(timers.indexOf(timer), 1); };
    },
    async advance(ms: number) {
      now += ms;
      for (let due = timers.find((timer) => timer.at <= now); due !== undefined; due = timers.find((timer) => timer.at <= now)) {
        timers.splice(timers.indexOf(due), 1);
        due.fn();
        await new Promise((resolve) => { setImmediate(resolve); });
      }
    },
    get pending() { return timers.length; },
  };
}

const LAPTOP = { id: 'worker-1', title: () => 'Laptop' };
const written = (store: FakeStore, key: string): ActivityRecord[] => store.writes.filter((write) => write.key === key).map((write) => write.value as ActivityRecord);

test('audio and decoding go in one log and everything else in the other, each under its own key', async () => {
  const steady = Object.entries(KINDS).filter(([, name]) => name === 'decoding').map(([kind]) => kind);
  assert.deepEqual(steady, ['audio', 'decoded']);
  assert.deepEqual([KINDS.error, KINDS.failed], ['speech', 'speech'], 'a failure shows with what happened to speech, whichever step it came from');
  const store = new FakeStore();
  const time = clock();
  const activity = new Activity(storeOf(store), time, LAPTOP);
  activity.setModel('Whisper base.en');
  for (const kind of Object.keys(KINDS) as Kind[]) activity.record('s1', kind, kind);
  await activity.close();
  assert.deepEqual([...store.values.keys()].sort(), ['activity/worker-1', 'decoding/worker-1']);
  const speech = written(store, 'activity/worker-1').at(-1);
  const decoding = written(store, 'decoding/worker-1').at(-1);
  assert.deepEqual(decoding?.events.map(({ kind }) => kind), steady);
  assert.deepEqual([...(speech?.events ?? []), ...(decoding?.events ?? [])].map(({ kind }) => kind).sort(), Object.keys(KINDS).sort(), 'each kind is in one log only');
  assert.deepEqual([speech?.workerName, speech?.model, decoding?.workerName, decoding?.model], ['Laptop', 'Whisper base.en', 'Laptop', 'Whisper base.en']);
});

test('each log keeps its own last events, so the steady stream pushes nothing out of what happened to speech', () => {
  const activity = new Activity(storeOf(new FakeStore()), clock(), LAPTOP);
  activity.record('s1', 'opened', 'In en-US.');
  activity.record('s1', 'final', 'u1: “good morning”');
  for (let n = 0; n < LOGS.decoding.kept + 25; n += 1) activity.record('s1', n % 4 === 0 ? 'audio' : 'decoded', `steady ${n}`);
  assert.deepEqual(activity.logs.speech.recorded().map(({ kind }) => kind), ['opened', 'final']);
  assert.equal(activity.logs.decoding.recorded().length, LOGS.decoding.kept);
  assert.equal(activity.logs.decoding.recorded()[0]?.detail, 'steady 25');
  for (let n = 0; n < LOGS.speech.kept + 10; n += 1) activity.record('s1', 'partial', `partial ${n}`);
  assert.equal(activity.logs.speech.recorded().length, LOGS.speech.kept);
  assert.equal(activity.logs.speech.recorded()[0]?.detail, 'partial 10');
});

test('each log is written to the store at most as often as it says, only once something changed, and both together no more than four times a second', async () => {
  const perSecond = Object.values(LOGS).reduce((sum, { writeEveryMs }) => sum + 1000 / writeEveryMs, 0);
  assert.ok(perSecond <= 4, `${perSecond} writes a second`);
  for (const name of ['speech', 'decoding'] as const) {
    const { writeEveryMs, prefix } = LOGS[name];
    const store = new FakeStore();
    const time = clock();
    const log = new ActivityLog(name, storeOf(store), time, LAPTOP);
    log.setModel('Whisper base.en');
    await time.advance(1000);
    assert.equal(store.writes.length, 0, 'a log of nothing is not written');
    for (let n = 0; n < 50; n += 1) log.record('s1', 'audio', `chunk ${n}`, { ms: 1000, audioMs: 1000 });
    assert.equal(store.writes.length, 0, 'nothing is written as it is recorded');
    await time.advance(0);
    assert.equal(store.writes.length, 1, 'the first write goes at once');
    const first = store.writes[0]!.value as ActivityRecord;
    assert.deepEqual({ ...first, events: first.events.length }, { workerId: 'worker-1', workerName: 'Laptop', model: 'Whisper base.en', updatedAt: 1_001_000, events: 50 });
    log.record('s1', 'decoded', 'one more', { ms: 120, audioMs: 900 });
    await time.advance(writeEveryMs - 1);
    assert.equal(store.writes.length, 1, `not again within ${writeEveryMs} ms`);
    log.record('s1', 'decoded', 'and another', { ms: 110, audioMs: 900 });
    await time.advance(1);
    assert.equal(store.writes.length, 2, 'then with everything since');
    assert.equal((store.writes[1]!.value as ActivityRecord).events.length, 52);
    await time.advance(5000);
    assert.equal(store.writes.length, 2, 'nothing changed, so nothing is written');
    assert.equal(time.pending, 0);
    log.record('', 'ready', 'later on');
    await time.advance(0);
    assert.equal(store.writes.length, 3, 'after a quiet spell a change is written at once');
    assert.equal(store.writes.every((write) => write.key === `${prefix}worker-1`), true);
  }
});

test('closing writes what is left of each log, and then nothing more', async () => {
  const store = new FakeStore();
  const time = clock();
  const activity = new Activity(storeOf(store), time, { id: 'w/1 x', title: () => 'Build server' });
  assert.equal(activity.logs.speech.key, 'activity/w_1_x', 'a key segment takes only what the store allows');
  assert.equal(activity.logs.decoding.key, 'decoding/w_1_x');
  assert.equal(logKey('speech', ''), 'activity/_');
  activity.record('', 'downloading', 'half of it');
  activity.record('s1', 'audio', 'a second of it');
  await activity.close();
  assert.equal(store.writes.length, 2);
  const [speech] = written(store, 'activity/w_1_x');
  assert.equal(speech?.workerId, 'w/1 x');
  assert.equal(speech?.events.at(-1)?.detail, 'half of it');
  activity.record('', 'error', 'after it closed');
  activity.record('s1', 'audio', 'after it closed');
  await time.advance(5000);
  assert.equal(store.writes.length, 2, 'nothing is written once it closed');
  assert.equal(time.pending, 0);
});

test('a forgotten log writes only what comes after, and the other log keeps what it had', async () => {
  const store = new FakeStore();
  const time = clock();
  const activity = new Activity(storeOf(store), time, LAPTOP);
  activity.record('s1', 'opened', 'In en-US.');
  activity.record('s1', 'audio', 'a second of it');
  await time.advance(0);
  activity.record('s1', 'ended', 'No more audio came.');
  activity.logs.speech.forget();
  await time.advance(5000);
  assert.equal(written(store, 'activity/worker-1').length, 1, 'nothing is written until something happens again');
  activity.record('s2', 'opened', 'In en-GB.');
  activity.record('s2', 'audio', 'another second');
  await time.advance(5000);
  assert.deepEqual(written(store, 'activity/worker-1').at(-1)?.events.map(({ stream }) => stream), ['s2']);
  assert.deepEqual(written(store, 'decoding/worker-1').at(-1)?.events.map(({ stream }) => stream), ['s1', 's2']);
});

const event = (at: number, stream: string, kind: string, extra: Partial<ActivityEvent> = {}): ActivityEvent => ({ at, stream, kind, detail: kind, ...extra });

test('slow steps stand out: a decode slower than half its audio, a final more than a second after speech ended, audio arriving slower than spoken', () => {
  assert.equal(slow(event(0, 's1', 'decoded', { ms: 400, audioMs: 1000 })), false);
  assert.equal(slow(event(0, 's1', 'decoded', { ms: 600, audioMs: 1000 })), true);
  assert.equal(slow(event(0, 's1', 'decoded', { ms: 2000, audioMs: 3000 })), true);
  assert.equal(slow(event(0, 's1', 'latency', { ms: 900 })), false);
  assert.equal(slow(event(0, 's1', 'latency', { ms: 1400 })), true);
  assert.equal(slow(event(0, 's1', 'audio', { ms: 1000, audioMs: 980 })), false);
  assert.equal(slow(event(0, 's1', 'audio', { ms: 1000, audioMs: 600 })), true);
  assert.equal(slow(event(0, '', 'ready', { ms: 90000 })), false);
});

test('the summary is of the live transcription that opened last: its model, and what its log holds, decodes and audio arrival in one, speech end to final in the other', () => {
  const speech = [
    event(0, 's1', 'opened', { openedAt: 0, model: 'Whisper small.en' }),
    event(10, 's1', 'latency', { openedAt: 0, ms: 5000 }),
    event(100, '', 'switching'),
    event(1000, 's2', 'opened', { openedAt: 1000, model: 'Whisper base.en' }),
    event(3700, 's2', 'latency', { openedAt: 1000, ms: 250 }),
    event(3800, 's1', 'ended', { openedAt: 0 }),
  ];
  assert.deepEqual(summary(speech), { stream: 's2', model: 'Whisper base.en', decodes: 0, medianDecodeMs: null, medianFinalMs: 250, arrival: null });
  const decoding = [
    event(2000, 's2', 'audio', { openedAt: 1000, ms: 1000, audioMs: 1000 }),
    event(3000, 's2', 'audio', { openedAt: 1000, ms: 1000, audioMs: 800 }),
    event(3100, 's2', 'decoded', { openedAt: 1000, ms: 100, audioMs: 900, model: 'Whisper base.en' }),
    event(3300, 's2', 'decoded', { openedAt: 1000, ms: 300, audioMs: 1200, model: 'Whisper base.en' }),
    event(3600, 's2', 'decoded', { openedAt: 1000, ms: 200, audioMs: 1500, model: 'Whisper base.en' }),
    event(3700, 's1', 'decoded', { openedAt: 0, ms: 9000, audioMs: 1500, model: 'Whisper small.en' }),
  ];
  assert.deepEqual(summary(decoding, 'Moonshine base'), { stream: 's2', model: 'Whisper base.en', decodes: 3, medianDecodeMs: 200, medianFinalMs: null, arrival: 0.9 });
  assert.equal(summary(decoding.slice(0, 2), 'Moonshine base')?.model, 'Moonshine base', 'before a decode, the model in use');
  assert.equal(summary([event(0, '', 'ready')]), null);
  assert.equal(median([]), null);
  assert.equal(median([4, 1, 3, 2]), 3);
});

test('a live transcription\'s events are timed from its opening even once that is no longer kept, and the engine\'s by the clock', () => {
  const events = [event(90_000, 's4', 'audio', { openedAt: 30_000 }), event(91_000, '', 'switching'), event(92_000, 's3', 'partial'), event(92_500, 's3', 'final')];
  const since = sinceOpened(events);
  assert.deepEqual(events.map(since), [60_000, null, 0, 500], 's3, kept by an earlier version, is timed from its first event');
});

test('what the store holds is read as a record only when it is one, dropping events that are not', () => {
  assert.equal(activityOf(null, 'speech'), null);
  assert.equal(activityOf({ events: [] }, 'speech'), null);
  const record = activityOf({ workerId: 'w1', events: [event(1, 's1', 'opened'), { at: 'then' }, 7] }, 'speech');
  assert.deepEqual(record, { workerId: 'w1', workerName: 'w1', model: '', updatedAt: 0, events: [event(1, 's1', 'opened')] });
});

test('a record an earlier version kept of both as one reads without its audio, and a kind no version here knows still shows', () => {
  const old = { workerId: 'w1', workerName: 'Laptop', model: 'Whisper base.en', updatedAt: 9, events: [event(0, 's1', 'opened', { model: 'Whisper base.en' }), event(1, 's1', 'audio', { ms: 1000, audioMs: 1000 }), event(2, 's1', 'partial', { ms: 900, audioMs: 1000 }), event(3, 's1', 'constructor'), event(4, 's1', 'latency', { ms: 300 })] };
  const read = activityOf(old, 'speech');
  assert.deepEqual(read?.events.map(({ kind }) => kind), ['opened', 'partial', 'constructor', 'latency']);
  assert.deepEqual(read?.events.map(slow), [false, false, false, false], 'a partial is not judged by its decode here');
  assert.deepEqual(summary(read?.events ?? []), { stream: 's1', model: 'Whisper base.en', decodes: 0, medianDecodeMs: null, medianFinalMs: 300, arrival: null });
});
