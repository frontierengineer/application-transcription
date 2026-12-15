// Whose speech is decoded next, for everyone speaking to this worker at once.
// What someone has finished saying goes before anyone's partial, the one that
// finished first before the others, as its words are waited for and a partial's
// are not. Partials take turns: the one whose last began longest ago is next.
//
// Where several are decoded at once, partials leave room for one more, so what
// someone has finished saying never waits for a partial there.

export type Purpose = 'partial' | 'final';

// One live transcription's place among the others: when its last partial began.
export interface Place { partialAt: number }

interface Waiting {
  place: Place;
  purpose: Purpose;
  begin: () => Promise<void>;
}

export class Turns {
  readonly partialsAtOnce: number;
  private readonly atOnce: number;
  private readonly waiting: Waiting[] = [];
  private running = 0;
  private partials = 0;
  private begun = 0;

  constructor(atOnce: number) {
    this.atOnce = atOnce;
    this.partialsAtOnce = Math.max(1, atOnce - 1);
  }

  place(): Place {
    return { partialAt: 0 };
  }

  // How many decodes one asked for now would wait behind.
  ahead(purpose: Purpose): number {
    const before = purpose === 'final' ? this.waiting.filter((each) => each.purpose === 'final').length : this.waiting.length;
    return before === 0 && this.room(purpose) ? 0 : before + this.running;
  }

  // Answers or throws as work does, once its turn has come.
  run<T>(place: Place, purpose: Purpose, work: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      this.waiting.push({ place, purpose, begin: () => work().then(resolve, reject) });
      this.next();
    });
  }

  private room(purpose: Purpose): boolean {
    if (this.running >= this.atOnce) return false;
    return purpose === 'final' || this.partials < this.partialsAtOnce;
  }

  private chosen(): Waiting | undefined {
    const final = this.waiting.find(({ purpose }) => purpose === 'final');
    if (final !== undefined) return this.room('final') ? final : undefined;
    if (!this.room('partial')) return undefined;
    return this.waiting.reduce<Waiting | undefined>((first, each) => (first === undefined || each.place.partialAt < first.place.partialAt ? each : first), undefined);
  }

  private next(): void {
    for (let turn = this.chosen(); turn !== undefined; turn = this.chosen()) {
      const { place, purpose, begin } = turn;
      this.waiting.splice(this.waiting.indexOf(turn), 1);
      this.running += 1;
      if (purpose === 'partial') {
        this.partials += 1;
        this.begun += 1;
        place.partialAt = this.begun;
      }
      void begin().finally(() => {
        this.running -= 1;
        if (purpose === 'partial') this.partials -= 1;
        this.next();
      });
    }
  }
}
