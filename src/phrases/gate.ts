// Whether a room is louder than it has lately been, which is all that is asked
// of most of a day's audio: a few sums for each 32 ms of it, and no model.
//
// Only what is above 300 Hz counts, since a fan, a car or the microphone
// itself is loudest below it and a voice is heard above it. The room's own
// level is one that it was quieter than for a fifth of the last ten seconds:
// what starts to hum becomes the room within that time, and talking does not, as
// it has pauses.

const ABOVE_HZ = 300;
const REMEMBERED_SECONDS = 10;
const QUIETER_SHARE = 0.2;
// How many times louder than the room what is heard must be, and the level
// below which nothing counts as loud, which a microphone gives in silence.
const LOUDER = 2;
const SILENCE = 0.0003;
// How many windows its loudness is taken over, so that a click does not open it.
const SMOOTHED = 3;
// How long it stays open after it last was: past the pause within a phrase.
const OPEN_SECONDS = 1.2;

export class Gate {
  private readonly windowsInSecond: number;
  private readonly keep: number;
  private readonly levels: number[] = [];
  private readonly powers: number[] = [];
  private passed = 0;
  private last = 0;
  private room = Number.POSITIVE_INFINITY;
  private counted = 0;
  private openFor = 0;

  constructor(rate: number, window: number) {
    this.windowsInSecond = Math.max(1, Math.round(rate / window));
    this.keep = 1 / (1 + (2 * Math.PI * ABOVE_HZ) / rate);
  }

  // Whether the room is loud, or was until just now. It is taken as loud until
  // its own level has been heard for a second.
  hear(samples: Float32Array): boolean {
    let sum = 0;
    for (const sample of samples) {
      this.passed = this.keep * (this.passed + sample - this.last);
      this.last = sample;
      sum += this.passed * this.passed;
    }
    this.powers.push(sum / Math.max(1, samples.length));
    if (this.powers.length > SMOOTHED) this.powers.shift();
    const level = Math.sqrt(this.powers.reduce((total, power) => total + power, 0) / this.powers.length);
    this.levels.push(level);
    if (this.levels.length > REMEMBERED_SECONDS * this.windowsInSecond) this.levels.shift();
    this.counted += 1;
    if (this.counted % this.windowsInSecond === 0) this.room = [...this.levels].sort((a, b) => a - b)[Math.floor(this.levels.length * QUIETER_SHARE)] ?? 0;
    const loud = this.room === Number.POSITIVE_INFINITY || level > this.room * LOUDER;
    if (loud && level > SILENCE) this.openFor = Math.round(OPEN_SECONDS * this.windowsInSecond);
    else if (this.openFor > 0) this.openFor -= 1;
    return this.openFor > 0;
  }
}
