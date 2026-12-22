import type { ConfigurationContext, LiveTranscription, LiveTranscriptionEvent, Subscription } from '../../../application';
import { text } from '../text.ts';
import { ds, h, info } from './dom.ts';

const PHRASE = 'hey frontier';
// Where this surface keeps the phrase a person tries.
const PHRASE_PREFERENCE = 'phrase';
// How long nobody speaking after the phrase is before it waits again.
const SILENT_MS = 8000;

// A wake word tried on this surface: it waits for the phrase, shows what is
// said after it, and waits again, as a panel on a wall would.
export function trialOf(context: ConfigurationContext): { element: HTMLElement; stop(): void } {
  const t = (token: string, values: Record<string, string | number> = {}): string => text(context, token, values);
  const kept = context.surfacePreferences.get<unknown>(PHRASE_PREFERENCE);
  const phrase = h('input', { type: 'text', name: 'phrase', maxlength: '60', autocomplete: 'off', ...info(t('trial.phrase'), t('info.trial_phrase')) });
  phrase.value = typeof kept === 'string' && kept !== '' ? kept : PHRASE;
  const button = h('button', { type: 'submit', 'data-variant': 'outline' });
  const state = h('p', { class: 'trial-state', role: 'status', 'aria-live': 'polite' });
  const said = h('p', { class: 'trial-said' });

  interface Try { live: LiveTranscription | null; wait: Subscription | null; silent: ReturnType<typeof setTimeout> | undefined; speaking: boolean }
  let trying: Try | null = null;

  const draw = (): void => {
    const on = trying !== null;
    button.textContent = t(on ? 'trial.stop' : 'trial.start');
    for (const [name, value] of Object.entries(info(t(on ? 'trial.stop' : 'trial.start'), t(on ? 'info.trial_stop' : 'info.trial_start')))) button.setAttribute(name, value);
    phrase.readOnly = on;
  };
  const stop = (message = ''): void => {
    const own = trying;
    trying = null;
    clearTimeout(own?.silent);
    own?.wait?.unsubscribe();
    own?.live?.cancel();
    state.textContent = message;
    draw();
  };
  const wait = async (own: Try): Promise<void> => {
    clearTimeout(own.silent);
    own.speaking = false;
    const { live } = own;
    if (live === null) return;
    const waiting = await context.methods.subscribe<{ phrase: string }>(context.applicationId, 'wait-for-phrase', { id: live.id, phrases: [phrase.value] }, (heard) => {
      if (trying !== own) return;
      state.textContent = t('trial.heard', { phrase: heard.phrase });
      said.textContent = '';
      if (!own.speaking) own.silent = setTimeout(() => void wait(own), SILENT_MS);
    });
    if (trying !== own) {
      if (waiting.ok) waiting.value.unsubscribe();
      return;
    }
    if (!waiting.ok) {
      stop(t('trial.failed', { message: waiting.message }));
      return;
    }
    own.wait = waiting.value;
    waiting.value.onLost?.((failure) => {
      if (trying === own && own.wait === waiting.value && failure.retriable) void wait(own);
    });
    state.textContent = t('trial.waiting', { phrase: phrase.value });
  };
  const heard = (own: Try, event: LiveTranscriptionEvent): void => {
    if (trying !== own) return;
    if (event.kind === 'speech-started') {
      own.speaking = true;
      clearTimeout(own.silent);
    } else if (event.kind === 'partial' || event.kind === 'final') {
      said.textContent = event.text;
      if (event.kind === 'final') void wait(own);
    } else if (event.kind === 'ended' && event.reason === 'failed') stop(t('trial.failed', { message: event.failure.message }));
    else if (event.kind === 'ended') stop(t('trial.taken'));
  };
  const start = async (): Promise<void> => {
    const own: Try = { live: null, wait: null, silent: undefined, speaking: false };
    trying = own;
    said.textContent = '';
    state.textContent = t('trial.opening');
    draw();
    const live = await context.speechTranscription.live({ language: 'en-US' }, (event) => heard(own, event));
    if (!live.ok) {
      if (trying === own) stop(t('trial.failed', { message: live.message }));
      return;
    }
    if (trying !== own) {
      live.value.cancel();
      return;
    }
    own.live = live.value;
    if ((live.value.id as string | undefined) === undefined) stop(t('trial.too_old'));
    else if (live.value.applicationId !== context.applicationId) stop(t('trial.another'));
    else await wait(own);
  };

  const form = h('form', { class: 'settings trial', novalidate: true, 'aria-label': t('trial.heading') },
    h('h2', {}, t('trial.heading')),
    h('label', {}, t('trial.phrase'), phrase, h('small', {}, t('trial.phrase_help'))),
    ds('frontier-row', { wrap: true }, button),
    state,
    said,
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (trying === null) void start();
    else stop();
  });
  phrase.addEventListener('input', () => {
    if (phrase.value.trim() === '' || phrase.value === PHRASE) context.surfacePreferences.delete(PHRASE_PREFERENCE);
    else context.surfacePreferences.set(PHRASE_PREFERENCE, phrase.value);
  });
  draw();
  return { element: form, stop: () => stop() };
}
