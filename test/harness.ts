import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Methods, Result, Store, StoreChange, Subscription } from '../../application';
import type { Remote } from '../src/files.ts';
import type { Machine } from '../src/machine.ts';
import type { Model } from '../src/models.ts';
import type { PhraseFiles } from '../src/phrases/model.ts';
import { type Subscriber, Waiting } from '../src/phrases/waiting.ts';
import type { KeywordResult, KeywordSpotter, KeywordStream, Recognizer, RecognizerStream, Sherpa, SpeechSegment, Vad, Waveform } from '../src/runtime.ts';

export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

export function remoteOf(name: string, text: string): { remote: Remote; bytes: Uint8Array } {
  const bytes = new TextEncoder().encode(text);
  return { remote: { name, url: `https://models.test/${name}`, bytes: bytes.length, sha256: sha256(bytes) }, bytes };
}

const LOUD = 0.05;
const DETECTED_AFTER = 8;
const ENDED_AFTER = 16;

// Stands in for Silero: a window is speech when it is loud; speech is
// detected after 8 loud windows, and a segment ends after 16 quiet ones.
export class FakeVad implements Vad {
  private heard: number[] = [];
  private loudRun = 0;
  private quietRun = 0;
  private detected = false;
  private start = 0;
  private lastLoud = 0;
  private segments: SpeechSegment[] = [];

  acceptWaveform(samples: Float32Array): void {
    const at = this.heard.length;
    this.heard.push(...samples);
    const rms = Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
    if (rms >= LOUD) {
      if (this.loudRun === 0 && !this.detected) this.start = at;
      this.loudRun += 1;
      this.quietRun = 0;
      this.lastLoud = at + samples.length;
      if (this.loudRun >= DETECTED_AFTER) this.detected = true;
      return;
    }
    this.quietRun += 1;
    if (!this.detected) this.loudRun = 0;
    if (this.detected && this.quietRun >= ENDED_AFTER) this.cut(this.lastLoud);
  }

  private cut(end: number): void {
    this.segments.push({ start: this.start, samples: Float32Array.from(this.heard.slice(this.start, end)) });
    this.detected = false;
    this.loudRun = 0;
  }

  isDetected(): boolean { return this.detected; }
  isEmpty(): boolean { return this.segments.length === 0; }
  front(): SpeechSegment { return this.segments[0] as SpeechSegment; }
  pop(): void { this.segments.shift(); }
  flush(): void { if (this.detected) this.cut(this.lastLoud); }
  reset(): void {
    this.segments = [];
    this.detected = false;
    this.loudRun = 0;
  }
}

// How loud a tone stands for the first phrase a spotter was given, which is
// heard once it has lasted for six windows and is over.
export const PHRASE = 0.25;
const PHRASE_WINDOWS = 6;

class FakeSpotter implements KeywordSpotter {
  private readonly name: string;
  private readonly streams = new WeakMap<KeywordStream, { waiting: Float32Array[]; windows: number; run: number; last: number; result: KeywordResult }>();

  constructor(config: object) {
    this.name = /@(\S+)/.exec(readFileSync((config as { keywordsFile: string }).keywordsFile, 'utf8'))?.[1] ?? '';
  }

  createStream(): KeywordStream {
    const stream: KeywordStream = { acceptWaveform: ({ samples }) => { this.streams.get(stream)?.waiting.push(samples); } };
    this.streams.set(stream, { waiting: [], windows: 0, run: 0, last: 0, result: { keyword: '', timestamps: [] } });
    return stream;
  }
  isReady(stream: KeywordStream): boolean { return (this.streams.get(stream)?.waiting.length ?? 0) > 0; }
  decode(stream: KeywordStream): void {
    const held = this.streams.get(stream);
    const samples = held?.waiting.shift();
    if (held === undefined || samples === undefined) return;
    held.windows += 1;
    const rms = Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length) * Math.SQRT2;
    if (Math.abs(rms - PHRASE) < 0.05) {
      held.run += 1;
      held.last = (held.windows * samples.length) / 16000;
      return;
    }
    if (held.run >= PHRASE_WINDOWS) held.result = { keyword: this.name, timestamps: [held.last] };
    held.run = 0;
  }
  getResult(stream: KeywordStream): KeywordResult { return this.streams.get(stream)?.result ?? { keyword: '', timestamps: [] }; }
}

