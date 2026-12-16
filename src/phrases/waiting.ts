import type { Failure, SubscriptionContext, Unavailable } from '../../../application';
import { phrasesOf } from './asked.ts';

// Who waits for a phrase on which live transcription, in the host bundle's
// memory. The engine of each live transcription is told here what to wait for,
// and says here that it waits and what it heard. All of them name it by the
// live transcription's id, which is random and which only its engine and the
// application that opened it are given.

// How long a caller waits for the engine of a live transcription it has only
// just opened.
export const ARRIVAL_MS = 5000;

// What an engine is told, each wait by a number of its own.
export type Asked = { wait: number; phrases: string[] } | { wait: number; stop: true };
// What a caller hears, once, before its subscription ends.
export type Heard = { phrase: string; atMs: number };
// The part of a subscription's context this needs.
export type Subscriber<Message> = Pick<SubscriptionContext<Message>['subscription'], 'publish' | 'end' | 'onEnd'>;

interface Wait {
  number: number;
  caller: Subscriber<Heard>;
  answer: (answer: void | Failure | Unavailable) => void;
}
interface Engine {
  subscriber: Subscriber<Asked>;
  wait: Wait | null;
}

const refused = (message: string, field = '', retriable = false): Failure => ({ ok: false, message, retriable, ...(field === '' ? {} : { field }) });
const isId = (value: unknown): value is string => typeof value === 'string' && value !== '' && value.length <= 200;
const NOT_OPEN: Unavailable = { ok: false, unavailable: true, message: 'Transcription has no live transcription with this id open.' };

export class Waiting {
  private readonly engines = new Map<string, Engine>();
  private readonly awaited = new Map<string, Set<() => void>>();
  private waits = 0;

  // An engine serves the live transcription id until it leaves.
  serve(id: unknown, subscriber: Subscriber<Asked>): void | Failure {
    if (!isId(id)) return refused("id is the live transcription's.", 'id');
    if (this.engines.has(id)) return refused('another serves this live transcription.', 'id');
    const engine: Engine = { subscriber, wait: null };
    this.engines.set(id, engine);
    subscriber.onEnd(() => {
      this.engines.delete(id);
      engine.wait?.answer(NOT_OPEN);
      engine.wait?.caller.end();
    });
    for (const arrived of this.awaited.get(id) ?? []) arrived();
  }

  // Answers once the engine waits for one of the phrases, or why it cannot. A
  // newer wait on the same live transcription ends the one before it.
  async wait({ id, phrases }: Record<string, unknown>, caller: Subscriber<Heard>): Promise<void | Failure | Unavailable> {
    if (!isId(id)) return refused("id is the live transcription's, from the answer to live().", 'id');
    const asked = phrasesOf(phrases);
    if (!asked.ok) return refused(`${asked.reason}.`, 'phrases');
    let left = false;
    caller.onEnd(() => { left = true; });
    const engine = this.engines.get(id) ?? await this.arrival(id);
    if (engine === undefined) return NOT_OPEN;
    if (left) return refused('the caller left.');
    const number = ++this.waits;
    const before = engine.wait;
    return new Promise((answer) => {
      engine.wait = { number, caller, answer };
      before?.answer(refused('a newer wait took the place of this one.'));
      before?.caller.end();
      caller.onEnd(() => {
        if (engine.wait?.number !== number) return;
        engine.wait = null;
        answer();
        void engine.subscriber.publish({ wait: number, stop: true });
      });
      void engine.subscriber.publish({ wait: number, phrases: asked.phrases }).then((told) => {
        if (!told.ok) answer(NOT_OPEN);
      });
    });
  }

  // The engine's word on a wait. A refusal tells it that nobody waits any more.
  report({ id, wait: number, kind, message, field, retriable, phrase, atMs }: Record<string, unknown>): Failure | Record<string, never> {
    const engine = isId(id) ? this.engines.get(id) : undefined;
    const wait = engine?.wait ?? null;
    if (engine === undefined || wait === null || wait.number !== number) return refused('nobody waits for this.', 'wait');
    if (kind === 'waiting') wait.answer();
    else if (kind === 'refused') {
      engine.wait = null;
      wait.answer(refused(String(message), typeof field === 'string' ? field : '', retriable === true));
    } else if (kind === 'heard' && typeof phrase === 'string' && typeof atMs === 'number') {
      engine.wait = null;
      void wait.caller.publish({ phrase, atMs }).then(() => wait.caller.end());
    } else return refused('kind is waiting, refused or heard.', 'kind');
    return {};
  }

  private arrival(id: string): Promise<Engine | undefined> {
    return new Promise((done) => {
      const waiting = this.awaited.get(id) ?? new Set();
      this.awaited.set(id, waiting);
      const over = (): void => {
        clearTimeout(timer);
        waiting.delete(over);
        if (waiting.size === 0) this.awaited.delete(id);
        done(this.engines.get(id));
      };
      const timer = setTimeout(over, ARRIVAL_MS);
      waiting.add(over);
    });
  }
}
