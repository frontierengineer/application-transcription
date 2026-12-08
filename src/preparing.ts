import type { Machine } from './machine.ts';

export type Prepared<T> = { ok: true; value: T } | { ok: false; reason: string };

type State<T> =
  | { phase: 'working'; reason: string }
  | { phase: 'ready'; value: T }
  | { phase: 'failed'; reason: string; retryAt: number }
  | { phase: 'disposed' };

// Getting an engine ready on its worker, in the background from the moment it
// mounts: installing its runtime, downloading its model and loading it. What
// probe() says is where it has got to. Work that fails is tried again after
// 1, 4, 16, then every 60 minutes, and says when meanwhile.
export class Preparation<T> {
  private state: State<T> = { phase: 'working', reason: '' };
  private failures = 0;
  private stopRetry: () => void = () => undefined;
  private readonly machine: Machine;
  private readonly title: string;
  private readonly work: (report: (reason: string) => void) => Promise<Prepared<T>>;

  constructor(machine: Machine, title: string, work: (report: (reason: string) => void) => Promise<Prepared<T>>) {
    this.machine = machine;
    this.title = title;
    this.work = work;
  }

  start(): void {
    if (this.state.phase === 'disposed') return;
    this.state = { phase: 'working', reason: `Getting ${this.title} ready on this worker.` };
    void this.attempt();
  }

  private async attempt(): Promise<void> {
    const report = (reason: string): void => {
      if (this.state.phase === 'working') this.state = { phase: 'working', reason };
    };
    let prepared: Prepared<T>;
    try {
      prepared = await this.work(report);
    } catch (thrown) {
      prepared = { ok: false, reason: thrown instanceof Error ? thrown.message : String(thrown) };
    }
    if (this.state.phase === 'disposed') return;
    if (prepared.ok) {
      this.failures = 0;
      this.state = { phase: 'ready', value: prepared.value };
      return;
    }
    this.failures += 1;
    const minutes = Math.min(60, 4 ** (this.failures - 1));
    this.state = { phase: 'failed', reason: prepared.reason, retryAt: this.machine.now() + minutes * 60_000 };
    this.stopRetry = this.machine.later(minutes * 60_000, () => this.start());
  }

  // What probe() answers.
  probe(): { ready: true } | { ready: false; reason: string } {
    const { state } = this;
    if (state.phase === 'ready') return { ready: true };
    if (state.phase === 'working') return { ready: false, reason: state.reason };
    if (state.phase === 'disposed') return { ready: false, reason: `${this.title} was taken off this worker.` };
    const minutes = Math.max(1, Math.ceil((state.retryAt - this.machine.now()) / 60_000));
    return { ready: false, reason: `Getting ${this.title} ready on this worker did not finish: ${state.reason}. It is tried again in ${minutes} min.` };
  }

  value(): T | null {
    return this.state.phase === 'ready' ? this.state.value : null;
  }

  dispose(): void {
    this.stopRetry();
    this.state = { phase: 'disposed' };
  }
}

// One piece of work at a time, in the order asked: a model decodes or speaks
// one request at once.
export class Serial {
  private tail: Promise<unknown> = Promise.resolve();

  run<R>(work: () => Promise<R>): Promise<R> {
    const next = this.tail.then(work, work);
    this.tail = next.catch(() => undefined);
    return next;
  }

  // Answers once everything asked so far has finished.
  idle(): Promise<void> {
    return this.tail.then(() => undefined);
  }
}
