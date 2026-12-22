import type { ConfigurationContext } from '../../../application';
import { bytesOf, MODELS } from '../models.ts';
import { DEFAULTS, RANGES, SETTINGS_KEY, type Settings, settingsOf } from '../settings.ts';
import { failedToast, text } from '../text.ts';
import { watchStore } from '../watching.ts';
import { ds, h, info } from './dom.ts';
import { settingsCss } from './styles.ts';
import { trialOf } from './trial.ts';

type Tuned = keyof typeof RANGES;
const TUNED: readonly Tuned[] = ['settleMs', 'vadThreshold', 'phraseThreshold', 'partialEveryMs', 'threads'];

// The configuration view: which model Transcription runs, and how it listens,
// kept in the store at SETTINGS_KEY, which the worker follows as it changes.
export function mountSettings(context: ConfigurationContext): void {
  const t = (token: string, values: Record<string, string | number> = {}): string => text(context, token, values);
  const status = h('p', { role: 'status', 'aria-live': 'polite' });
  const alert = h('p', { role: 'alert' });
  const radios = new Map<string, HTMLInputElement>();
  const numbers = new Map<Tuned, HTMLInputElement>();
  // Whether the person changed the form since it was last saved or drawn.
  let edited = false;

  const models = MODELS.map((model) => {
    const radio = h('input', { type: 'radio', name: 'model', value: model.id });
    radios.set(model.id, radio);
    return h('label', { class: 'model', ...info(model.title, t('info.model', { model: model.title })) },
      radio,
      h('span', { class: 'model-text' },
        h('strong', {}, model.title, model.id === DEFAULTS.model ? ` ${t('settings.default_mark')}` : ''),
        h('small', {}, t('settings.model_size', { megabytes: Math.round(bytesOf(model) / 1_000_000), license: model.license })),
        h('small', {}, model.about),
      ),
    );
  });
  const fields = TUNED.map((key) => {
    const { min, max, step } = RANGES[key];
    const input = h('input', { type: 'number', name: key, min: String(min), max: String(max), step: String(step), inputmode: key === 'vadThreshold' || key === 'phraseThreshold' ? 'decimal' : 'numeric' });
    numbers.set(key, input);
    return h('label', info(t(`settings.${key}`), t(`info.${key}`)),
      t(`settings.${key}`),
      input,
      h('small', {}, t(`settings.${key}_help`, { min, max, default: DEFAULTS[key] })),
    );
  });

  const draw = (settings: Settings): void => {
    for (const [id, radio] of radios) radio.checked = id === settings.model;
    for (const [key, input] of numbers) input.value = String(settings[key]);
    edited = false;
  };
  const asked = (): Record<string, unknown> => {
    const chosen = [...radios.values()].find((radio) => radio.checked)?.value;
    const held: Record<string, unknown> = { model: chosen };
    for (const [key, input] of numbers) held[key] = input.value.trim() === '' ? undefined : Number(input.value);
    return held;
  };
  const save = async (settings: Settings, said: string): Promise<void> => {
    status.textContent = t('settings.saving');
    const written = await context.store.putJson({ key: SETTINGS_KEY, value: settings });
    status.textContent = '';
    if (!written.ok) {
      // An older Frontier gives no toasts, and the act finishes there all the same.
      void context.toasts?.show(failedToast(t, t('settings.not_saved'), written));
      return;
    }
    alert.textContent = '';
    draw(settings);
    void context.toasts?.show({ text: said, tone: 'success', priority: 'low' });
  };

  const saveButton = h('button', { type: 'submit', 'data-variant': 'primary', ...info(t('settings.save'), t('info.save')) }, t('settings.save'));
  const restoreButton = h('button', { type: 'button', 'data-variant': 'outline', ...info(t('settings.restore'), t('info.restore')) }, t('settings.restore'));
  const form = h('form', { class: 'settings', 'aria-label': t('settings.heading'), novalidate: true },
    h('h1', {}, t('settings.heading')),
    h('fieldset', {}, h('legend', {}, t('settings.model')), h('div', { class: 'models' }, models)),
    h('fieldset', {}, h('legend', {}, t('settings.listening')), h('div', { class: 'numbers' }, fields)),
    ds('frontier-row', { wrap: true }, saveButton, restoreButton),
    status,
    alert,
  );
  form.addEventListener('input', () => {
    edited = true;
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const held = asked();
    const settings = settingsOf(held);
    const kept = TUNED.some((key) => held[key] !== undefined && held[key] !== settings[key]);
    void save(settings, t(kept ? 'settings.saved_kept' : 'settings.saved'));
  });
  restoreButton.addEventListener('click', () => {
    void save({ ...DEFAULTS }, t('settings.restored'));
  });

  const load = async (): Promise<void> => {
    const read = await context.store.getJson(SETTINGS_KEY);
    if (!read.ok) {
      alert.textContent = t('settings.not_read', { message: read.message });
      return;
    }
    alert.textContent = '';
    if (!edited) draw(settingsOf(read.value));
  };
  draw(DEFAULTS);
  const trial = trialOf(context);
  document.body.append(h('style', {}, settingsCss), form, trial.element);
  const watching = watchStore(context.store, 'settings/', (change) => {
    if (change.key === SETTINGS_KEY) void load();
  }, () => void load());
  context.lifecycle.onUnmount(() => {
    watching.unsubscribe();
    trial.stop();
  });
  void load();
}
