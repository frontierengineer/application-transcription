// Tries a model for real on this machine, as a worker would run it:
// sherpa-onnx installed with npm, the model downloaded and checked, and each
// WAV file given (16-bit PCM, one channel, at any rate) fed to it as a
// surface's microphone would, at 16 kHz, a tenth of a second at a time,
// with a second of silence before and two after. It prints what the model
// heard of each, with how long each decode took, and fails when it heard
// nothing, or not every word after --expect.
//
//   node scripts/try.ts <directory> <file.wav> [...] [--model <id>] [--expect "words heard"]
//
// The model is Whisper base.en unless --model names another of src/models.ts.
// The directory keeps the runtime and the model, so a second run downloads
// nothing; another model in it is removed once the one tried is ready.

import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SpeechTranscriberEvent, SpeechTranscriberStream } from '../../application';
import { type ActivityRecord, type LogName, logKey, LOGS } from '../src/activity.ts';
import { realMachine } from '../src/machine.ts';
import { MODELS } from '../src/models.ts';
import { DEFAULTS, SETTINGS_KEY } from '../src/settings.ts';
import { transcriber } from '../src/transcriber.ts';

const args = process.argv.slice(2);
const option = (name: string): string | null => {
  const at = args.indexOf(name);
  if (at === -1) return null;
  const [, value] = args.splice(at, 2);
  return value ?? '';
};
const expected = (option('--expect') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
const model = option('--model') ?? DEFAULTS.model;
const [directory, ...files] = args;
if (!directory || files.length === 0 || !MODELS.some(({ id }) => id === model)) {
  console.error('usage: node scripts/try.ts <directory> <file.wav> [...] [--model <id>] [--expect "words heard"]');
  console.error(`models: ${MODELS.map(({ id }) => id).join(', ')}`);
  process.exit(2);
}
for (const each of ['private', 'scratch', 'placed']) mkdirSync(join(directory, each), { recursive: true });

const say = (line: string): void => { console.log(`${new Date().toISOString().slice(11, 19)} ${line}`); };
// The store the worker would have: the settings naming the model, and the
// activity it writes, kept here to print.
const kept = new Map<string, unknown>([[SETTINGS_KEY, { model }]]);
const store = {
  getJson: async (key: string) => ({ ok: true, value: kept.get(key) ?? null }),
  putJson: async ({ key, value }: { key: string; value: unknown }) => {
    kept.set(key, value);
    return { ok: true, value: undefined };
  },
  watch: () => ({ unsubscribe: () => undefined }),
};
const context = { directories: { private: join(directory, 'private'), scratch: join(directory, 'scratch'), placed: join(directory, 'placed') }, store, currentWorker: { id: 'try', title: () => 'This machine', isConnected: () => true } };
const engine = transcriber(context as never, realMachine);
const title = MODELS.find(({ id }) => id === model)?.title ?? model;

let last = '';
for (;;) {
  const probed = (await engine.probe()) as { ready?: boolean; reason?: string };
  if (probed.ready === true) break;
  const reason = probed.reason ?? JSON.stringify(probed);
  if (reason.split(':')[0] !== last.split(':')[0]) say(`${title}: ${reason}`);
  if (/did not finish/.test(reason)) throw new Error(reason);
  last = reason;
  await new Promise((resolve) => { setTimeout(resolve, 1000); });
}
const logged = (name: LogName): ActivityRecord['events'] => (kept.get(logKey(name, 'try')) as ActivityRecord | undefined)?.events ?? [];
const activity = (): ActivityRecord['events'] => [...logged('speech'), ...logged('decoding')].sort((a, b) => a.at - b.at);
// Once this has passed, what was recorded is in the store.
const written = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 50 + Math.max(...Object.values(LOGS).map((log) => log.writeEveryMs))); });
await written();
say(`${title} is ready: ${activity().filter((event) => event.kind === 'ready').at(-1)?.detail ?? ''}`);

// The samples of a 16-bit PCM WAV of one channel, and their rate.
const samplesOf = (file: string): { samples: Int16Array; rate: number } => {
  const bytes = readFileSync(file);
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') throw new Error(`${file} is not a WAV file`);
  let rate = 0;
  for (let at = 12; at + 8 <= bytes.length;) {
    const id = bytes.toString('ascii', at, at + 4);
    const size = bytes.readUInt32LE(at + 4);
    if (id === 'fmt ') {
      if (bytes.readUInt16LE(at + 8) !== 1 || bytes.readUInt16LE(at + 10) !== 1 || bytes.readUInt16LE(at + 22) !== 16) throw new Error(`${file} is not 16-bit PCM of one channel`);
      rate = bytes.readUInt32LE(at + 12);
    }
    if (id === 'data') {
      const data = bytes.subarray(at + 8, at + 8 + size);
      return { samples: new Int16Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.length)), rate };
    }
    at += 8 + size + (size % 2);
  }
  throw new Error(`${file} holds no audio`);
};

const words = (text: string): string[] => text.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
let failed = false;
for (const file of files) {
  const { samples, rate } = samplesOf(file);
  const resampled = new Int16Array(Math.floor((samples.length * 16000) / rate));
  for (let n = 0; n < resampled.length; n += 1) resampled[n] = samples[Math.floor((n * rate) / 16000)] ?? 0;
  const silence = new Int16Array(16000);
  const heard = new Uint8Array(Buffer.concat([Buffer.from(silence.buffer), Buffer.from(resampled.buffer), Buffer.from(silence.buffer), Buffer.from(silence.buffer)]));

  const events: SpeechTranscriberEvent[] = [];
  const began = Date.now();
  const live = (await engine.open({ language: 'en-US', publish: async (event) => { events.push(event); return { ok: true, value: undefined }; }, fail: (failure) => { throw new Error(failure.message); } })) as SpeechTranscriberStream;
  for (let at = 0; at < heard.length; at += 3200) {
    await live.write(heard.slice(at, at + 3200));
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  await live.end();
  const finals = events.filter((event): event is Extract<SpeechTranscriberEvent, { kind: 'final' }> => event.kind === 'final');
  const text = finals.map((final) => final.text).join(' ');
  say(`${file}, in ${Date.now() - began} ms of listening: ${events.map((event) => event.kind).join(', ')}`);
  say(`  "${text}"`);
  await written();
  const stream = activity().filter((event) => event.kind === 'opened').at(-1)?.stream;
  for (const event of activity().filter((each) => each.stream === stream && ['queued', 'decoded', 'partial', 'final', 'latency'].includes(each.kind))) say(`  ${event.kind}: ${event.detail}`);
  const missing = expected.filter((word) => !words(text).includes(word));
  if (finals.length === 0 || missing.length > 0) {
    failed = true;
    say(`  NOT HEARD: ${missing.join(', ') || 'anything'}`);
  }
}
await engine.dispose?.();
process.exit(failed ? 1 : 0);
