import { join } from 'node:path';
import type { SpeechTranscriberContext, SpeechTranscriberEvent, SpeechTranscriberImplementation, SpeechTranscriberOpenInput, SpeechTranscriberStream } from '../../application';
import { fetchAll, megabytes, present, type Remote } from './files.ts';
import { type Machine, messageOf } from './machine.ts';
import { floatOf } from './pcm.ts';
import { Preparation, Serial } from './preparing.ts';
import { type Recognizer, type Sherpa, type SpeechSegment, sherpaOnnx } from './runtime.ts';

const english = (language: string): boolean => /^en(-|$)/i.test(language);

const WHISPER = 'https://huggingface.co/csukuangfj/sherpa-onnx-whisper-distil-large-v3/resolve/589fe9a7ce0ca4f026841dd4ca073f8dbd09d5b8';

// Whisper distil-large-v3, quantized, and Silero's voice activity detector,
// which tells it when someone speaks: Whisper alone, given silence or noise,
// makes up words.
export const WHISPER_FILES: readonly Remote[] = [
  { name: 'distil-large-v3-encoder.int8.onnx', url: `${WHISPER}/distil-large-v3-encoder.int8.onnx`, bytes: 668147591, sha256: 'b4220a4b837a6d32d2b1e37fbe01123f511655bce92321691385728b49f5ea76' },
  { name: 'distil-large-v3-decoder.int8.onnx', url: `${WHISPER}/distil-large-v3-decoder.int8.onnx`, bytes: 314871757, sha256: 'c7b673da3cda2a0ef3f97c1c26a47ed9879a387cf15a59aca907ee08eb6a6a5b' },
  { name: 'distil-large-v3-tokens.txt', url: `${WHISPER}/distil-large-v3-tokens.txt`, bytes: 816730, sha256: 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126' },
  { name: 'silero_vad.onnx', url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx', bytes: 643854, sha256: '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6' },
];

const RATE = 16000;
const WINDOW = 512;
// The detector says speech has begun once it has heard a quarter of a second
// of it, so it began about that long before.
const MIN_SPEECH_SECONDS = 0.25;
const LAG = MIN_SPEECH_SECONDS * RATE + WINDOW;
// A pause this long settles what was said.
const MIN_SILENCE_SECONDS = 0.5;
const MAX_SPEECH_SECONDS = 20;
const KEPT = 30 * RATE;
const FIRST_PARTIAL_EVERY = RATE;

interface Whisper {
  sherpa: Sherpa;
  recognizer: Recognizer;
  vadModel: string;
  // Whisper decodes one piece of speech at a time, for every live
  // transcription on this worker.
  decoding: Serial;
}

// What Whisper made of silence or noise it was handed anyway: nothing, or
// only a bracketed sound such as [Music].
const nothingSaid = (text: string): boolean => /^[\s\p{P}]*$/u.test(text) || /^[[(][^\])]*[\])]$/.test(text);

