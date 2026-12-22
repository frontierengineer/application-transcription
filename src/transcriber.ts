import { join } from 'node:path';
import type { SpeechTranscriberContext, SpeechTranscriberEvent, SpeechTranscriberImplementation, SpeechTranscriberOpenInput, SpeechTranscriberStream, Subscription } from '../../application';
import { Activity, type Extra, type Kind } from './activity.ts';
import { adopt, fetchAll, fetchFile, megabytes, present, type Remote, removeAllBut } from './files.ts';
import { type Machine, messageOf } from './machine.ts';
import { bytesOf, type Model, MODELS, modelOf, SILERO } from './models.ts';
import { floatOf } from './pcm.ts';
import { type Heard, PhraseListener, workSaid } from './phrases/listener.ts';
import { Nearest } from './phrases/nearest.ts';
import { PHRASE_FILES, type PhraseFiles, PhraseModel, PHRASES_DIRECTORY, type Ready } from './phrases/model.ts';
import { servePhrases, type Serving } from './phrases/serving.ts';
import { Preparation, type Prepared, Serial } from './preparing.ts';
import { type KeywordSpotter, type Recognizer, type Sherpa, type SpeechSegment, sherpaOnnx } from './runtime.ts';
import { decodesAtOnce, DEFAULTS, SETTINGS_KEY, type Settings, settingsOf, threadsFor } from './settings.ts';
import { type Purpose, Turns } from './turns.ts';
import { watchStore } from './watching.ts';

const english = (language: string): boolean => /^en(-|$)/i.test(language);

const RATE = 16000;
const WINDOW = 512;
// The detector says speech has begun once it has heard a quarter of a second
// of it, so it began about that long before.
const MIN_SPEECH_SECONDS = 0.25;
const LAG = MIN_SPEECH_SECONDS * RATE + WINDOW;
const MAX_SPEECH_SECONDS = 20;
const KEPT = 30 * RATE;
// It may mark a quiet beginning late, and the first words would be lost, so a
// final is decoded with this much of what came before it, up to the last one.
const BEFORE = 0.4 * RATE;
// A partial waits for a second of the utterance: of less, a model mostly
// makes up a word, and the decode holds up the next.
const FIRST_PARTIAL = RATE;
// How often the audio arriving is summed up, and in how many steps a
// download's progress is noted.
const AUDIO_EVERY_MS = 1000;
const DOWNLOAD_STEPS = 10;
const CHANGED = 'The settings of Transcription changed. Open the live transcription again.';
const SETTLING = 'Reading the settings of Transcription.';

// How sure Silero must be, while a phrase is waited for, that it hears a
// voice, and how much of one: less than for what is transcribed, as a phrase
// missed is worse than the keyword model hearing a door.
const PHRASE_VOICE = { threshold: 0.2, minSpeechDuration: 0.05, minSilenceDuration: 0.5 };
// What is said in one breath with a phrase is transcribed from this long after
// its last piece: from sooner, the piece itself is heard as a sound, and from
// later the next word is lost.
const PHRASE_END = 0.05 * RATE;

// What ends a wait for a phrase: the phrase was heard, or the live
// transcription ended first.
export type Waited = { kind: 'heard'; phrase: string; atMs: number } | { kind: 'ended' };

export interface PhraseWait {
  ended: Promise<Waited>;
  // Waits no more, and transcribes nothing either, until the next wait.
  stop(): void;
}

// A live transcription that can wait for a phrase.
export interface PhraseStream extends SpeechTranscriberStream {
  // Answers once it has settled what was said before and is waiting: it
  // transcribes and publishes nothing until one of phrases is heard, and then
  // what is said after it. Null once it has ended.
  waitFor(phrases: readonly string[], spotter: KeywordSpotter): Promise<PhraseWait | null>;
  // Ends it, as something that can be tried again, for the reason given.
  fail(message: string): void;
}

