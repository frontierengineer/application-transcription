import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Remote } from '../src/files.ts';
import type { Machine } from '../src/machine.ts';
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
  vadConfigs: object[];
  recognizerConfigs: object[];
  heardAs: (samples: number) => string;
}

export function fakeSherpa(): FakeSherpa {
  const sherpa: FakeSherpa = {
    decoded: [],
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
            await new Promise((resolve) => { setTimeout(resolve, 5); });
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

export interface Harness {
  base: string;
  machine: Machine;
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
  return { base, machine, sherpa, served, fetched, directories };
}

export const contextOf = (h: Harness) => ({ directories: h.directories }) as never;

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