// The keyword model's own files, its pieces written as the real one's are.
export function fakePhraseFiles(pieces: Readonly<Record<string, number>>, unknown: readonly string[] = []): { files: PhraseFiles; served: { remote: Remote; bytes: Uint8Array }[] } {
  const own = (name: string, bytes: Uint8Array): { remote: Remote; bytes: Uint8Array } => ({ remote: { name, url: `https://models.test/${name}`, bytes: bytes.length, sha256: sha256(bytes) }, bytes });
  const model = Buffer.concat(Object.entries(pieces).map(([text, score]) => {
    const name = Buffer.from(text);
    const value = Buffer.alloc(4);
    value.writeFloatLE(score);
    const piece = Buffer.concat([Buffer.from([0x0a, name.length]), name, Buffer.from([0x15]), value, Buffer.from([0x18, 1])]);
    return Buffer.concat([Buffer.from([0x0a, piece.length]), piece]);
  }));
  const text = (name: string, contents: string) => own(name, new TextEncoder().encode(contents));
  const encoder = text('encoder.onnx', 'the encoder');
  const decoder = text('decoder.onnx', 'the decoder');
  const joiner = text('joiner.onnx', 'the joiner');
  const tokens = text('tokens.txt', Object.keys(pieces).filter((piece) => !unknown.includes(piece)).map((piece, index) => `${piece} ${index}`).join('\n'));
  const cuts = own('bpe.model', new Uint8Array(model));
  return { files: { encoder: encoder.remote, decoder: decoder.remote, joiner: joiner.remote, tokens: tokens.remote, pieces: cuts.remote }, served: [encoder, decoder, joiner, tokens, cuts] };
}

// What the real model has of "hey frontier" and around it, with its scores.
export const PIECES = { '▁HE': -5.2, '▁HEY': -9.1, 'Y': -4.1, '▁F': -5.6, '▁FR': -7.2, 'R': -4.4, 'ON': -5.9, 'O': -4.6, 'N': -4.2, 'T': -3.9, 'I': -4, 'ER': -4.8, 'E': -3.5, '▁': -3, 'H': -5, 'F': -5.5, 'Q': -9, '▁GO': -6 };

export interface FakeSherpa extends Sherpa {
  decoded: number[];
  // How long each decode takes, in ms.
  decodeMs: number;
  vadConfigs: object[];
  recognizerConfigs: object[];
  spotterConfigs: object[];
  heardAs: (samples: number) => string;
}

export function fakeSherpa(): FakeSherpa {
  const sherpa: FakeSherpa = {
    decoded: [],
    decodeMs: 5,
    vadConfigs: [],
    recognizerConfigs: [],
    spotterConfigs: [],
    heardAs: (samples) => `heard ${Math.round(samples / 16)} ms`,
    OfflineRecognizer: {
      async createAsync(config: object): Promise<Recognizer> {
        sherpa.recognizerConfigs.push(config);
        const held = new WeakMap<RecognizerStream, Waveform>();
        return {
          createStream() {
            const stream: RecognizerStream = { acceptWaveform: (waveform) => { held.set(stream, waveform); } };
            return stream;
          },
          async decodeAsync(stream) {
            await new Promise((resolve) => { setTimeout(resolve, sherpa.decodeMs); });
            sherpa.decoded.push(held.get(stream)?.samples.length ?? 0);
          },
          getResult(stream) { return { text: ` ${sherpa.heardAs(held.get(stream)?.samples.length ?? 0)} ` }; },
        };
      },
    },
    Vad: class extends FakeVad {
      constructor(config: object) {
        super();
        sherpa.vadConfigs.push(config);
      }
    },
    KeywordSpotter: class extends FakeSpotter {
      constructor(config: object) {
        super(config);
        sherpa.spotterConfigs.push(config);
      }
    },
  };
  return sherpa;
}

