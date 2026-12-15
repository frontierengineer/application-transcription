// The keyword model hears a phrase as pieces of words, such as ▁HEY ▁FR ON T I
// ER, and which ones is the model's own choice: SentencePiece's, whose pieces,
// each with a score, are in the model's bpe.model. This reads them and cuts a
// phrase the way the model was trained.

export type Pieces = ReadonlyMap<string, number>;

// bpe.model is a protocol buffer: its field 1, again and again, is a piece,
// whose own field 1 is its text and field 2 its score, a 32-bit float.
export function piecesOf(bytes: Uint8Array): Pieces {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pieces = new Map<string, number>();
  let at = 0;
  const varint = (): number => {
    for (let value = 0, unit = 1; ; unit *= 128) {
      const byte = bytes[at++] ?? 0;
      value += (byte & 127) * unit;
      if (byte < 128) return value;
    }
  };
  const fields = (end: number, read: (field: number, wire: number) => boolean): void => {
    while (at < end) {
      const tag = varint();
      const wire = tag & 7;
      if (read(Math.floor(tag / 8), wire)) continue;
      if (wire === 0) varint();
      else if (wire === 1) at += 8;
      else if (wire === 2) at += varint();
      else if (wire === 5) at += 4;
      else at = end;
    }
  };
  fields(bytes.length, (field, wire) => {
    if (field !== 1 || wire !== 2) return false;
    const length = varint();
    const end = Math.min(bytes.length, at + length);
    let text = '';
    let score = 0;
    fields(end, (inner, kind) => {
      if (inner === 1 && kind === 2) {
        const size = varint();
        text = new TextDecoder().decode(bytes.subarray(at, at + size));
        at += size;
        return true;
      }
      if (inner === 2 && kind === 5 && at + 4 <= end) {
        score = view.getFloat32(at, true);
        at += 4;
        return true;
      }
      return false;
    });
    at = end;
    if (text !== '') pieces.set(text, score);
    return true;
  });
  return pieces;
}

// The pieces of one word with the best total score, or null when the model
// has none for a letter of it.
function wordOf(word: string, pieces: Pieces): string[] | null {
  const letters = [...`▁${word}`];
  const best: { score: number; from: number }[] = [{ score: 0, from: 0 }];
  for (let to = 1; to <= letters.length; to++) {
    let chosen = { score: Number.NEGATIVE_INFINITY, from: -1 };
    for (let from = 0; from < to; from++) {
      const score = (best[from]?.score ?? Number.NEGATIVE_INFINITY) + (pieces.get(letters.slice(from, to).join('')) ?? Number.NEGATIVE_INFINITY);
      if (score > chosen.score) chosen = { score, from };
    }
    best.push(chosen);
  }
  const cut: string[] = [];
  for (let to = letters.length; to > 0;) {
    const from = best[to]?.from ?? -1;
    if (from < 0) return null;
    cut.unshift(letters.slice(from, to).join(''));
    to = from;
  }
  return cut;
}

export function cutOf(phrase: string, pieces: Pieces): string[] | null {
  const words = phrase.toUpperCase().split(/\s+/).filter((word) => word !== '').map((word) => wordOf(word, pieces));
  return words.length === 0 || words.includes(null) ? null : words.flatMap((word) => word ?? []);
}
