import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Activity, type ActivityEvent, type ActivityRecord, activityKey, activityOf, KEPT_EVENTS, median, sinceOpened, slow, summary } from '../src/activity.ts';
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

test('the activity is written to the store at most every 250 ms, and only once something changed', async () => {
  const store = new FakeStore();
  const time = clock();
  const activity = new Activity(storeOf(store), time, { id: 'worker-1', title: () => 'Laptop' });
  activity.setModel('Whisper base.en');
  for (let n = 0; n < 50; n += 1) activity.record('s1', 'audio', `chunk ${n}`, { ms: 1000, audioMs: 1000 });
  assert.equal(store.writes.length, 0, 'nothing is written as it is recorded');
  await time.advance(0);
  assert.equal(store.writes.length, 1, 'the first write goes at once');
  const first = store.writes[0]!.value as ActivityRecord;
  assert.deepEqual({ ...first, events: first.events.length }, { workerId: 'worker-1', workerName: 'Laptop', model: 'Whisper base.en', updatedAt: 1_000_000, events: 50 });
  activity.record('s1', 'partial', 'one more', { ms: 120, audioMs: 900 });
  activity.record('s1', 'partial', 'and another', { ms: 130, audioMs: 1000 });
  await time.advance(100);
  assert.equal(store.writes.length, 1, 'not again within 250 ms');
  await time.advance(150);
  assert.equal(store.writes.length, 2, 'once 250 ms have passed, with everything since');
  assert.equal((store.writes[1]!.value as ActivityRecord).events.length, 52);
  await time.advance(5000);
  assert.equal(store.writes.length, 2, 'nothing changed, so nothing is written');
  assert.equal(time.pending, 0);
  activity.record('', 'ready', 'later on');
  await time.advance(0);
  assert.equal(store.writes.length, 3, 'after a quiet spell a change is written at once');
  assert.equal(store.writes.every((write) => write.key === 'activity/worker-1'), true);
});

test('it keeps the last 300 events, and closing writes what is left', async () => {
  const store = new FakeStore();
  const time = clock();
  const activity = new Activity(storeOf(store), time, { id: 'w/1 x', title: () => 'Build server' });
  assert.equal(activity.key, 'activity/w_1_x', 'a key segment takes only what the store allows');
  assert.equal(activityKey(''), 'activity/_');
  for (let n = 0; n < KEPT_EVENTS + 25; n += 1) activity.record('', 'downloading', `event ${n}`);
  assert.equal(activity.recorded().length, KEPT_EVENTS);
  assert.equal(activity.recorded()[0]?.detail, 'event 25');
  await activity.close();
  assert.equal(store.writes.length, 1);
  const written = store.writes[0]!.value as ActivityRecord;
  assert.equal(written.workerId, 'w/1 x');
  assert.equal(written.events.length, KEPT_EVENTS);
  assert.equal(written.events.at(-1)?.detail, `event ${KEPT_EVENTS + 24}`);
  activity.record('', 'late', 'after it closed');
  await time.advance(1000);
  assert.equal(store.writes.length, 1, 'nothing is written once it closed');
  assert.equal(time.pending, 0);
});

test('a forgotten activity writes only what comes after', async () => {
  const store = new FakeStore();
  const time = clock();
  const activity = new Activity(storeOf(store), time, { id: 'w1', title: () => 'Laptop' });
  activity.record('s1', 'opened', 'In en-US.');
  await time.advance(0);
  activity.forget();
  activity.record('s2', 'opened', 'In en-GB.');
  await time.advance(300);
  assert.deepEqual((store.writes.at(-1)!.value as ActivityRecord).events.map((event) => event.stream), ['s2']);
});

const event = (at: number, stream: string, kind: string, extra: Partial<ActivityEvent> = {}): ActivityEvent => ({ at, stream, kind, detail: kind, ...extra });

test('slow steps stand out: a decode slower than half its audio, a final more than a second after speech ended, audio arriving slower than spoken', () => {
  assert.equal(slow(event(0, 's1', 'partial', { ms: 400, audioMs: 1000 })), false);
  assert.equal(slow(event(0, 's1', 'partial', { ms: 600, audioMs: 1000 })), true);
  assert.equal(slow(event(0, 's1', 'final', { ms: 2000, audioMs: 3000 })), true);
  assert.equal(slow(event(0, 's1', 'latency', { ms: 900 })), false);
  assert.equal(slow(event(0, 's1', 'latency', { ms: 1400 })), true);
  assert.equal(slow(event(0, 's1', 'audio', { ms: 1000, audioMs: 980 })), false);
  assert.equal(slow(event(0, 's1', 'audio', { ms: 1000, audioMs: 600 })), true);
  assert.equal(slow(event(0, '', 'ready', { ms: 90000 })), false);
});

test('the summary is of the latest live transcription: its model, median decode, speech-end to final, and audio arrival', () => {
  const events = [
    event(0, 's1', 'opened', { model: 'Whisper small.en' }),
    event(10, 's1', 'final', { ms: 5000, audioMs: 1000 }),
    event(100, '', 'switching'),
    event(1000, 's2', 'opened', { model: 'Whisper base.en' }),
    event(2000, 's2', 'audio', { ms: 1000, audioMs: 1000 }),
    event(3000, 's2', 'audio', { ms: 1000, audioMs: 800 }),
    event(3100, 's2', 'partial', { ms: 100, audioMs: 900 }),
    event(3300, 's2', 'partial', { ms: 300, audioMs: 1200 }),
    event(3600, 's2', 'final', { ms: 200, audioMs: 1500 }),
    event(3700, 's2', 'latency', { ms: 250 }),
  ];
  assert.deepEqual(summary(events), { stream: 's2', model: 'Whisper base.en', decodes: 3, medianDecodeMs: 200, medianFinalMs: 250, arrival: 0.9 });
  assert.equal(summary([event(0, '', 'ready')]), null);
  assert.equal(median([]), null);
  assert.equal(median([4, 1, 3, 2]), 3);
  const since = sinceOpened(events);
  assert.equal(since(events[4]!), 1000);
  assert.equal(since(events[2]!), null);
});

test('what the store holds is read as a record only when it is one, dropping events that are not', () => {
  assert.equal(activityOf(null), null);
  assert.equal(activityOf({ events: [] }), null);
  const record = activityOf({ workerId: 'w1', events: [event(1, 's1', 'opened'), { at: 'then' }, 7] });
  assert.deepEqual(record, { workerId: 'w1', workerName: 'w1', model: '', updatedAt: 0, events: [event(1, 's1', 'opened')] });
});