interface Loaded {
  model: Model;
  sherpa: Sherpa;
  recognizer: Recognizer;
  vadModel: string;
  // Whose speech the model decodes next, of every live transcription on this
  // worker.
  turns: Turns;
  // How many of them someone is speaking to now.
  speaking: number;
  // Which of them a phrase is for that more than one of them heard.
  nearest: Nearest;
}

// What a live transcription follows of the settings, and where it says what
// it does.
interface Tuning {
  settleMs: number;
  vadThreshold: number;
  partialEveryMs: () => number;
  note: (kind: Kind, detail: string, extra?: Extra) => void;
}

// How Whisper writes a sound that is not speech: [Music], (wind blowing),
// *sigh* or ♪, and, where it stopped in the middle of one, (beep.
const MARKED_SOUND = /\[[^\]]*(?:\]|$)|\([^)]*(?:\)|$)|\*(?=\S)[^*]*(?:\*|$)|[♪♫][^♪♫]*(?:[♪♫]|$)/gu;

// What Whisper made of silence or noise it was handed anyway: no words but
// those of a sound it marked.
const nothingSaid = (text: string): boolean => !/[\p{L}\p{N}]/u.test(text.replace(MARKED_SOUND, ' '));

const seconds = (ms: number): string => `${(ms / 1000).toFixed(2)} s`;
const decodedIn = (ms: number, audioMs: number): string => `${seconds(audioMs)} of audio in ${Math.round(ms)} ms, real-time factor ${(audioMs > 0 ? ms / audioMs : 0).toFixed(2)}`;
const decodes = (count: number): string => `${count} decode${count === 1 ? '' : 's'}`;
const quoted = (text: string): string => `“${text}”`;
const threadsSaid = (threads: number): string => `${threads} thread${threads === 1 ? '' : 's'}`;

