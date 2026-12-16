import type { Store } from '../../application';
import type { Machine } from './machine.ts';

// The two logs kept of each Worker, a key and a cap each, so that the audio
// and the decoding, which never pause while someone speaks, push nothing out
// of what happened to what was said. Both together are written no more than
// four times a second.
export const LOGS = {
  // What happened to what was said, and to the engine itself.
  speech: { prefix: 'activity/', kept: 300, writeEveryMs: 300 },
  // The steady stream: the audio arriving, and every decode with its timing.
  decoding: { prefix: 'decoding/', kept: 300, writeEveryMs: 2000 },
} as const;
export type LogName = keyof typeof LOGS;

// Every kind of event the engine records, and the one log it is kept in. A
// failure is kept with what happened to speech, whichever step it came from.
export const KINDS = {
  preparing: 'speech',
  installing: 'speech',
  downloading: 'speech',
  downloaded: 'speech',
  loading: 'speech',
  ready: 'speech',
  freed: 'speech',
  switching: 'speech',
  settings: 'speech',
  disposed: 'speech',
  opened: 'speech',
  'speech-started': 'speech',
  'speech-ended': 'speech',
  queued: 'speech',
  skipped: 'speech',
  partial: 'speech',
  final: 'speech',
  latency: 'speech',
  flush: 'speech',
  'phrase-waiting': 'speech',
  'phrase-heard': 'speech',
  'phrase-elsewhere': 'speech',
  'phrase-stopped': 'speech',
  ended: 'speech',
  cancelled: 'speech',
  failed: 'speech',
  error: 'speech',
  audio: 'decoding',
  decoded: 'decoding',
} as const satisfies Record<string, LogName>;
export type Kind = keyof typeof KINDS;

// One thing the engine did, for a person to see where time goes. stream is
// the live transcription's own short id, or '' for the engine itself.
export interface ActivityEvent {
  at: number;
  stream: string;
  kind: string;
  detail: string;
  // When its live transcription opened, which may be long past what is kept.
  openedAt?: number;
  // How long it took, when it took time.
  ms?: number;
  // The audio it concerns: decoded, or arrived.
  audioMs?: number;
  // The model a live transcription opened with, or a decode was made with.
  model?: string;
}

export type Extra = Pick<ActivityEvent, 'openedAt' | 'ms' | 'audioMs' | 'model'>;

// What the store keeps of one log of one Worker, at logKey(name, workerId).
export interface ActivityRecord {
  workerId: string;
  workerName: string;
  model: string;
  updatedAt: number;
  events: ActivityEvent[];
}

export const logKey = (name: LogName, workerId: string): string => `${LOGS[name].prefix}${workerId.replace(/[^A-Za-z0-9._-]/g, '_') || '_'}`;

type Clock = Pick<Machine, 'now' | 'later'>;
interface Placed {
  id: string;
  title(): string;
}

// What the engine does on one Worker, each event in the log its kind belongs
// to.
export class Activity {
  readonly logs: Readonly<Record<LogName, ActivityLog>>;

  constructor(store: Store, clock: Clock, worker: Placed) {
    this.logs = { speech: new ActivityLog('speech', store, clock, worker), decoding: new ActivityLog('decoding', store, clock, worker) };
  }

  record(stream: string, kind: Kind, detail: string, extra: Extra = {}): void {
    this.logs[KINDS[kind]].record(stream, kind, detail, extra);
  }

  setModel(model: string): void {
    for (const log of Object.values(this.logs)) log.setModel(model);
  }

  // Writes what is left to write of each, then writes nothing more.
  async close(): Promise<void> {
    await Promise.all(Object.values(this.logs).map((log) => log.close()));
  }
}

// One log of one Worker: its last events in memory, written to the store at
// most as often as LOGS says, and only once something changed.
export class ActivityLog {
  private events: ActivityEvent[] = [];
  private model = '';
  private changed = false;
  private writing: Promise<void> | null = null;
  private stopTimer: (() => void) | null = null;
  private wroteAt = Number.NEGATIVE_INFINITY;
  private closed = false;
  private readonly name: LogName;
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly worker: Placed;

  constructor(name: LogName, store: Store, clock: Clock, worker: Placed) {
    this.name = name;
    this.store = store;
    this.clock = clock;
    this.worker = worker;
  }

  get key(): string {
    return logKey(this.name, this.worker.id);
  }

