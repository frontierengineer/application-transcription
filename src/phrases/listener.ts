import type { KeywordSpotter, KeywordStream, Vad } from '../runtime.ts';
import { Gate } from './gate.ts';
import { phraseNamed } from './model.ts';

// Waits for a phrase in a room, at as little cost as it can: the gate hears
// everything, Silero only what is louder than the room, and the keyword model
// only what Silero takes for a voice, with a little before it so that the
// phrase is whole. The model that transcribes hears nothing meanwhile.

const RATE = 16000;
const WINDOW = 512;
// What is kept to hand on once the phrase was heard, which is a little after it
// was said.
const KEPT = Math.round((1.5 * RATE) / WINDOW);
// How much of what came before a voice was heard the keyword model is given.
// With less, the phrase's beginning is lost; with more of the room first, the
// model hears fewer phrases said quietly.
const BEFORE = Math.round((0.8 * RATE) / WINDOW);
// Silero is started afresh after hearing one voice for this long, as in front of
// a television, since it keeps all it heard of one until that ends.
const LONGEST = Math.round((30 * RATE) / WINDOW);
// How long after the last of a voice the keyword model still listens: it
// answers a little after the phrase is over.
const AFTER = Math.round((0.8 * RATE) / WINDOW);

// A phrase heard: which, the sample it was over by, how it sounded, with a
// little before it, and all that was heard after it.
export interface Heard {
  phrase: string;
  at: number;
  said: Float32Array;
  after: Float32Array;
}

type Found = Omit<Heard, 'said' | 'after'>;

// How many windows each step heard, of all there were.
export interface Work {
  windows: number;
  voiced: number;
  spotted: number;
}

const share = (windows: number, all: number): string => `${all === 0 ? 0 : Number(((100 * windows) / all).toFixed(1))}%`;
const lasted = (windows: number): string => {
  const minutes = (windows * WINDOW) / RATE / 60;
  return minutes < 2 ? `${Math.round(minutes * 60)} s` : minutes < 120 ? `${Math.round(minutes)} min` : `${(minutes / 60).toFixed(1)} h`;
};
// What waiting cost, for a person to read.
export const workSaid = ({ windows, voiced, spotted }: Work): string => `In ${lasted(windows)} of waiting, the voice detector ran for ${share(voiced, windows)} of it and the keyword model for ${share(spotted, windows)}`;

export class PhraseListener {
  readonly work: Work = { windows: 0, voiced: 0, spotted: 0 };
  private readonly gate = new Gate(RATE, WINDOW);
  private readonly vad: Vad;
  private readonly spotter: KeywordSpotter;
  private readonly kept: Float32Array[] = [];
  private waiting = new Float32Array(0);
  private stream: KeywordStream | null = null;
  // The sample the keyword model's stream began at.
  private streamFrom = 0;
  private quietFor = 0;
  private heard = 0;
  // How many windows have come since Silero last heard one.
  private unheard = 0;
  private voicedFor = 0;

  constructor(vad: Vad, spotter: KeywordSpotter) {
    this.vad = vad;
    this.spotter = spotter;
  }

  // Hears the next samples, and answers once the phrase is in them, after which
  // it hears no more, unless it is told to pass over it.
  hear(samples: Float32Array): Heard | null {
    const joined = new Float32Array(this.waiting.length + samples.length);
    joined.set(this.waiting);
    joined.set(samples, this.waiting.length);
    let at = 0;
    let found: Found | null = null;
    for (; found === null && joined.length - at >= WINDOW; at += WINDOW) found = this.window(joined.slice(at, at + WINDOW));
    this.waiting = joined.slice(at);
    if (found === null) return null;
    const after = this.since(found.at);
    const said = this.since(0);
    return { ...found, said: said.slice(0, said.length - after.length), after };
  }

  // Hears on after a phrase that was not for it, as if it had not been said.
  passOver(): void {
    this.kept.length = 0;
    this.stream = null;
  }

  private window(samples: Float32Array): Found | null {
    this.heard += samples.length;
    this.work.windows += 1;
    this.kept.push(samples);
    if (this.kept.length > KEPT) this.kept.shift();
    this.unheard += 1;
    if (!this.gate.hear(samples) && this.stream === null) return null;
    const fresh = this.kept.slice(-Math.min(BEFORE, this.unheard));
    this.unheard = 0;
    for (const each of fresh) {
      this.work.voiced += 1;
      this.vad.acceptWaveform(each);
    }
    while (!this.vad.isEmpty()) this.vad.pop();
    const voice = this.vad.isDetected();
    this.quietFor = voice ? 0 : this.quietFor + 1;
    this.voicedFor = voice ? this.voicedFor + 1 : 0;
    if (this.voicedFor > LONGEST) {
      this.voicedFor = 0;
      this.vad.reset();
    }
    if (this.stream === null) {
      if (!voice) return null;
      this.stream = this.spotter.createStream();
      const before = this.kept.slice(-BEFORE);
      this.streamFrom = this.heard - before.length * WINDOW;
      return this.spot(before);
    }
    const found = this.spot([samples]);
    if (found === null && this.quietFor > AFTER) this.stream = null;
    return found;
  }

  private since(at: number): Float32Array {
    const last = [...this.kept, this.waiting];
    const joined = new Float32Array(last.reduce((length, each) => length + each.length, 0));
    let to = 0;
    for (const each of last) {
      joined.set(each, to);
      to += each.length;
    }
    return joined.slice(Math.max(0, joined.length - (this.heard + this.waiting.length - at)));
  }

  private spot(pieces: readonly Float32Array[]): Found | null {
    const { stream, spotter } = this;
    if (stream === null) return null;
    for (const samples of pieces) {
      this.work.spotted += 1;
      stream.acceptWaveform({ samples, sampleRate: RATE });
      while (spotter.isReady(stream)) {
        spotter.decode(stream);
        const result = spotter.getResult(stream);
        if (result.keyword === '') continue;
        this.stream = null;
        const last = result.timestamps.at(-1) ?? 0;
        return { phrase: phraseNamed(result.keyword), at: Math.min(this.heard, this.streamFrom + Math.round(last * RATE)) };
      }
    }
    return null;
  }
}
