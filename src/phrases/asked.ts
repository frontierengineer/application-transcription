export const MOST_PHRASES = 8;
const LONGEST_PHRASE = 60;

export type Phrases = { ok: true; phrases: string[] } | { ok: false; reason: string };

// The phrases of a caller's input, each in lower case with single spaces, or
// why they cannot be waited for.
export function phrasesOf(given: unknown): Phrases {
  if (!Array.isArray(given) || given.length === 0 || given.length > MOST_PHRASES) return { ok: false, reason: `phrases is a list of 1 to ${MOST_PHRASES} phrases` };
  const phrases: string[] = [];
  for (const each of given as unknown[]) {
    const phrase = typeof each === 'string' ? each.trim().toLowerCase().replace(/’/g, "'").replace(/\s+/g, ' ') : '';
    if (phrase === '' || phrase.length > LONGEST_PHRASE || !/^[a-z' ]+$/.test(phrase)) return { ok: false, reason: `a phrase is English words, at most ${LONGEST_PHRASE} letters, with no digits or punctuation, not ${JSON.stringify(each)}` };
    if (!phrases.includes(phrase)) phrases.push(phrase);
  }
  return { ok: true, phrases };
}
