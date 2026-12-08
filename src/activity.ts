import type { Store } from '../../application';
import type { Machine } from './machine.ts';

// One thing the engine did, for a person to see where time goes. stream is
// the live transcription's own short id, or '' for the engine itself.
export interface ActivityEvent {
  at: number;
  stream: string;
  kind: string;
  detail: string;
  // How long it took, when it took time.
  ms?: number;
  // The audio it concerns: decoded, or arrived.
  audioMs?: number;
  // The model a live transcription opened with.
  model?: string;
}

// What the store keeps of one Worker's activity, at activityKey(workerId).
export interface ActivityRecord {
  workerId: string;
  workerName: string;
  model: string;
  updatedAt: number;
  events: ActivityEvent[];
}

export const ACTIVITY_PREFIX = 'activity/';
export const KEPT_EVENTS = 300;
export const WRITE_EVERY_MS = 250;

export const activityKey = (workerId: string): string => `${ACTIVITY_PREFIX}${workerId.replace(/[^A-Za-z0-9._-]/g, '_') || '_'}`;

// The engine's activity on one Worker: the last events in memory, written to
// the store at most every WRITE_EVERY_MS, and only once something changed.
export class Activity {
  private events: ActivityEvent[] = [];
  private model = '';
  private changed = false;
  private writing: Promise<void> | null = null;
  private stopTimer: (() => void) | null = null;
  private wroteAt = Number.NEGATIVE_INFINITY;
  private closed = false;
  private readonly store: Store;
  private readonly clock: Pick<Machine, 'now' | 'later'>;
  private readonly worker: { id: string; title(): string };

  constructor(store: Store, clock: Pick<Machine, 'now' | 'later'>, worker: { id: string; title(): string }) {
    this.store = store;
    this.clock = clock;
    this.worker = worker;
  }

  get key(): string {
    return activityKey(this.worker.id);
  }

  record(stream: string, kind: string, detail: string, extra: { ms?: number; audioMs?: number; model?: string } = {}): void {
    const event: ActivityEvent = { at: this.clock.now(), stream, kind, detail };
    if (extra.ms !== undefined) event.ms = Math.round(extra.ms);
    if (extra.audioMs !== undefined) event.audioMs = Math.round(extra.audioMs);
    if (extra.model !== undefined) event.model = extra.model;
    this.events.push(event);
    if (this.events.length > KEPT_EVENTS) this.events.splice(0, this.events.length - KEPT_EVENTS);
    this.touch();
  }

  setModel(model: string): void {
    if (model === this.model) return;
    this.model = model;
    this.touch();
  }

  // What was recorded so far, oldest first.
  recorded(): readonly ActivityEvent[] {
    return this.events;
  }

  // Forgets what was recorded, as once a person cleared it from the store.
  forget(): void {
    this.events = [];
  }

  // Writes what is left to write, then writes nothing more.
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopTimer?.();
    this.stopTimer = null;
    await this.writing;
    if (this.changed) await this.write();
  }

  private touch(): void {
    this.changed = true;
    if (this.closed || this.stopTimer !== null || this.writing !== null) return;
    const wait = Math.max(0, this.wroteAt + WRITE_EVERY_MS - this.clock.now());
    this.stopTimer = this.clock.later(wait, () => {
      this.stopTimer = null;
      void this.write();
    });
  }

  private write(): Promise<void> {
    this.changed = false;
    this.wroteAt = this.clock.now();
    const value: ActivityRecord = { workerId: this.worker.id, workerName: this.worker.title(), model: this.model, updatedAt: this.wroteAt, events: [...this.events] };
    const writing = this.store.putJson({ key: this.key, value }).then(() => undefined, () => undefined).then(() => {
      this.writing = null;
      if (this.changed) this.touch();
    });
    this.writing = writing;
    return writing;
  }
}

export const median = (values: readonly number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? (sorted[middle] as number) : Math.round(((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2);
};

export const DECODES = new Set(['partial', 'final']);
export const SLOW_FACTOR = 0.5;
export const SLOW_FINAL_MS = 1000;

// A step that took long enough to stand out: a decode that took more than
// half as long as the audio it decoded, a final that came more than a second
// after speech ended, or audio that arrived slower than it was spoken.
export function slow(event: ActivityEvent): boolean {
  if (event.ms === undefined) return false;
  if (DECODES.has(event.kind)) return event.audioMs !== undefined && event.audioMs > 0 && event.ms / event.audioMs > SLOW_FACTOR;
  if (event.kind === 'latency') return event.ms > SLOW_FINAL_MS;
  if (event.kind === 'audio') return event.audioMs !== undefined && event.ms > 0 && event.audioMs / event.ms < 0.9;
  return false;
}

export interface StreamSummary {
  stream: string;
  model: string;
  decodes: number;
  medianDecodeMs: number | null;
  medianFinalMs: number | null;
  // Audio that arrived for each second of wall time, from 0 to about 1.
  arrival: number | null;
}

// The latest live transcription in events, summed up; null before any.
export function summary(events: readonly ActivityEvent[], fallbackModel = ''): StreamSummary | null {
  const opened = events.filter((event) => event.kind === 'opened' && event.stream !== '').at(-1);
  const stream = opened?.stream ?? events.filter((event) => event.stream !== '').at(-1)?.stream;
  if (stream === undefined) return null;
  const own = events.filter((event) => event.stream === stream);
  const decodes = own.filter((event) => DECODES.has(event.kind) && event.ms !== undefined).map((event) => event.ms as number);
  const finals = own.filter((event) => event.kind === 'latency' && event.ms !== undefined).map((event) => event.ms as number);
  const audio = own.filter((event) => event.kind === 'audio' && event.ms !== undefined && event.audioMs !== undefined);
  const wall = audio.reduce((sum, event) => sum + (event.ms as number), 0);
  const heard = audio.reduce((sum, event) => sum + (event.audioMs as number), 0);
  return { stream, model: opened?.model ?? fallbackModel, decodes: decodes.length, medianDecodeMs: median(decodes), medianFinalMs: median(finals), arrival: wall > 0 ? heard / wall : null };
}

// When each event happened: for a live transcription's, the time since it
// opened; for the engine's, null, as it is shown by the clock.
export function sinceOpened(events: readonly ActivityEvent[]): (event: ActivityEvent) => number | null {
  const opened = new Map<string, number>();
  for (const event of events) if (event.stream !== '' && !opened.has(event.stream)) opened.set(event.stream, event.at);
  return (event) => (event.stream === '' ? null : event.at - (opened.get(event.stream) ?? event.at));
}

// What the store held at an activity key, as a record, or null.
export function activityOf(value: unknown): ActivityRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const held = value as Record<string, unknown>;
  if (typeof held.workerId !== 'string' || !Array.isArray(held.events)) return null;
  const events = held.events.filter((event): event is ActivityEvent => typeof event === 'object' && event !== null && typeof (event as ActivityEvent).at === 'number' && typeof (event as ActivityEvent).kind === 'string' && typeof (event as ActivityEvent).stream === 'string' && typeof (event as ActivityEvent).detail === 'string');
  return { workerId: held.workerId, workerName: typeof held.workerName === 'string' ? held.workerName : held.workerId, model: typeof held.model === 'string' ? held.model : '', updatedAt: typeof held.updatedAt === 'number' ? held.updatedAt : 0, events };
}
