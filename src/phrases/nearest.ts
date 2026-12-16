// Which of several microphones was nearest to who said a phrase, so that a
// phrase two surfaces heard wakes one of them.
//
// Loudness does not tell: each surface turns its own microphone up until a
// voice from the next room is as loud as one beside it. What a wall and an echo
// do take away is how far a voice swings between its sounds and its pauses, so
// the microphone whose bands swing furthest about their own means is the
// nearest (envelope variance: Wolf and Nadeu, 2014). Neither a microphone's
// gain nor its colour changes that.

// How long one that heard a phrase waits for another to have heard it too.
export const TOGETHER_MS = 500;

const RATE = 16000;
const WINDOW = 512;
const STEP = 160;
const EDGES_HZ = [200, 400, 700, 1100, 1700, 2600, 4200, 7000];
// How far under its loudest a band still counts, in decibels: what is under
// that is the surface's noise suppression, not the room.
const DEPTH_DB = 40;

const BINS = EDGES_HZ.map((hz) => Math.round((hz * WINDOW) / RATE));
const HANN = Float64Array.from({ length: WINDOW }, (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / WINDOW));
const COSINE = Float64Array.from({ length: WINDOW }, (_, n) => Math.cos((2 * Math.PI * n) / WINDOW));
const SINE = Float64Array.from({ length: WINDOW }, (_, n) => Math.sin((2 * Math.PI * n) / WINDOW));

const decibelsOf = (power: number): number => 10 * Math.log10(power + 1e-12);
const meanOf = (values: readonly number[]): number => values.reduce((sum, each) => sum + each, 0) / Math.max(1, values.length);

// How loud each band is in the window that begins at a sample.
function bandsAt(samples: Float32Array, from: number): number[] {
  const powers: number[] = [];
  for (let band = 0; band + 1 < BINS.length; band += 1) {
    let sum = 0;
    for (let bin = BINS[band] ?? 0; bin < (BINS[band + 1] ?? 0); bin += 1) {
      let real = 0;
      let imaginary = 0;
      for (let n = 0; n < WINDOW; n += 1) {
        const value = (samples[from + n] ?? 0) * (HANN[n] ?? 0);
        const turn = (bin * n) % WINDOW;
        real += value * (COSINE[turn] ?? 0);
        imaginary += value * (SINE[turn] ?? 0);
      }
      sum += real * real + imaginary * imaginary;
    }
    powers.push(decibelsOf(sum / (WINDOW * WINDOW)));
  }
  return powers;
}

// How far each band swings about its own mean, as a share of it.
function swingsOf(samples: Float32Array): number[] {
  const windows: number[][] = [];
  for (let from = 0; from + WINDOW <= samples.length; from += STEP) windows.push(bandsAt(samples, from));
  return (windows[0] ?? []).map((_, band) => {
    const levels = windows.map((each) => each[band] ?? 0);
    const loudest = Math.max(...levels);
    const kept = levels.map((level) => Math.max(level, loudest - DEPTH_DB));
    const mean = meanOf(kept);
    const swings = kept.map((level) => 10 ** ((level - mean) / 30));
    const middle = meanOf(swings);
    return meanOf(swings.map((swing) => (swing - middle) ** 2));
  });
}

// Which of them swings furthest, taking every band for as much as any other.
export function nearestOf(heard: readonly Float32Array[]): number {
  const swings = heard.map(swingsOf);
  const furthest = (swings[0] ?? []).map((_, band) => Math.max(...swings.map((each) => each[band] ?? 0)));
  const scores = swings.map((each) => meanOf(each.map((swing, band) => swing / ((furthest[band] ?? 0) || 1))));
  return scores.indexOf(Math.max(...scores));
}

interface Claim {
  samples: Float32Array;
  take: (mine: boolean) => void;
}

// Every live transcription that waits for a phrase on this worker, and those
// that have just heard one.
export class Nearest {
  private readonly waits = new Map<object, readonly string[]>();
  private readonly claims = new Map<string, Claim[]>();
  private readonly later: (ms: number, run: () => void) => () => void;

  constructor(later: (ms: number, run: () => void) => () => void) {
    this.later = later;
  }

  waiting(by: object, phrases: readonly string[]): void {
    this.waits.set(by, phrases);
  }

  gone(by: object): void {
    this.waits.delete(by);
  }

  // Whether a phrase heard is for the one that heard it, answered at once where
  // no other waits for the same.
  heard(by: object, phrase: string, samples: Float32Array): Promise<boolean> {
    const others = [...this.waits].filter(([other, phrases]) => other !== by && phrases.includes(phrase)).length;
    const claimed = this.claims.get(phrase);
    if (others === 0 && claimed === undefined) return Promise.resolve(true);
    return new Promise((take) => {
      const claims = claimed ?? [];
      claims.push({ samples, take });
      if (claimed !== undefined) return;
      this.claims.set(phrase, claims);
      this.later(TOGETHER_MS, () => {
        this.claims.delete(phrase);
        const nearest = claims.length === 1 ? 0 : nearestOf(claims.map((claim) => claim.samples));
        claims.forEach((claim, index) => claim.take(index === nearest));
      });
    });
  }
}