// Stands in for the application's store: JSON only, every write kept in
// `writes` with its moment, every watcher told of each change.
export class FakeStore {
  readonly values = new Map<string, unknown>();
  readonly writes: { key: string; value: unknown; at: number }[] = [];
  private readonly watchers = new Set<{ prefix: string; handler: (change: StoreChange) => void }>();
  // A test sets it to make every read answer this Failure.
  failReads: string | null = null;

  async getJson<T>(key: string): Promise<Result<T | null>> {
    if (this.failReads !== null) return { ok: false, message: this.failReads, retriable: true };
    return { ok: true, value: this.values.has(key) ? (structuredClone(this.values.get(key)) as T) : null };
  }

  async putJson(options: { key: string; value: unknown }): Promise<Result> {
    const value = structuredClone(options.value);
    this.values.set(options.key, value);
    this.writes.push({ key: options.key, value, at: Date.now() });
    this.tell({ key: options.key, kind: 'written' });
    return { ok: true, value: undefined };
  }

  async delete(key: string): Promise<Result> {
    this.values.delete(key);
    this.tell({ key, kind: 'deleted' });
    return { ok: true, value: undefined };
  }

  async list(prefix: string): Promise<Result<string[]>> {
    return { ok: true, value: [...this.values.keys()].filter((key) => key.startsWith(prefix)).sort() };
  }

  watch(prefix: string, handler: (change: StoreChange) => void): Subscription {
    const watcher = { prefix, handler };
    this.watchers.add(watcher);
    return { unsubscribe: () => { this.watchers.delete(watcher); } };
  }

  get watching(): number {
    return this.watchers.size;
  }

  private tell(change: StoreChange): void {
    for (const { prefix, handler } of [...this.watchers]) if (change.key.startsWith(prefix)) handler(change);
  }
}

export const storeOf = (store: FakeStore): Store => store as unknown as Store;

// A model whose files say what they are, run as Whisper is.
export function fakeModel(id: string, title = id): { model: Model; served: { remote: Remote; bytes: Uint8Array }[] } {
  const names = [`${id}-encoder.onnx`, `${id}-decoder.onnx`, `${id}-tokens.txt`];
  const served = names.map((name) => remoteOf(name, `the contents of ${id}'s ${name}`));
  const [encoder, decoder, tokens] = names as [string, string, string];
  return { model: { id, title, about: `${title} for tests.`, license: 'MIT', files: served.map(({ remote }) => remote), recipe: { kind: 'whisper', encoder, decoder, tokens } }, served };
}

export const FAKE_SILERO = remoteOf('silero_vad.onnx', 'the contents of silero_vad.onnx');

export const APPLICATION = 'github.com/frontierengineer/application-transcription';

// A subscription as a method has it, whose messages go to handler, and whose
// end, from either side, is told once.
export function subscriberOf<Message>(handler: (message: Message) => void): { subscriber: Subscriber<Message>; end: () => void; ended: () => boolean } {
  const callbacks: (() => void)[] = [];
  let over = false;
  const end = (): void => {
    if (over) return;
    over = true;
    for (const callback of callbacks) callback();
  };
  return {
    subscriber: {
      publish: async (message) => {
        if (over) return { ok: false, message: 'the subscription ended', retriable: false };
        handler(structuredClone(message));
        return { ok: true, value: undefined };
      },
      end,
      onEnd: (callback) => {
        callbacks.push(callback);
        return { unsubscribe() {} };
      },
    },
    end,
    ended: () => over,
  };
}

