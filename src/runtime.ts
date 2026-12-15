import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homeOf, lastLines, locateNpm, type Machine, messageOf, run } from './machine.ts';

// sherpa-onnx runs the models and the voice activity detector. Its Node package carries a prebuilt addon for
// each platform, so it is installed on the worker itself, with npm, rather
// than bundled by the Host, which may be another platform.
export const SHERPA_ONNX_VERSION = '2.0.3';
const PACKAGE = 'sherpa-onnx-node';
const SUPPORTED = new Set(['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'win32-x64', 'win32-ia32', 'win32-arm64']);
const INSTALL_TIMEOUT_MILLISECONDS = 10 * 60 * 1000;

export interface Waveform {
  samples: Float32Array;
  sampleRate: number;
}

export interface RecognizerStream {
  acceptWaveform(waveform: Waveform): void;
}

export interface Recognizer {
  createStream(): RecognizerStream;
  decodeAsync(stream: RecognizerStream): Promise<unknown>;
  getResult(stream: RecognizerStream): { text: string };
}

export interface SpeechSegment {
  start: number;
  samples: Float32Array;
}

export interface Vad {
  acceptWaveform(samples: Float32Array): void;
  isDetected(): boolean;
  isEmpty(): boolean;
  front(enableExternalBuffer?: boolean): SpeechSegment;
  pop(): void;
  flush(): void;
  reset(): void;
}

export interface KeywordStream {
  acceptWaveform(waveform: Waveform): void;
}

// What the keyword model heard: the phrase, '' while none, and when each piece
// of it was, in seconds since the stream began.
export interface KeywordResult {
  keyword: string;
  timestamps: readonly number[];
}

export interface KeywordSpotter {
  createStream(): KeywordStream;
  isReady(stream: KeywordStream): boolean;
  decode(stream: KeywordStream): void;
  getResult(stream: KeywordStream): KeywordResult;
}

// What of sherpa-onnx-node the engines use.
export interface Sherpa {
  KeywordSpotter: new (config: object) => KeywordSpotter;
  OfflineRecognizer: { createAsync(config: object): Promise<Recognizer> };
  Vad: new (config: object, bufferSizeInSeconds: number) => Vad;
}

export type Loaded = { ok: true; sherpa: Sherpa } | { ok: false; reason: string };

// One install at a time for each directory: every placement of this
// application on a worker shares it.
const installing = new Map<string, Promise<Loaded>>();

async function installedVersion(prefix: string): Promise<string | null> {
  try {
    const { version } = JSON.parse(await readFile(join(prefix, 'node_modules', PACKAGE, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}

async function install(machine: Machine, prefix: string, report: (reason: string) => void): Promise<Loaded> {
  if (!SUPPORTED.has(`${machine.platform}-${machine.arch}`)) return { ok: false, reason: `sherpa-onnx offers no runtime for ${machine.platform} on ${machine.arch}` };
  if ((await installedVersion(prefix)) !== SHERPA_ONNX_VERSION) {
    report('Installing the speech runtime, sherpa-onnx, on this worker.');
    const npm = await locateNpm(machine);
    if (npm === null) return { ok: false, reason: 'npm is not on this worker, and the speech runtime is installed with it' };
    const ran = await run(machine, npm, ['install', '--prefix', prefix, '--no-audit', '--no-fund', '--no-update-notifier', '--loglevel=error', `${PACKAGE}@${SHERPA_ONNX_VERSION}`], { cwd: homeOf(machine), timeoutMilliseconds: INSTALL_TIMEOUT_MILLISECONDS });
    if (ran.error !== null) return { ok: false, reason: `installing sherpa-onnx with npm did not finish: ${ran.error}` };
    if (ran.code !== 0) return { ok: false, reason: `installing sherpa-onnx with npm did not finish: ${lastLines(ran.stderr || ran.stdout) || `npm exited with code ${ran.code}`}` };
  }
  try {
    return { ok: true, sherpa: machine.load(prefix, PACKAGE) as Sherpa };
  } catch (thrown) {
    return { ok: false, reason: `the speech runtime did not load: ${messageOf(thrown)}` };
  }
}

// sherpa-onnx, installed under directory if it is not there yet, and loaded.
export function sherpaOnnx(machine: Machine, directory: string, report: (reason: string) => void): Promise<Loaded> {
  const prefix = join(directory, `sherpa-onnx-${SHERPA_ONNX_VERSION}`);
  const running = installing.get(prefix);
  if (running !== undefined) return running;
  const started = install(machine, prefix, report).then((loaded) => {
    if (!loaded.ok) installing.delete(prefix);
    return loaded;
  });
  installing.set(prefix, started);
  return started;
}