function live(loaded: Loaded, input: SpeechTranscriberOpenInput, machine: Machine, tuning: Tuning): PhraseStream {
  const { model } = loaded;
  const { note } = tuning;
  const vad = new loaded.sherpa.Vad({
    sileroVad: { model: loaded.vadModel, threshold: tuning.vadThreshold, minSilenceDuration: tuning.settleMs / 1000, minSpeechDuration: MIN_SPEECH_SECONDS, maxSpeechDuration: MAX_SPEECH_SECONDS, windowSize: WINDOW },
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
  const place = loaded.turns.place();
  let partialRunning = false;
  let lastPartial = -1;
  // An utterance's partials come no more often than twice as long as one
  // takes, and less often the more people speak than are decoded at once, so a
  // slow worker keeps up with what it settles. Its first waits for none of
  // that: words over a reply are what stops it.
  let keepingUp = 0;
  let closed = false;
  let windowFrom: number | null = null;
  let windowAudio = 0;
  let lastChunkAt: number | null = null;
  let longestGap = 0;
  const events = new Serial();
  const work = new Set<Promise<void>>();
  // Set while it waits for a phrase, or was told to wait no more: what comes
  // in goes to its listener alone. skipped is how much did, which the voice
  // detector has never counted.
  let asleep: { listener: PhraseListener | null; end: (waited: Waited) => void } | null = null;
  let skipped = 0;
  const ms = (samples: number): number => Math.round((samples * 1000) / RATE);
  // When in the stream's audio a sample the voice detector counted was.
  const at = (sample: number): number => ms(sample + skipped);

  const track = (promise: Promise<void>): void => {
    work.add(promise);
    void promise.finally(() => work.delete(promise));
  };
  const publish = (event: SpeechTranscriberEvent): Promise<boolean> => events.run(async () => {
    if (closed) return false;
    const taken = await input.publish(event);
    if (taken.ok) return true;
    closed = true;
    note('error', `The ${event.kind} was refused, so the stream ended: ${taken.message}`);
    return false;
  });
  const fail = (thrown: unknown): void => {
    if (closed) return;
    closed = true;
    const message = `${model.title} could not transcribe: ${messageOf(thrown)}`;
    note('error', message);
    input.fail({ ok: false, message, retriable: true });
  };
  // What the model heard in samples, for the utterance's partial or final;
  // its text is null when nothing was said. A decode no longer wanted by its
  // turn, such as a partial of an utterance that has since ended, is skipped,
  // so the final waits on less; and a partial is of all there is to hear once
  // its turn comes.
  const decode = (heardBy: () => Float32Array, utteranceId: string, as: Purpose, unwanted: () => boolean = () => false): Promise<{ text: string | null } | null> => {
    const ahead = loaded.turns.ahead(as);
    if (ahead > 0) note('queued', `${utteranceId}: its ${as} waits for ${decodes(ahead)} ahead of it.`);
    return loaded.turns.run(place, as, async () => {
      if (closed || unwanted()) return null;
      const began = machine.now();
      const samples = heardBy();
      const stream = loaded.recognizer.createStream();
      stream.acceptWaveform({ samples, sampleRate: RATE });
      await loaded.recognizer.decodeAsync(stream);
      const text = loaded.recognizer.getResult(stream).text.trim();
      const took = machine.now() - began;
      const audioMs = ms(samples.length);
      keepingUp = Math.round((2 * took * RATE) / 1000);
      note('decoded', `${utteranceId}, for its ${as}: ${decodedIn(took, audioMs)}.`, { ms: took, audioMs, model: model.title });
      return { text: nothingSaid(text) ? null : text };
    });
  };

  // What is being said now, or null once it has ended.
  const speak = (next: { id: string; from: number } | null): void => {
    loaded.speaking += (next === null ? 0 : 1) - (current === null ? 0 : 1);
    current = next;
  };

  const remember = (samples: Float32Array): void => {
    recent.push(samples);
    recentLength += samples.length;
    while (recentLength - (recent[0]?.length ?? 0) >= KEPT) {
      const dropped = recent.shift();
      recentStart += dropped?.length ?? 0;
      recentLength -= dropped?.length ?? 0;
    }
  };
  const recentFrom = (from: number, to = recentStart + recentLength): Float32Array => {
    const joined = new Float32Array(recentLength);
    let at = 0;
    for (const piece of recent) {
      joined.set(piece, at);
      at += piece.length;
    }
    return joined.subarray(Math.max(0, from - recentStart), Math.max(0, to - recentStart));
  };

  // How much audio arrived for each second of wall time, and the longest
  // wait between two pieces of it.
  const noteArrival = (now: number): void => {
    if (windowFrom !== null && windowAudio > 0) {
      const wall = now - windowFrom;
      note('audio', `${windowAudio} ms of audio arrived in ${wall} ms; the longest wait between pieces was ${longestGap} ms.`, { ms: wall, audioMs: windowAudio });
    }
    windowFrom = now;
    windowAudio = 0;
    longestGap = 0;
  };
  const arrived = (samples: number): void => {
    const now = machine.now();
    if (lastChunkAt !== null) longestGap = Math.max(longestGap, now - lastChunkAt);
    lastChunkAt = now;
    if (windowFrom === null) {
      windowFrom = now;
      return;
    }
    windowAudio += ms(samples);
    if (now - windowFrom >= AUDIO_EVERY_MS) noteArrival(now);
  };

  const started = (id: string, atMs: number): void => {
    void publish({ kind: 'speech-started', atMs });
    note('speech-started', `${id} began at ${seconds(atMs)} of audio.`);
  };
  // What is said over a reply pauses it, and 'speech-ended' with no words before it plays the reply on: so it goes
  // once every final has, and not while the person is speaking again.
  let finals = 0;
  // Two finals may be decoded at once, the later ending first, yet are published in the order they were said.
  let settling: Promise<void> = Promise.resolve();
  let spokeUntil = 0;
  let settledTo = 0;
  const spoken = (): void => {
    if (finals === 0 && current === null) void publish({ kind: 'speech-ended', atMs: spokeUntil });
  };
  const settle = (segment: SpeechSegment): void => {
    const end = segment.start + segment.samples.length;
    const startMs = at(segment.start);
    const endMs = at(end);
    const from = Math.max(settledTo, segment.start - BEFORE);
    const samples = from < recentStart ? segment.samples : recentFrom(from, end).slice();
    settledTo = end;
    let id = current?.id;
    if (id === undefined) {
      id = `u${++utterances}`;
      started(id, startMs);
    }
    const utteranceId = id;
    speak(null);
    settled.add(utteranceId);
    spokeUntil = endMs;
    note('speech-ended', `${utteranceId} ended at ${seconds(endMs)} of audio.`);
    const endedAt = machine.now();
    finals += 1;
    const before = settling;
    settling = decode(() => samples, utteranceId, 'final').then(async (decoded) => {
      await before;
      finals -= 1;
      if (decoded === null) return;
      if (decoded.text === null) {
        note('final', `${utteranceId}: nothing said.`);
        spoken();
        return;
      }
      note('final', `${utteranceId}: ${quoted(decoded.text)}`);
      const published = publish({ kind: 'final', utteranceId, text: decoded.text, startMs, endMs });
      spoken();
      if (await published) {
        const latency = machine.now() - endedAt;
        note('latency', `${utteranceId}: its final was published ${Math.round(latency)} ms after speech ended.`, { ms: latency });
      }
    }).catch(fail);
    track(settling);
  };
  const drain = (): void => {
    while (!vad.isEmpty()) {
      const segment = vad.front(false);
      vad.pop();
      settle({ start: segment.start, samples: segment.samples });
    }
  };
  const partial = (): void => {
    const every = Math.max(Math.round((tuning.partialEveryMs() * RATE) / 1000), keepingUp * Math.max(1, loaded.speaking / loaded.turns.partialsAtOnce));
    if (current === null || partialRunning || closed || finals > 0 || heard - current.from < FIRST_PARTIAL || (lastPartial >= current.from && heard - lastPartial < every)) return;
    const { id, from } = current;
    partialRunning = true;
    lastPartial = heard;
    track(decode(() => {
      lastPartial = heard;
      return recentFrom(from).slice();
    }, id, 'partial', () => settled.has(id)).then(async (decoded) => {
      partialRunning = false;
      if (decoded === null) {
        if (!closed) note('skipped', `${id}: its partial was not decoded, as speech ended before its turn.`);
        return;
      }
      if (decoded.text === null) note('partial', `${id}: nothing said yet.`);
      else if (settled.has(id)) note('partial', `${id}: ${quoted(decoded.text)}, not published, as speech had ended.`);
      else {
        note('partial', `${id}: ${quoted(decoded.text)}`);
        await publish({ kind: 'partial', utteranceId: id, text: decoded.text });
      }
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
        const { id } = current;
        speak(null);
        spokeUntil = at(heard);
        note('speech-ended', `${id} ended at ${seconds(at(heard))} of audio, as the stream settled.`);
        spoken();
      }
    }
    while (work.size > 0) await Promise.all([...work]);
    await events.idle();
  };

  // Hears samples while it waits, and answers what is left to transcribe of
  // them once the phrase is heard, unless another heard it from nearer.
  const listen = async (samples: Float32Array): Promise<Float32Array | null> => {
    if (asleep === null) return samples;
    const mine = asleep;
    skipped += samples.length;
    const found: Heard | null = mine.listener?.hear(samples) ?? null;
    if (found === null) return null;
    const forIt = await loaded.nearest.heard(mine, found.phrase, found.said);
    if (closed || asleep !== mine) return null;
    if (!forIt) {
      mine.listener?.passOver();
      note('phrase-elsewhere', `${quoted(found.phrase)} was heard better by another surface that waits for it, so this one waits on.`);
      return null;
    }
    const after = found.after.slice(PHRASE_END);
    skipped -= after.length;
    const atMs = at(heard);
    const { end, listener } = mine;
    note('phrase-heard', `${quoted(found.phrase)}, said by ${seconds(atMs)} of audio. ${listener === null ? '' : `${workSaid(listener.work)}.`}`);
    asleep = null;
    loaded.nearest.gone(mine);
    // Nothing said before the phrase is decoded with what comes after it.
    settledTo = heard;
    end({ kind: 'heard', phrase: found.phrase, atMs });
    return after;
  };
  const wake = (): void => {
    if (asleep !== null) loaded.nearest.gone(asleep);
    asleep?.end({ kind: 'ended' });
    asleep = null;
  };

  return {
    sampleRate: RATE,
    judgesTurns: false,
    async waitFor(phrases, spotter) {
      if (closed) return null;
      wake();
      let end: (waited: Waited) => void = () => undefined;
      const ended = new Promise<Waited>((resolve) => { end = resolve; });
      const listener = new PhraseListener(new loaded.sherpa.Vad({
        sileroVad: { model: loaded.vadModel, ...PHRASE_VOICE, maxSpeechDuration: MAX_SPEECH_SECONDS, windowSize: WINDOW },
        sampleRate: RATE,
        numThreads: 1,
        provider: 'cpu',
        debug: false,
      }, 60), spotter);
      const mine = { listener: listener as PhraseListener | null, end };
      const settling = settleAll();
      asleep = mine;
      skipped += waiting.length;
      waiting = new Float32Array(0);
      windowFrom = null;
      lastChunkAt = null;
      await settling;
      if (closed) {
        end({ kind: 'ended' });
        return null;
      }
      if (asleep === mine && mine.listener !== null) loaded.nearest.waiting(mine, phrases);
      if (asleep === mine) note('phrase-waiting', `Waiting for ${phrases.map(quoted).join(' or ')}, and transcribing nothing until it is heard.`);
      return {
        ended,
        stop: () => {
          if (asleep !== mine || mine.listener === null) return;
          mine.listener = null;
          loaded.nearest.gone(mine);
          note('phrase-stopped', `Nobody waits for the phrase any more. ${workSaid(listener.work)}.`);
          end({ kind: 'ended' });
        },
      };
    },
    async write(audio) {
      if (closed) return;
      const samples = await listen(floatOf(audio));
      if (samples === null) return;
      arrived(samples.length);
      remember(samples);
      const joined = new Float32Array(waiting.length + samples.length);
      joined.set(waiting);
      joined.set(samples, waiting.length);
      let to = 0;
      try {
        for (; joined.length - to >= WINDOW; to += WINDOW) {
          vad.acceptWaveform(joined.slice(to, to + WINDOW));
          heard += WINDOW;
          if (current === null && vad.isDetected()) {
            const from = Math.max(0, heard - LAG);
            speak({ id: `u${++utterances}`, from });
            started(`u${utterances}`, at(from));
          }
          drain();
        }
      } catch (thrown) {
        const message = `The voice detector could not take the audio: ${messageOf(thrown)}`;
        note('error', message);
        return { ok: false, message, retriable: true };
      }
      waiting = joined.slice(to);
      partial();
      return undefined;
    },
    fail(message) {
      if (closed) return;
      closed = true;
      note('error', message);
      input.fail({ ok: false, message, retriable: true });
    },
    async flush() {
      note('flush', 'Settling what was heard so far.');
      await settleAll();
    },
    async end() {
      wake();
      noteArrival(machine.now());
      await settleAll();
      speak(null);
      note('ended', closed ? 'The stream ended after an event was refused or decoding failed.' : `No more audio came: ${seconds(at(heard))} heard in all.`);
    },
    async cancel() {
      const ended = closed;
      closed = true;
      wake();
      speak(null);
      noteArrival(machine.now());
      while (work.size > 0) await Promise.all([...work]);
      recent = [];
      note('cancelled', ended ? 'Cancelled once the stream had ended.' : `Cancelled after ${seconds(at(heard))} of audio.`);
    },
  };
}

function recognizerConfig(model: Model, directory: string, threads: number): object {
  const at = (name: string): string => join(directory, name);
  const { recipe } = model;
  const common = { tokens: at(recipe.tokens), numThreads: threads, provider: 'cpu', debug: 0 };
  const featConfig = { sampleRate: RATE, featureDim: 80 };
  switch (recipe.kind) {
    case 'whisper':
      return { featConfig, modelConfig: { whisper: { encoder: at(recipe.encoder), decoder: at(recipe.decoder), language: 'en', task: 'transcribe', tailPaddings: -1 }, ...common } };
    case 'moonshine':
      return { featConfig, modelConfig: { moonshine: { preprocessor: at(recipe.preprocessor), encoder: at(recipe.encoder), uncachedDecoder: at(recipe.uncachedDecoder), cachedDecoder: at(recipe.cachedDecoder) }, ...common } };
    case 'nemo-transducer':
      return { featConfig, modelConfig: { transducer: { encoder: at(recipe.encoder), decoder: at(recipe.decoder), joiner: at(recipe.joiner) }, modelType: 'nemo_transducer', ...common } };
  }
}

function changes(before: Settings, after: Settings, models: readonly Model[]): string[] {
  const said: string[] = [];
  if (before.model !== after.model) said.push(`model ${modelOf(before.model, models).title} to ${modelOf(after.model, models).title}`);
  if (before.settleMs !== after.settleMs) said.push(`settling pause ${before.settleMs} to ${after.settleMs} ms`);
  if (before.vadThreshold !== after.vadThreshold) said.push(`speech threshold ${before.vadThreshold} to ${after.vadThreshold}`);
  if (before.phraseThreshold !== after.phraseThreshold) said.push(`phrase threshold ${before.phraseThreshold} to ${after.phraseThreshold}`);
  if (before.partialEveryMs !== after.partialEveryMs) said.push(`partials every ${before.partialEveryMs} to ${after.partialEveryMs} ms`);
  if (before.threads !== after.threads) said.push(`threads ${before.threads || 'automatic'} to ${after.threads || 'automatic'}`);
  return said;
}

// Transcription on this worker: it installs sherpa-onnx in the application's
// own directory, downloads the model its settings name to the engine's, and
// loads it, all from the moment it mounts, saying how far it has got
// meanwhile. It follows the settings from then on: another model, or another
// number of threads, is prepared in place of the one in use, and every other
// model's files are removed once it is ready.
export function transcriber(context: SpeechTranscriberContext, machine: Machine, models: readonly Model[] = MODELS, silero: Remote = SILERO, phraseFiles: PhraseFiles = PHRASE_FILES): SpeechTranscriberImplementation {
  const placed = context.directories.placed;
  const activity = new Activity(context.store, machine, context.currentWorker);
  let settings: Settings | null = null;
  let current: { model: Model; threads: number; preparation: Preparation<Loaded>; abort: AbortController } | null = null;
  let streams = 0;
  let disposed = false;
  const reading = new Serial();
  const phraseModel = new PhraseModel(machine, placed, (detail) => void activity.record('', 'downloaded', detail), phraseFiles);
  // The live transcriptions open that can wait for a phrase, which one may do
  // for weeks. One that waits as the settings it was opened with change ends,
  // for its application to open it again with the new ones.
  const open = new Set<{ stream: PhraseStream; serving: Serving; loaded: Loaded }>();
  const retire = (old: (loaded: Loaded) => boolean): void => {
    for (const { stream, serving, loaded } of [...open]) if (serving.waits() && old(loaded)) stream.fail(CHANGED);
  };

  const load = async (model: Model, threads: number, signal: AbortSignal, report: (reason: string) => void): Promise<Prepared<Loaded>> => {
    const began = machine.now();
    const unwanted = { ok: false as const, reason: `${model.title} is no longer the chosen model` };
    activity.record('', 'preparing', `Getting ${model.title} ready, to decode with ${threadsSaid(threads)}.`);
    const runtime = await sherpaOnnx(machine, context.directories.private, (reason) => {
      report(reason);
      activity.record('', 'installing', reason);
    });
    if (!runtime.ok) return runtime;
    const directory = join(placed, model.id);
    await adopt(placed, directory, model.files);
    if (!(await present(placed, [silero])) || !(await present(directory, model.files))) {
      const total = silero.bytes + bytesOf(model);
      const from = machine.now();
      let noted = -1;
      const progress = (bytes: number): void => {
        report(`Downloading ${model.title} to this worker: ${megabytes(bytes)} of ${megabytes(total)} MB.`);
        const step = Math.floor((bytes / total) * DOWNLOAD_STEPS);
        if (step <= noted || step >= DOWNLOAD_STEPS) return;
        noted = step;
        activity.record('', 'downloading', `${model.title}: ${megabytes(bytes)} of ${megabytes(total)} MB.`);
      };
      const detector = await fetchFile(machine, silero, placed, progress, signal);
      if (!detector.ok) return detector;
      const fetched = await fetchAll(machine, model.files, directory, (bytes) => progress(silero.bytes + bytes), signal);
      if (!fetched.ok) return fetched;
      const took = machine.now() - from;
      activity.record('', 'downloaded', `${model.title} is on this worker, ${megabytes(total)} MB, after ${seconds(took)}.`, { ms: took });
    }
    if (signal.aborted) return unwanted;
    report(`Loading ${model.title} into memory.`);
    activity.record('', 'loading', `Loading ${model.title} into memory.`);
    const loadingFrom = machine.now();
    let recognizer: Recognizer;
    try {
      recognizer = await runtime.sherpa.OfflineRecognizer.createAsync(recognizerConfig(model, directory, threads));
    } catch (thrown) {
      return { ok: false, reason: `${model.title} did not load: ${messageOf(thrown)}` };
    }
    if (signal.aborted) return unwanted;
    activity.record('', 'ready', `${model.title} is ready: loaded in ${seconds(machine.now() - loadingFrom)}, ${seconds(machine.now() - began)} in all.`, { ms: machine.now() - began });
    const freed = await removeAllBut(placed, [model.id, silero.name, PHRASES_DIRECTORY], signal);
    if (freed.removed.length > 0) activity.record('', 'freed', `Removed ${freed.removed.join(', ')} from this worker: ${megabytes(freed.bytes)} MB.`);
    for (const failed of freed.failed) activity.record('', 'error', `Could not remove ${failed}.`);
    const value: Loaded = { model, sherpa: runtime.sherpa, recognizer, vadModel: join(placed, silero.name), turns: new Turns(decodesAtOnce(threads, machine.cores)), speaking: 0, nearest: new Nearest((ms, run) => machine.later(ms, run)) };
    machine.later(0, () => retire((loaded) => loaded !== value));
    return { ok: true, value };
  };

  const prepare = (next: Settings): void => {
    const model = modelOf(next.model, models);
    const threads = threadsFor(next.threads, machine.cores);
    if (current !== null && current.model.id === model.id && current.threads === threads) return;
    const previous = current;
    if (previous !== null) {
      previous.preparation.dispose();
      previous.abort.abort();
      activity.record('', 'switching', previous.model.id === model.id ? `${model.title} loads again, to decode with ${threadsSaid(threads)}.` : `From ${previous.model.title} to ${model.title}.`);
    }
    const abort = new AbortController();
    const preparation = new Preparation<Loaded>(machine, model.title, async (report) => {
      const prepared = await load(model, threads, abort.signal, report);
      if (!prepared.ok && !abort.signal.aborted) activity.record('', 'failed', `Getting ${model.title} ready did not finish: ${prepared.reason}.`);
      return prepared;
    });
    current = { model, threads, preparation, abort };
    activity.setModel(model.title);
    preparation.start();
  };

  const follow = async (): Promise<void> => {
    if (disposed) return;
    let next = settings ?? settingsOf(null, models);
    try {
      const read = await context.store.getJson(SETTINGS_KEY);
      if (read.ok) next = settingsOf(read.value, models);
      else activity.record('', 'error', `The settings could not be read, so those in use stay: ${read.message}`);
    } catch (thrown) {
      activity.record('', 'error', `The settings could not be read, so those in use stay: ${messageOf(thrown)}`);
    }
    if (disposed) return;
    const said = settings === null ? [] : changes(settings, next, models);
    if (said.length > 0) activity.record('', 'settings', `Changed ${said.join('; ')}.`);
    const stricter = settings !== null && settings.phraseThreshold !== next.phraseThreshold;
    settings = next;
    if (stricter) retire(() => true);
    prepare(next);
  };

  const watches: Subscription[] = [
    watchStore(context.store, 'settings/', (change) => {
      if (change.key === SETTINGS_KEY) void reading.run(follow);
    }, () => void reading.run(follow)),
    // A log absent after a drop may never have been written, so only a deletion that is told forgets it.
    ...Object.values(activity.logs).map((log) => watchStore(context.store, log.key, (change) => {
      if (change.key === log.key && change.kind === 'deleted') log.forget();
    }, () => undefined)),
  ];
  void reading.run(follow);

  return {
    async probe() {
      if (current === null) return { ready: false, reason: SETTLING };
      return current.preparation.probe();
    },
    async open(input) {
      const model = current?.model ?? modelOf(settings?.model ?? DEFAULTS.model, models);
      if (!english(input.language)) return { ok: false, message: `${model.title} hears English alone, not ${input.language}`, retriable: false, field: 'language' };
      const ready = current?.preparation.value() ?? null;
      if (ready === null || settings === null) {
        const probed = current?.preparation.probe() ?? { ready: false as const, reason: SETTLING };
        return { ok: false, unavailable: true, message: probed.ready ? `${model.title} is not ready on this worker.` : probed.reason };
      }
      const id = `s${++streams}`;
      const openedAt = machine.now();
      const note = (kind: Kind, detail: string, extra: Extra = {}): void => activity.record(id, kind, detail, { ...extra, openedAt });
      note('opened', `In ${input.language}, with ${ready.model.title}.`, { model: ready.model.title });
      try {
        const stream = live(ready, input, machine, { settleMs: settings.settleMs, vadThreshold: settings.vadThreshold, partialEveryMs: () => settings?.partialEveryMs ?? DEFAULTS.partialEveryMs, note });
        // A Frontier from before live transcriptions had an id gives none, and
        // nobody can then name this one to wait for a phrase on it.
        if ((input.id as string | undefined) === undefined) return stream;
        const spotterFor = async (phrases: readonly string[]): Promise<Ready> => {
          const now = current?.preparation.value() ?? ready;
          if (now !== ready) stream.fail(CHANGED);
          return now === ready ? phraseModel.spotter(ready.sherpa, phrases, settings?.phraseThreshold ?? DEFAULTS.phraseThreshold) : { ok: false, reason: CHANGED };
        };
        const serving = servePhrases({ methods: context.methods, applicationId: context.applicationId, id: input.id, stream, spotterFor, machine });
        const mine = { stream, serving, loaded: ready };
        open.add(mine);
        const over = (): void => {
          open.delete(mine);
          serving.stop();
        };
        return {
          ...stream,
          end: () => {
            over();
            return stream.end();
          },
          cancel: () => {
            over();
            return stream.cancel();
          },
        };
      } catch (thrown) {
        const message = `The voice detector did not start: ${messageOf(thrown)}`;
        note('error', message);
        return { ok: false, message, retriable: true };
      }
    },
    async dispose() {
      disposed = true;
      for (const watch of watches) watch.unsubscribe();
      current?.preparation.dispose();
      current?.abort.abort();
      activity.record('', 'disposed', 'Taken off this worker.');
      await activity.close();
    },
  };
}