// The methods of Transcription as its own bundles and any application call
// them, answered by the host given.
export const methodsOf = (waiting: Waiting): Methods => ({
  call: async (_application: string, method: string, input: Record<string, unknown>) => {
    if (method !== 'report-phrase') throw new Error(`no method ${method}`);
    const answer = waiting.report(structuredClone(input));
    return 'ok' in answer ? answer : { ok: true, value: answer };
  },
  subscribe: async (_application: string, method: string, input: Record<string, unknown>, handler: (message: never) => void) => {
    const { subscriber, end } = subscriberOf(handler as (message: unknown) => void);
    const refused = method === 'serve-phrases' ? waiting.serve(input.id, subscriber) : await waiting.wait(input, subscriber);
    return refused ?? { ok: true, value: { unsubscribe: end } };
  },
}) as Methods;

export interface Harness {
  base: string;
  machine: Machine;
  store: FakeStore;
  // Transcription's own host, and what the engine asks of it.
  waiting: Waiting;
  methods: Methods;
  sherpa: FakeSherpa;
  served: Map<string, Uint8Array>;
  fetched: { url: string; range: string | null }[];
  directories: { private: string; scratch: string; placed: string };
}

// A worker with sherpa-onnx already installed, whose network serves only
// what a test puts in `served`.
export function harness(options: { installed?: boolean } = {}): Harness {
  const base = mkdtempSync(join(tmpdir(), 'transcription-'));
  const directories = { private: join(base, 'private'), scratch: join(base, 'scratch'), placed: join(base, 'placed') };
  if (options.installed !== false) {
    const installed = join(directories.private, 'sherpa-onnx-2.0.3', 'node_modules', 'sherpa-onnx-node');
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, 'package.json'), JSON.stringify({ name: 'sherpa-onnx-node', version: '2.0.3' }));
  }
  const sherpa = fakeSherpa();
  const served = new Map<string, Uint8Array>();
  const fetched: Harness['fetched'] = [];
  const machine: Machine = {
    env: { PATH: '' },
    platform: 'linux',
    arch: 'x64',
    execPath: join(base, 'no-node', 'node'),
    cores: 4,
    now: () => Date.now(),
    fetch: async (input, init) => {
      const url = String(input);
      const range = new Headers(init?.headers).get('range');
      fetched.push({ url, range });
      const body = served.get(url);
      if (body === undefined) return new Response('missing', { status: 404 });
      const from = range === null ? 0 : Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0);
      return new Response(body.slice(from), { status: from > 0 ? 206 : 200 });
    },
    later: (ms, fn) => {
      const timer = setTimeout(fn, ms);
      timer.unref();
      return () => clearTimeout(timer);
    },
    load: () => sherpa,
  };
  served.set(FAKE_SILERO.remote.url, FAKE_SILERO.bytes);
  const waiting = new Waiting();
  return { base, machine, store: new FakeStore(), waiting, methods: methodsOf(waiting), sherpa, served, fetched, directories };
}

export const contextOf = (h: Harness) => ({ applicationId: APPLICATION, methods: h.methods, directories: h.directories, store: h.store, currentWorker: { id: 'worker-1', title: () => 'Laptop', isConnected: () => true } }) as never;

export async function eventually<T>(what: string, check: () => T | null | undefined | false, ms = 3000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = check();
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${ms} ms`);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
}

// PCM16 at 16 kHz: a tone as loud as given for ms milliseconds.
export function pcm(ms: number, loudness: number): Uint8Array {
  const samples = (16000 * ms) / 1000;
  const audio = new Uint8Array(samples * 2);
  const view = new DataView(audio.buffer);
  for (let n = 0; n < samples; n += 1) view.setInt16(n * 2, Math.round(Math.sin((2 * Math.PI * 220 * n) / 16000) * loudness * 32767), true);
  return audio;
}
