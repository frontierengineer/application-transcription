import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Failure, LiveTranscriptionEvent, LiveTranscriptionOptions, Result, ToastInput, Unavailable } from '../../application';
import { Dictation, type DictationContext } from '../src/dictation.ts';
import { HISTORY_KEPT, HISTORY_PREFIX, keyOf } from '../src/history.ts';

const texts = (JSON.parse(readFileSync(new URL('../translations.json', import.meta.url), 'utf8')) as Record<string, Record<string, string>>).en ?? {};

// One Surface's realm, as dictation sees it: the microphone the test speaks
// into, the cursor and toasts it reads back, and the Application's store.
function surface(type: 'workstation' | 'touch' | 'display' = 'workstation') {
  let now = 1_000_000;
  let drawn = 0;
  const typed: string[] = [];
  const toasts: ToastInput[] = [];
  const opened: LiveTranscriptionOptions[] = [];
  const kept = new Map<string, unknown>();
  const room = {
    hear: (_event: LiveTranscriptionEvent): void => undefined,
    stops: 0,
    cancels: 0,
    answer: null as Failure | Unavailable | null,
    cursor: null as Failure | null,
    keeping: null as Failure | null,
    opening: null as Promise<void> | null,
    // What the transcriber still has to say once stop() is asked, before 'ended'.
    stillSaid: [] as LiveTranscriptionEvent[],
  };
  const context = (byAgent = false, sessionId: string | null = null): DictationContext => ({
    byAgent,
    sessionId,
    currentSurface: { type },
    translate: (token: string, values: Record<string, string | number> = {}) => (texts[token] ?? token).replace(/\{([a-z]\w*)\}/g, (whole: string, name: string) => (name in values ? String(values[name]) : whole)),
    toasts: { show: async (toast: ToastInput) => { toasts.push(toast); return { ok: true, value: undefined }; } },
    cursor: {
      insertText: async (text: string): Promise<Result> => {
        if (room.cursor !== null) return room.cursor;
        typed.push(text);
        return { ok: true, value: undefined };
      },
    },
    store: {
      putJson: async ({ key, value }: { key: string; value: unknown }): Promise<Result> => {
        if (room.keeping !== null) return room.keeping;
        kept.set(key, structuredClone(value));
        return { ok: true, value: undefined };
      },
      list: async (prefix: string) => ({ ok: true, value: [...kept.keys()].filter((key) => key.startsWith(prefix)) }),
      delete: async (key: string) => { kept.delete(key); return { ok: true, value: undefined }; },
    },
    speechTranscription: {
      live: async (options: LiveTranscriptionOptions, handler: (event: LiveTranscriptionEvent) => void) => {
        opened.push(options);
        if (room.opening !== null) await room.opening;
        if (room.answer !== null) return room.answer;
        room.hear = handler;
        return {
          ok: true,
          value: {
            id: 'live-1', applicationId: 'github.com/frontierengineer/application-transcription', judgesTurns: false,
            flush: async () => ({ ok: true, value: undefined }),
            stop: async () => {
              room.stops += 1;
              for (const event of room.stillSaid.splice(0)) handler(event);
              handler({ kind: 'ended', reason: 'stopped' });
              return { ok: true, value: undefined };
            },
            cancel: () => { room.cancels += 1; },
          },
        };
      },
    },
  });
  const clock = { now: () => (now += 1000), suffix: () => `s${(drawn += 1)}` };
  const history = () => [...kept.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value);
  return { dictation: new Dictation(clock), context, typed, toasts, opened, room, kept, history };
}

const final = (utteranceId: string, text: string): LiveTranscriptionEvent => ({ kind: 'final', utteranceId, text, startMs: 0, endMs: 1000, words: null });
const settled = () => new Promise((done) => { setImmediate(done); });