function live(whisper: Whisper, input: SpeechTranscriberOpenInput, machine: Machine): SpeechTranscriberStream {
  const vad = new whisper.sherpa.Vad({
    sileroVad: { model: whisper.vadModel, threshold: 0.5, minSilenceDuration: MIN_SILENCE_SECONDS, minSpeechDuration: MIN_SPEECH_SECONDS, maxSpeechDuration: MAX_SPEECH_SECONDS, windowSize: WINDOW },
    sampleRate: RATE,
    numThreads: 1,
    provider: 'cpu',
    debug: false,
  }, 60);
  let waiting = new Float32Array(0);
  let heard = 0;
  let recent: Float32Array[] = [];
  let recentStart = 0;
  let recentLength = 0;
  let utterances = 0;
  let current: { id: string; from: number } | null = null;
  const settled = new Set<string>();
  let partialRunning = false;
  let lastPartial = 0;
  let partialEvery = FIRST_PARTIAL_EVERY;
  let closed = false;
  const events = new Serial();
  const work = new Set<Promise<void>>();
  const ms = (samples: number): number => Math.round((samples * 1000) / RATE);

  const track = (promise: Promise<void>): void => {
    work.add(promise);
    void promise.finally(() => work.delete(promise));
  };
  const publish = (event: SpeechTranscriberEvent): Promise<void> => events.run(async () => {
    if (closed) return;
    const taken = await input.publish(event);
    if (!taken.ok) closed = true;
  });
  const fail = (thrown: unknown): void => {
    if (closed) return;
    closed = true;
    input.fail({ ok: false, message: `Whisper could not transcribe: ${messageOf(thrown)}`, retriable: true });
  };
  const decode = (samples: Float32Array): Promise<string | null> => whisper.decoding.run(async () => {
    if (closed) return null;
    const began = machine.now();
    const stream = whisper.recognizer.createStream();
    stream.acceptWaveform({ samples, sampleRate: RATE });
    await whisper.recognizer.decodeAsync(stream);
    const text = whisper.recognizer.getResult(stream).text.trim();
    // A partial comes no more often than twice as long as one takes, so a
    // slow worker keeps up with what it settles.
    partialEvery = Math.max(FIRST_PARTIAL_EVERY, Math.round((2 * (machine.now() - began) * RATE) / 1000));
    return nothingSaid(text) ? null : text;
  });

  const remember = (samples: Float32Array): void => {
    recent.push(samples);
    recentLength += samples.length;
    while (recentLength - (recent[0]?.length ?? 0) >= KEPT) {
      const dropped = recent.shift();
      recentStart += dropped?.length ?? 0;
      recentLength -= dropped?.length ?? 0;
    }
  };
  const recentFrom = (from: number): Float32Array => {
    const joined = new Float32Array(recentLength);
    let at = 0;
    for (const piece of recent) {
      joined.set(piece, at);
      at += piece.length;
    }
    return joined.subarray(Math.max(0, from - recentStart));
  };

  const settle = (segment: SpeechSegment): void => {
    const startMs = ms(segment.start);
    const endMs = ms(segment.start + segment.samples.length);
    let id = current?.id;
    if (id === undefined) {
      id = `u${++utterances}`;
      void publish({ kind: 'speech-started', atMs: startMs });
    }
    const utteranceId = id;
    current = null;
    settled.add(utteranceId);
    void publish({ kind: 'speech-ended', atMs: endMs });
    track(decode(segment.samples).then((text) => (text === null ? undefined : publish({ kind: 'final', utteranceId, text, startMs, endMs })), fail));
  };
  const drain = (): void => {
    while (!vad.isEmpty()) {
      const segment = vad.front(false);
      vad.pop();
      settle({ start: segment.start, samples: segment.samples });
    }
  };
  const partial = (): void => {
    if (current === null || partialRunning || closed || heard - Math.max(current.from, lastPartial) < partialEvery) return;
    const { id, from } = current;
    partialRunning = true;
    lastPartial = heard;
    track(decode(recentFrom(from).slice()).then((text) => {
      partialRunning = false;
      if (text !== null && !settled.has(id)) return publish({ kind: 'partial', utteranceId: id, text });
      return undefined;
    }, (thrown: unknown) => {
      partialRunning = false;
      fail(thrown);
    }));
  };
  const settleAll = async (): Promise<void> => {
    if (!closed) {
      vad.flush();
      drain();
      if (current !== null) {
        current = null;
        void publish({ kind: 'speech-ended', atMs: ms(heard) });
      }
    }
    while (work.size > 0) await Promise.all([...work]);
    await events.idle();
  };

  return {
    sampleRate: RATE,
    judgesTurns: false,
    async write(audio) {
      if (closed) return;
      const samples = floatOf(audio);
      remember(samples);
      const joined = new Float32Array(waiting.length + samples.length);
      joined.set(waiting);
      joined.set(samples, waiting.length);
      let at = 0;
      try {
        for (; joined.length - at >= WINDOW; at += WINDOW) {
          vad.acceptWaveform(joined.slice(at, at + WINDOW));
          heard += WINDOW;
          if (current === null && vad.isDetected()) {
            current = { id: `u${++utterances}`, from: Math.max(0, heard - LAG) };
            void publish({ kind: 'speech-started', atMs: ms(current.from) });
          }
          drain();
        }
      } catch (thrown) {
        return { ok: false, message: `Whisper's voice detector could not take the audio: ${messageOf(thrown)}`, retriable: true };
      }
      waiting = joined.slice(at);
      partial();
      return undefined;
    },
    async flush() {
      await settleAll();
    },
    async end() {
      await settleAll();
    },
    async cancel() {
      closed = true;
      while (work.size > 0) await Promise.all([...work]);
      recent = [];
    },
  };
}

// Whisper on this worker: it installs sherpa-onnx in the application's own
// directory, downloads the model to the engine's, and loads it, all from the
// moment it mounts, saying how far it has got meanwhile.
export function whisper(context: SpeechTranscriberContext, machine: Machine, files: readonly Remote[] = WHISPER_FILES): SpeechTranscriberImplementation {
  const models = context.directories.placed;
  const threads = Math.max(1, Math.min(8, machine.cores - 1));
  const preparation = new Preparation<Whisper>(machine, 'Whisper', async (report) => {
    const runtime = await sherpaOnnx(machine, context.directories.private, report);
    if (!runtime.ok) return runtime;
    if (!(await present(models, files))) {
      const fetched = await fetchAll(machine, files, models, (bytes, total) => report(`Downloading Whisper distil-large-v3 to this worker: ${megabytes(bytes)} of ${megabytes(total)} MB.`));
      if (!fetched.ok) return fetched;
    }
    report('Loading Whisper into memory.');
    try {
      const recognizer = await runtime.sherpa.OfflineRecognizer.createAsync({
        featConfig: { sampleRate: RATE, featureDim: 80 },
        modelConfig: {
          whisper: { encoder: join(models, 'distil-large-v3-encoder.int8.onnx'), decoder: join(models, 'distil-large-v3-decoder.int8.onnx'), language: 'en', task: 'transcribe', tailPaddings: -1 },
          tokens: join(models, 'distil-large-v3-tokens.txt'),
          numThreads: threads,
          provider: 'cpu',
          debug: 0,
        },
      });
      return { ok: true, value: { sherpa: runtime.sherpa, recognizer, vadModel: join(models, 'silero_vad.onnx'), decoding: new Serial() } };
    } catch (thrown) {
      return { ok: false, reason: `Whisper did not load: ${messageOf(thrown)}` };
    }
  });
  preparation.start();
  return {
    async probe() {
      return preparation.probe();
    },
    async open(input) {
      if (!english(input.language)) return { ok: false, message: `Whisper distil-large-v3 hears English alone, not ${input.language}`, retriable: false, field: 'language' };
      const ready = preparation.value();
      if (ready === null) {
        const probed = preparation.probe();
        return { ok: false, unavailable: true, message: probed.ready ? 'Whisper is not ready on this worker.' : probed.reason };
      }
      try {
        return live(ready, input, machine);
      } catch (thrown) {
        return { ok: false, message: `Whisper's voice detector did not start: ${messageOf(thrown)}`, retriable: true };
      }
    },
    async dispose() {
      preparation.dispose();
    },
  };
}
