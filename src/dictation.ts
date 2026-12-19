import type { ActionContext, Failure, LiveTranscription, LiveTranscriptionEvent, Result, Unavailable } from '../../application';
import { type Took, keep } from './history.ts';
import { text } from './text.ts';

export interface Clock {
  now(): number;
  // A few random letters, so two Surfaces keeping a dictation at once keep both.
  suffix(): string;
}

export type DictationContext = Pick<ActionContext, 'byAgent' | 'sessionId' | 'speechTranscription' | 'cursor' | 'toasts' | 'translate'> & {
  currentSurface: Pick<ActionContext['currentSurface'], 'type'>;
  store: Pick<ActionContext['store'], 'putJson' | 'list' | 'delete'>;
};

// One dictation at a time, on the Surface whose realm this is.
interface Open {
  live: LiveTranscription | null;
  // Each final heard, in order; typed together once the person stops.
  said: string[];
  // A press came while the microphone was still opening.
  stopAsked: boolean;
  stopping: boolean;
  ended: boolean;
}

// Everything said, as one line: a line break typed into a terminal would run
// what was heard.
const spoken = (said: readonly string[]): string => said.join(' ').replace(/\s+/g, ' ').trim();

// Dictation: the first press of its key binding listens on this Surface,
// typing nothing while the person speaks; the next press types everything
// said, once, at the cursor, with no Turn. What listens is Core's live
// transcription, so the Shell shows the microphone held while it lasts. Each
// thing dictated is kept in the history, whatever took it.
export class Dictation {
  private readonly clock: Clock;
  private open: Open | null = null;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  async press(context: DictationContext): Promise<void | Failure | Unavailable> {
    if (context.byAgent) return { ok: false, retriable: false, message: text(context, 'dictation.agent_refused') };
    if (context.currentSurface.type !== 'workstation') return { ok: false, unavailable: true, message: text(context, 'dictation.workstation_only') };
    if (this.open === null) return this.start(context);
    return this.stop(context, this.open);
  }

  private async start(context: DictationContext): Promise<void | Failure | Unavailable> {
    const own: Open = { live: null, said: [], stopAsked: false, stopping: false, ended: false };
    this.open = own;
    const live = await context.speechTranscription.live({}, (event) => this.heard(context, own, event));
    if (!live.ok) {
      this.end(own);
      const message = text(context, 'dictation.not_started', { reason: live.message });
      return live.unavailable ? { ok: false, unavailable: true, message } : { ok: false, retriable: live.retriable, message };
    }
    if (own.ended) {
      live.value.cancel();
      return;
    }
    own.live = live.value;
    if (own.stopAsked) return this.stop(context, own);
  }

  private async stop(context: DictationContext, own: Open): Promise<void | Failure> {
    if (own.live === null) {
      own.stopAsked = true;
      return;
    }
    if (own.stopping) return;
    own.stopping = true;
    await own.live.stop();
    this.end(own);
    const said = spoken(own.said);
    if (said === '') return;
    const typed = await context.cursor.insertText(said);
    const kept = await this.kept(context, said, typed.ok ? 'typed' : 'not-typed', typed.ok ? '' : typed.message);
    if (typed.ok) return;
    const message = kept.ok
      ? text(context, 'dictation.not_typed', { reason: typed.message, said })
      : text(context, 'dictation.not_typed_nor_kept', { reason: typed.message, kept: kept.message, said });
    return { ok: false, retriable: false, message };
  }

  private heard(context: DictationContext, own: Open, event: LiveTranscriptionEvent): void {
    if (own.ended) return;
    if (event.kind === 'final') {
      const said = event.text.trim();
      if (said !== '') own.said.push(said);
    } else if (event.kind === 'ended' && !own.stopping) {
      this.end(own);
      void this.cutShort(context, own, event);
    }
  }

  // Ended before the person stopped it: what was said is never typed
  // somewhere they did not expect, only kept. A newer listener is told of
  // here; a failure the Shell already tells. Words that could not be kept
  // are said whole.
  private async cutShort(context: DictationContext, own: Open, ended: Extract<LiveTranscriptionEvent, { kind: 'ended' }>): Promise<void> {
    const said = spoken(own.said);
    const takenBy = ended.reason === 'mic-taken';
    const why = takenBy ? text(context, 'dictation.reason_mic_taken') : ended.reason === 'failed' ? ended.failure.message : '';
    if (said === '') {
      if (takenBy) await context.toasts.show({ text: text(context, 'dictation.mic_taken'), tone: 'warning' });
      return;
    }
    const kept = await this.kept(context, said, 'cut-short', why);
    if (!kept.ok) await context.toasts.show({ text: text(context, takenBy ? 'dictation.mic_taken_not_kept' : 'dictation.cut_short_not_kept', { kept: kept.message, said }), tone: 'warning' });
    else if (takenBy) await context.toasts.show({ text: text(context, 'dictation.mic_taken_kept'), tone: 'warning' });
  }

  private kept(context: DictationContext, said: string, took: Took, reason: string): Promise<Result> {
    return keep(context.store, { at: this.clock.now(), text: said, took, reason }, this.clock.suffix());
  }

  private end(own: Open): void {
    own.ended = true;
    if (this.open === own) this.open = null;
  }
}