test('a person\'s press listens on the Surface, typing nothing while they speak; the next press types everything said once, with no line break, and keeps it in the history', async () => {
  const s = surface();
  assert.equal(await s.dictation.press(s.context()), undefined);
  assert.deepEqual(s.opened, [{}], 'in the Surface\'s own language, joined to no conversation, and taking the microphone');
  s.room.hear({ kind: 'speech-started', atMs: 100 });
  s.room.hear({ kind: 'partial', utteranceId: 'u1', text: 'open the' });
  s.room.hear(final('u1', 'Open the login test.'));
  s.room.hear({ kind: 'speech-ended', atMs: 1400 });
  s.room.hear(final('u2', ''));
  s.room.hear(final('u3', '  '));
  s.room.hear(final('u4', 'Then run it\nagain.\r\n'));
  await settled();
  assert.deepEqual(s.typed, [], 'nothing fills the field while the person still speaks');
  s.room.stillSaid.push(final('u5', 'And  the rest.'));
  assert.equal(await s.dictation.press(s.context()), undefined);
  assert.equal(s.room.stops, 1);
  assert.deepEqual(s.typed, ['Open the login test. Then run it again. And the rest.'], 'typed once, what was still being said too, with no line break a terminal would run');
  assert.deepEqual(s.history(), [{ at: 1_001_000, text: 'Open the login test. Then run it again. And the rest.', took: 'typed', reason: '' }]);
  assert.deepEqual(s.toasts, []);
  assert.equal(await s.dictation.press(s.context()), undefined);
  assert.equal(s.opened.length, 2, 'a press after that listens again');
});

test('a dictation in which nothing was said types nothing and keeps nothing', async () => {
  const s = surface();
  await s.dictation.press(s.context());
  s.room.hear(final('u1', ' '));
  assert.equal(await s.dictation.press(s.context()), undefined);
  assert.deepEqual([s.typed, s.history(), s.toasts], [[], [], []]);
});

test('an Agent\'s call is refused, in a Session or outside any, and opens no microphone', async () => {
  const s = surface();
  for (const sessionId of ['session-1', null]) {
    const answered = await s.dictation.press(s.context(true, sessionId));
    assert.deepEqual(answered, { ok: false, retriable: false, message: texts['dictation.agent_refused'] });
  }
  assert.deepEqual(s.opened, []);
});

test('on a Surface that is no Workstation it answers Unavailable, saying it types only at a Workstation\'s cursor, and opens nothing', async () => {
  for (const type of ['touch', 'display'] as const) {
    const s = surface(type);
    assert.deepEqual(await s.dictation.press(s.context()), { ok: false, unavailable: true, message: texts['dictation.workstation_only'] });
    assert.deepEqual(s.opened, []);
  }
});

test('a live transcription that cannot open is the press\'s own answer, with why, for the Shell to tell; the next press tries again', async () => {
  const s = surface();
  s.room.answer = { ok: false, unavailable: true, message: 'Transcription is not ready: Loading Whisper base.en into memory' };
  assert.deepEqual(await s.dictation.press(s.context()), { ok: false, unavailable: true, message: 'Dictation did not start: Transcription is not ready: Loading Whisper base.en into memory' });
  s.room.answer = { ok: false, retriable: true, message: 'the microphone is in use' };
  assert.deepEqual(await s.dictation.press(s.context()), { ok: false, retriable: true, message: 'Dictation did not start: the microphone is in use' });
  assert.deepEqual(s.toasts, [], 'the Shell tells what the press answers; dictation says nothing of its own');
  s.room.answer = null;
  assert.equal(await s.dictation.press(s.context()), undefined);
  assert.equal(s.opened.length, 3);
});

test('words the cursor did not take are the stop press\'s Failure, saying why, the words themselves and that they are kept, and the history keeps them whole', async () => {
  const s = surface();
  await s.dictation.press(s.context());
  s.room.hear(final('u1', 'Lost words.'));
  s.room.cursor = { ok: false, retriable: false, message: 'nothing that takes text has the focus' };
  assert.deepEqual(await s.dictation.press(s.context()), { ok: false, retriable: false, message: 'What you said was not typed, as nothing that takes text has the focus. It is kept in Dictation history, to insert or copy: Lost words.' });
  assert.deepEqual(s.history(), [{ at: 1_001_000, text: 'Lost words.', took: 'not-typed', reason: 'nothing that takes text has the focus' }]);
  assert.deepEqual(s.toasts, []);
});

test('a newer listener taking the microphone ends it typing nothing: what was said is kept as cut short, and the person is told where', async () => {
  const s = surface();
  await s.dictation.press(s.context());
  s.room.hear(final('u1', 'Half a thought'));
  s.room.hear({ kind: 'ended', reason: 'mic-taken' });
  await settled();
  assert.deepEqual(s.typed, [], 'never typed somewhere the person did not expect');
  assert.deepEqual(s.history(), [{ at: 1_001_000, text: 'Half a thought', took: 'cut-short', reason: texts['dictation.reason_mic_taken'] }]);
  assert.deepEqual(s.toasts, [{ text: texts['dictation.mic_taken_kept'], tone: 'warning' }]);
  await s.dictation.press(s.context());
  assert.equal(s.opened.length, 2, 'the next press listens again');
  s.room.hear({ kind: 'ended', reason: 'mic-taken' });
  await settled();
  assert.deepEqual(s.toasts.at(-1), { text: texts['dictation.mic_taken'], tone: 'warning' }, 'with nothing said, it says only that it stopped');
  assert.equal(s.history().length, 1);
});

