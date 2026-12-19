import type { Result, Store } from '../../application';

// Each thing dictated is kept under its own key, so two Surfaces dictating at
// once never write over each other: the time it ended, zero-padded so the
// keys sort oldest first, and a few random letters.
export const HISTORY_PREFIX = 'dictation/';
// The most kept; past it, the oldest go.
export const HISTORY_KEPT = 200;
const AT_DIGITS = 15;

// What took the words: the cursor typed them, it did not (with why), or a
// newer listener or a failure ended the dictation before the person did.
export type Took = 'typed' | 'not-typed' | 'cut-short';

export interface Dictated {
  at: number;
  text: string;
  took: Took;
  // Why they were not typed, or why the dictation ended; empty when typed.
  reason: string;
}

const TOOK: readonly Took[] = ['typed', 'not-typed', 'cut-short'];

export function dictatedOf(value: unknown): Dictated | null {
  if (typeof value !== 'object' || value === null) return null;
  const { at, text, took, reason } = value as Record<string, unknown>;
  if (typeof at !== 'number' || !Number.isFinite(at) || typeof text !== 'string' || text === '') return null;
  if (typeof took !== 'string' || !TOOK.includes(took as Took)) return null;
  return { at, text, took: took as Took, reason: typeof reason === 'string' ? reason : '' };
}

export const keyOf = (at: number, suffix: string): string => `${HISTORY_PREFIX}${String(Math.max(0, Math.floor(at))).padStart(AT_DIGITS, '0')}-${suffix}`;

// Keeps one thing dictated, then lets the oldest go past HISTORY_KEPT. Only
// the keeping itself can fail: a key that will not go is left for the next.
export async function keep(store: Pick<Store, 'putJson' | 'list' | 'delete'>, dictated: Dictated, suffix: string): Promise<Result> {
  const put = await store.putJson({ key: keyOf(dictated.at, suffix), value: dictated });
  if (!put.ok) return put;
  const listed = await store.list(HISTORY_PREFIX);
  if (listed.ok && listed.value.length > HISTORY_KEPT) {
    const oldest = [...listed.value].sort().slice(0, listed.value.length - HISTORY_KEPT);
    await Promise.all(oldest.map((key) => store.delete(key)));
  }
  return { ok: true, value: undefined };
}
