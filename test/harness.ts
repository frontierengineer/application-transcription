import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Result, Store, StoreChange, Subscription } from '../../application';
import type { Remote } from '../src/files.ts';
import type { Machine } from '../src/machine.ts';
import type { Model } from '../src/models.ts';
import type { Recognizer, RecognizerStream, Sherpa, SpeechSegment, Vad, Waveform } from '../src/runtime.ts';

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
}

export interface FakeSherpa extends Sherpa {
  decoded: number[];
  // How long each decode takes, in ms.
  decodeMs: number;
  vadConfigs: object[];
  recognizerConfigs: object[];
  heardAs: (samples: number) => string;
}

export function fakeSherpa(): FakeSherpa {
  const sherpa: FakeSherpa = {
    decoded: [],
    decodeMs: 5,
    vadConfigs: [],
    recognizerConfigs: [],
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

export interface Harness {
  base: string;
  machine: Machine;
  store: FakeStore;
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
  return { base, machine, store: new FakeStore(), sherpa, served, fetched, directories };
}

export const contextOf = (h: Harness) => ({ directories: h.directories, store: h.store, currentWorker: { id: 'worker-1', title: () => 'Laptop', isConnected: () => true } }) as never;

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
