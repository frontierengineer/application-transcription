import type { Methods, Result } from '../../../application';
import type { Machine } from '../machine.ts';
import type { PhraseStream, PhraseWait } from '../transcriber.ts';
import type { Ready } from './model.ts';
import type { Asked } from './waiting.ts';

// How often an engine that waits tells its host so, on a Frontier whose
// subscriptions have no onLost and drop in silence: there this is how it learns
// that the host started again. It goes once the oldest Frontier this
// application runs on has onLost.
export const STILL_EVERY_MS = 10_000;
const MISSES = 3;
// How long a live transcription whose caller stopped waiting is kept for the
// next wait. It transcribes nothing meanwhile.
export const UNWANTED_AFTER_MS = 10_000;
const AGAIN_MS = 5000;
const WAIT_LOST = 'The wait for a phrase was lost. Open the live transcription again.';

interface Parts {
  methods: Methods;
  applicationId: string;
  // The live transcription's id, as the application that opened it has it.
  id: string;
  stream: PhraseStream;
  spotterFor(phrases: readonly string[]): Promise<Ready>;
  machine: Pick<Machine, 'later'>;
}

export interface Serving {
  // Whether someone waits for a phrase now.
  waits(): boolean;
  stop(): void;
}

// Waits for phrases on one live transcription as Transcription's own host asks
// it to. When a wait is lost rather than over, the live transcription fails in
// a way that can be tried again: its end always reaches the application that
// opened it, whatever became of the host, where silence would leave a wall
// deaf with nobody knowing.
export function servePhrases({ methods, applicationId, id, stream, spotterFor, machine }: Parts): Serving {
  let latest = 0;
  let current: PhraseWait | null = null;
  let over = false;
  let leave: () => void = () => undefined;
  let beats = true;
  let stopUnwanted: () => void = () => undefined;
  let stopBeat: () => void = () => undefined;
  let stopAgain: () => void = () => undefined;

  const stop = (): void => {
    over = true;
    for (const each of [stopUnwanted, stopBeat, stopAgain, leave]) each();
    current = null;
  };
  const lose = (message: string): void => {
    if (over) return;
    stop();
    stream.fail(message);
  };
  const report = (wait: number, said: Record<string, unknown>): Promise<Result> =>
    methods.call(applicationId, 'report-phrase', { id, wait, ...said }).catch((): Result => ({ ok: false, message: 'the host was not reached', retriable: true }));

  // Nobody waits, and it was waiting: it stays silent, and not for long.
  const unwanted = (): void => {
    stopBeat();
    current?.stop();
    current = null;
    stopUnwanted();
    stopUnwanted = machine.later(UNWANTED_AFTER_MS, () => lose('Nobody waits for a phrase on this live transcription any more.'));
  };

  const beat = (wait: number, missed: number): void => {
    if (!beats) return;
    stopBeat = machine.later(STILL_EVERY_MS, () => void report(wait, { kind: 'waiting' }).then((taken) => {
      if (over || latest !== wait || current === null) return;
      const gone = !taken.ok && !('unavailable' in taken) && !taken.retriable;
      if (gone || (!taken.ok && missed + 1 >= MISSES)) lose(WAIT_LOST);
      else beat(wait, taken.ok ? 0 : missed + 1);
    }));
  };

  const serve = async (wait: number, phrases: readonly string[]): Promise<void> => {
    const waited = current !== null;
    latest = wait;
    stopUnwanted();
    stopBeat();
    const ready = await spotterFor(phrases);
    if (over || latest !== wait) return;
    if (!ready.ok) {
      if (waited) unwanted();
      await report(wait, { kind: 'refused', message: ready.reason, field: ready.phrase === true ? 'phrases' : '', retriable: ready.phrase !== true });
      return;
    }
    const waiting = await stream.waitFor(phrases, ready.spotter);
    if (waiting === null) return;
    if (over || latest !== wait) {
      waiting.stop();
      return;
    }
    current = waiting;
    void waiting.ended.then(async (ended) => {
      // Heard as a newer wait is on its way, which is for the same caller and
      // makes it wait again.
      if (current !== waiting || latest !== wait || ended.kind !== 'heard') return;
      current = null;
      stopBeat();
      const taken = await report(wait, { kind: 'heard', phrase: ended.phrase, atMs: ended.atMs });
      if (!taken.ok) lose('A phrase was heard and nobody waited for it any more.');
    });
    const taken = await report(wait, { kind: 'waiting' });
    if (over || latest !== wait || current !== waiting) return;
    if (taken.ok) beat(wait, 0);
    else unwanted();
  };

  const openAgain = (): void => {
    if (!over) stopAgain = machine.later(AGAIN_MS, () => void open());
  };

  const open = async (): Promise<void> => {
    const served = await methods.subscribe<Asked>(applicationId, 'serve-phrases', { id }, (asked) => {
      if (over) return;
      if ('phrases' in asked) void serve(asked.wait, asked.phrases);
      else if (asked.wait === latest) {
        latest = 0;
        unwanted();
      }
    }).catch(() => null);
    if (served?.ok === true) {
      leave = () => served.value.unsubscribe();
      if (over) return leave();
      beats = served.value.onLost === undefined;
      // The host has forgotten the wait. One that has none to forget is served
      // again, for the next.
      served.value.onLost?.(() => {
        if (current !== null) lose(WAIT_LOST);
        else openAgain();
      });
    } else openAgain();
  };
  void open();
  return { waits: () => current !== null, stop };
}