  record(stream: string, kind: string, detail: string, extra: Extra = {}): void {
    const { kept } = LOGS[this.name];
    const event: ActivityEvent = { at: this.clock.now(), stream, kind, detail };
    if (extra.openedAt !== undefined) event.openedAt = extra.openedAt;
    if (extra.ms !== undefined) event.ms = Math.round(extra.ms);
    if (extra.audioMs !== undefined) event.audioMs = Math.round(extra.audioMs);
    if (extra.model !== undefined) event.model = extra.model;
    this.events.push(event);
    if (this.events.length > kept) this.events.splice(0, this.events.length - kept);
    this.touch();
  }

  // Written with the events it goes with: a log of nothing is not written.
  setModel(model: string): void {
    if (model === this.model) return;
    this.model = model;
    if (this.events.length > 0) this.touch();
  }

  // What was recorded so far, oldest first.
  recorded(): readonly ActivityEvent[] {
    return this.events;
  }

  // Forgets what was recorded, as once a person cleared it from the store;
  // nothing is written until something happens again.
  forget(): void {
    this.events = [];
    this.changed = false;
    this.stopTimer?.();
    this.stopTimer = null;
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
    const wait = Math.max(0, this.wroteAt + LOGS[this.name].writeEveryMs - this.clock.now());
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

export const SLOW_FACTOR = 0.5;
export const SLOW_FINAL_MS = 1000;

// A step that took long enough to stand out: a decode that took more than
// half as long as the audio it decoded, a final that came more than a second
// after speech ended, or audio that arrived slower than it was spoken.
export function slow(event: ActivityEvent): boolean {
  if (event.ms === undefined) return false;
  if (event.kind === 'decoded') return event.audioMs !== undefined && event.audioMs > 0 && event.ms / event.audioMs > SLOW_FACTOR;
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

// When each live transcription in events opened: as its events say, else when
// the first of them still kept happened. Those that opened first come first.
function openings(events: readonly ActivityEvent[]): Map<string, number> {
  const opened = new Map<string, number>();
  for (const event of events) if (event.stream !== '' && !opened.has(event.stream)) opened.set(event.stream, event.openedAt ?? event.at);
  return new Map([...opened].sort(([, a], [, b]) => a - b));
}

// The live transcription in events that opened last, summed up with what
// this log holds of it; null before any.
export function summary(events: readonly ActivityEvent[], fallbackModel = ''): StreamSummary | null {
  const stream = [...openings(events).keys()].at(-1);
  if (stream === undefined) return null;
  const own = events.filter((event) => event.stream === stream);
  const decodes = own.filter((event) => event.kind === 'decoded' && event.ms !== undefined).map((event) => event.ms as number);
  const finals = own.filter((event) => event.kind === 'latency' && event.ms !== undefined).map((event) => event.ms as number);
  const audio = own.filter((event) => event.kind === 'audio' && event.ms !== undefined && event.audioMs !== undefined);
  const wall = audio.reduce((sum, event) => sum + (event.ms as number), 0);
  const heard = audio.reduce((sum, event) => sum + (event.audioMs as number), 0);
  const model = own.filter((event) => event.model !== undefined).at(-1)?.model ?? fallbackModel;
  return { stream, model, decodes: decodes.length, medianDecodeMs: median(decodes), medianFinalMs: median(finals), arrival: wall > 0 ? heard / wall : null };
}

// When each event happened: for a live transcription's, the time since it
// opened; for the engine's, null, as it is shown by the clock.
export function sinceOpened(events: readonly ActivityEvent[]): (event: ActivityEvent) => number | null {
  const opened = openings(events);
  return (event) => (event.stream === '' ? null : event.at - (opened.get(event.stream) ?? event.at));
}

const isEvent = (event: unknown): event is ActivityEvent => typeof event === 'object' && event !== null && typeof (event as ActivityEvent).at === 'number' && typeof (event as ActivityEvent).kind === 'string' && typeof (event as ActivityEvent).stream === 'string' && typeof (event as ActivityEvent).detail === 'string';

// Whether a kind belongs in the log named. An earlier version kept both logs
// as one under the speech log's key, so what it holds of the other is left
// out of it.
const belongs = (kind: string, name: LogName): boolean => !Object.hasOwn(KINDS, kind) || KINDS[kind as Kind] === name;

// What the store held at a key of the log named, as a record, or null.
export function activityOf(value: unknown, name: LogName): ActivityRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const held = value as Record<string, unknown>;
  if (typeof held.workerId !== 'string' || !Array.isArray(held.events)) return null;
  const events = held.events.filter(isEvent).filter((event) => belongs(event.kind, name));
  return { workerId: held.workerId, workerName: typeof held.workerName === 'string' ? held.workerName : held.workerId, model: typeof held.model === 'string' ? held.model : '', updatedAt: typeof held.updatedAt === 'number' ? held.updatedAt : 0, events };
}