test('a failure ends it with nothing more said than the Shell says, and what was said is kept as cut short', async () => {
  const s = surface();
  await s.dictation.press(s.context());
  s.room.hear(final('u1', 'Before the worker went.'));
  s.room.hear({ kind: 'ended', reason: 'failed', failure: { ok: false, retriable: true, message: 'the worker went offline' } });
  await settled();
  assert.deepEqual(s.toasts, []);
  assert.deepEqual(s.history(), [{ at: 1_001_000, text: 'Before the worker went.', took: 'cut-short', reason: 'the worker went offline' }]);
  await s.dictation.press(s.context());
  assert.equal(s.opened.length, 2);
});

test('a press while it is still opening stops it as soon as it has opened', async () => {
  const s = surface();
  let open = (): void => undefined;
  s.room.opening = new Promise((resolve) => { open = resolve; });
  const first = s.dictation.press(s.context());
  assert.equal(await s.dictation.press(s.context()), undefined);
  open();
  assert.equal(await first, undefined);
  assert.equal(s.room.stops, 1);
  s.room.opening = null;
  assert.equal(await s.dictation.press(s.context()), undefined);
  assert.equal(s.opened.length, 2, 'and the press after opens another');
});

test('words that could be neither typed nor kept are said whole, with both reasons, so they are never lost', async () => {
  const s = surface();
  s.room.keeping = { ok: false, retriable: true, message: 'the Host cannot be reached' };
  await s.dictation.press(s.context());
  s.room.hear(final('u1', 'Lost words.'));
  s.room.cursor = { ok: false, retriable: false, message: 'nothing that takes text has the focus' };
  assert.deepEqual(await s.dictation.press(s.context()), { ok: false, retriable: false, message: 'What you said was not typed, as nothing that takes text has the focus, nor kept in Dictation history, as the Host cannot be reached: Lost words.' });
  await s.dictation.press(s.context());
  s.room.hear(final('u1', 'Half a thought'));
  s.room.hear({ kind: 'ended', reason: 'mic-taken' });
  await settled();
  assert.deepEqual(s.toasts.at(-1), { text: 'Dictation stopped, as another listener took the microphone, and what you said could not be kept, as the Host cannot be reached: Half a thought', tone: 'warning' });
  await s.dictation.press(s.context());
  s.room.hear(final('u1', 'Before the worker went.'));
  s.room.hear({ kind: 'ended', reason: 'failed', failure: { ok: false, retriable: true, message: 'the worker went offline' } });
  await settled();
  assert.deepEqual(s.toasts.at(-1), { text: 'Dictation stopped, and what you said could not be kept, as the Host cannot be reached: Before the worker went.', tone: 'warning' });
  s.room.cursor = null;
  await s.dictation.press(s.context());
  s.room.hear(final('u1', 'Typed all the same.'));
  assert.equal(await s.dictation.press(s.context()), undefined, 'words typed are where the person wanted them, kept or not');
  assert.deepEqual(s.typed, ['Typed all the same.']);
  assert.equal(s.toasts.length, 2);
  assert.deepEqual(s.history(), []);
});

test('the history keeps the newest it can hold, letting the oldest go', async () => {
  const s = surface();
  for (let at = 0; at < HISTORY_KEPT; at += 1) s.kept.set(keyOf(at, `old${at}`), { at, text: 'old', took: 'typed', reason: '' });
  await s.dictation.press(s.context());
  s.room.hear(final('u1', 'Newest.'));
  await s.dictation.press(s.context());
  const keys = [...s.kept.keys()].filter((key) => key.startsWith(HISTORY_PREFIX)).sort();
  assert.equal(keys.length, HISTORY_KEPT);
  assert.equal(keys[0], keyOf(1, 'old1'), 'the oldest went');
  assert.deepEqual(s.kept.get(keys.at(-1) ?? ''), { at: 1_001_000, text: 'Newest.', took: 'typed', reason: '' });
});
