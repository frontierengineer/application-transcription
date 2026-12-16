import { DEFAULT_MODEL, MODELS, type Model, modelOf } from './models.ts';

// What a person tunes on the configuration view, kept in the store as JSON.
export interface Settings {
  model: string;
  // The pause that settles an utterance.
  settleMs: number;
  // How sure Silero must be that a window is speech, from 0 to 1.
  vadThreshold: number;
  // How sure the keyword model must be that it heard a phrase waited for, from
  // 0 to 1.
  phraseThreshold: number;
  // The least time between two partial decodes of one utterance.
  partialEveryMs: number;
  // For decoding; 0 lets the worker choose.
  threads: number;
}

export const SETTINGS_KEY = 'settings/transcription';

export const DEFAULTS: Settings = { model: DEFAULT_MODEL, settleMs: 700, vadThreshold: 0.5, phraseThreshold: 0.1, partialEveryMs: 300, threads: 0 };

export const RANGES = {
  settleMs: { min: 200, max: 3000, step: 50 },
  vadThreshold: { min: 0.1, max: 0.9, step: 0.05 },
  phraseThreshold: { min: 0.05, max: 0.9, step: 0.05 },
  partialEveryMs: { min: 100, max: 5000, step: 50 },
  threads: { min: 0, max: 32, step: 1 },
} as const;

type Tuned = keyof typeof RANGES;

function numberOf(value: unknown, key: Tuned): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULTS[key];
  const { min, max } = RANGES[key];
  const clamped = Math.min(max, Math.max(min, value));
  return key === 'vadThreshold' || key === 'phraseThreshold' ? Math.round(clamped * 100) / 100 : Math.round(clamped);
}

// The settings value holds, each member that is missing or not valid taken
// from the defaults, and each number kept to its range.
export function settingsOf(value: unknown, models: readonly Model[] = MODELS): Settings {
  const held = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const model = typeof held.model === 'string' && models.some(({ id }) => id === held.model) ? held.model : modelOf(DEFAULTS.model, models).id;
  return {
    model,
    settleMs: numberOf(held.settleMs, 'settleMs'),
    vadThreshold: numberOf(held.vadThreshold, 'vadThreshold'),
    phraseThreshold: numberOf(held.phraseThreshold, 'phraseThreshold'),
    partialEveryMs: numberOf(held.partialEveryMs, 'partialEveryMs'),
    threads: numberOf(held.threads, 'threads'),
  };
}

// The threads decoding takes: as many as asked, or for 0 all cores but one,
// from 1 to 8.
export const threadsFor = (threads: number, cores: number): number => (threads > 0 ? threads : Math.max(1, Math.min(8, cores - 1)));

// How many pieces of speech are decoded at once: one, and another for every
// two cores, or the one, the worker has beyond those threads, up to 3. Two at
// once on four cores take half as long again as one alone, and a quarter longer
// where there are more to spare; a fourth gains little.
export const decodesAtOnce = (threads: number, cores: number): number => Math.min(3, 1 + Math.max(0, Math.ceil((cores - threads) / 2)));
