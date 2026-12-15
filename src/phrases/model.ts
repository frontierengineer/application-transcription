import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fetchAll, megabytes, present, type Remote } from '../files.ts';
import { type Machine, messageOf } from '../machine.ts';
import { Serial } from '../preparing.ts';
import type { KeywordSpotter, Sherpa } from '../runtime.ts';
import { cutOf, type Pieces, piecesOf } from './pieces.ts';

// The keyword model: a small speech model, about 6 MB, that hears only the
// phrases it is given and any a person chooses, with no training for them.
// Trained on GigaSpeech by the makers of sherpa-onnx, Apache 2.0.
const KEYWORDS = 'https://huggingface.co/mobilebytesensei/sherpa-onnx-kws-zipformer-gigaspeech-3.3M/resolve/e8ca74a794ce66e38a100e7c60c0214189ff4100';

export interface PhraseFiles {
  encoder: Remote;
  decoder: Remote;
  joiner: Remote;
  tokens: Remote;
  pieces: Remote;
}

export const PHRASE_FILES: PhraseFiles = {
  encoder: { name: 'encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx', url: `${KEYWORDS}/encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx`, bytes: 4807159, sha256: '1e721676515bcd42a186979733981213c66c80db680e1cc582dfedf3be76e678' },
  decoder: { name: 'decoder-epoch-12-avg-2-chunk-16-left-64.onnx', url: `${KEYWORDS}/decoder-epoch-12-avg-2-chunk-16-left-64.onnx`, bytes: 1063189, sha256: 'f61ebd3eed3773a44d088d53dfae92dbb6aec4839f4dcaee2d402414741663a3' },
  joiner: { name: 'joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx', url: `${KEYWORDS}/joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx`, bytes: 163380, sha256: 'eae9da0c7e1e6c6a3f4cc42d167899c388f6c6701b94cb96320e4f55df79624c' },
  tokens: { name: 'tokens.txt', url: `${KEYWORDS}/tokens.txt`, bytes: 5006, sha256: 'fd2ded4050a55d2b1578870ba8697d02371980217806b7558bd0a5cc60f3ba53' },
  pieces: { name: 'bpe.model', url: `${KEYWORDS}/bpe.model`, bytes: 244837, sha256: 'c8a2a0129c4ab8e463164c142f82d25649661b122c8cd0b7aab5c9e80b90ad24' },
};

// The directory its files are kept in, beside the models'.
export const PHRASES_DIRECTORY = 'phrases';

export const MOST_PHRASES = 8;
const LONGEST_PHRASE = 60;
// Fewer pieces than these, as of "hey", are in too much of what people say.
const FEWEST_PIECES = 3;
// How sure the model must be of a phrase of one word, however willing it is told
// to be: in ten hours of a home with its television on, "computer" was heard
// eleven times by mistake without this and three with it, and seven phrases of
// two words or more never.
const ONE_WORD = 0.4;
// How many spotters are kept loaded, each for a set of phrases.
const KEPT = 3;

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

export type Ready = { ok: true; spotter: KeywordSpotter } | { ok: false; reason: string; phrase?: true };

export class PhraseModel {
  private readonly machine: Machine;
  private readonly placed: string;
  private readonly files: PhraseFiles;
  private readonly note: (detail: string) => void;
  private readonly turn = new Serial();
  private vocabulary: { pieces: Pieces; tokens: ReadonlySet<string> } | null = null;
  private readonly spotters = new Map<string, KeywordSpotter>();

  // placed is the engine's own directory, and note says what is downloaded.
  constructor(machine: Machine, placed: string, note: (detail: string) => void, files: PhraseFiles = PHRASE_FILES) {
    this.machine = machine;
    this.placed = join(placed, PHRASES_DIRECTORY);
    this.files = files;
    this.note = note;
  }

  // What hears these phrases, its files downloaded the first time. threshold
  // is how sure it must be, from 0 to 1.
  spotter(sherpa: Sherpa, phrases: readonly string[], threshold: number): Promise<Ready> {
    return this.turn.run(async () => {
      try {
        return await this.load(sherpa, phrases, threshold);
      } catch (thrown) {
        return { ok: false, reason: `The keyword model did not load: ${messageOf(thrown)}` };
      }
    });
  }

  private async load(sherpa: Sherpa, phrases: readonly string[], threshold: number): Promise<Ready> {
    const key = JSON.stringify([threshold, ...phrases]);
    const held = this.spotters.get(key);
    if (held !== undefined) return { ok: true, spotter: held };
    const { encoder, decoder, joiner, tokens, pieces } = this.files;
    const files = [encoder, decoder, joiner, tokens, pieces];
    if (!(await present(this.placed, files))) {
      const fetched = await fetchAll(this.machine, files, this.placed, () => undefined);
      if (!fetched.ok) return { ok: false, reason: `The keyword model could not be downloaded: ${fetched.reason}` };
      this.note(`The keyword model is on this worker, ${megabytes(files.reduce((sum, { bytes }) => sum + bytes, 0))} MB.`);
    }
    const at = ({ name }: Remote): string => join(this.placed, name);
    this.vocabulary ??= {
      pieces: piecesOf(new Uint8Array(await readFile(at(pieces)))),
      tokens: new Set((await readFile(at(tokens), 'utf8')).split('\n').map((line) => line.split(/\s/)[0] ?? '')),
    };
    const lines: string[] = [];
    for (const phrase of phrases) {
      const cut = cutOf(phrase, this.vocabulary.pieces);
      // sherpa-onnx ends the whole process at a piece it does not know.
      if (cut === null || !cut.every((piece) => this.vocabulary?.tokens.has(piece))) return { ok: false, phrase: true, reason: `“${phrase}” has sounds the keyword model does not know` };
      if (cut.length < FEWEST_PIECES) return { ok: false, phrase: true, reason: `“${phrase}” is too short to tell from other talk: use two words or more` };
      lines.push(`${cut.join(' ')} #${phrase.includes(' ') ? threshold : Math.max(threshold, ONE_WORD)} @${phrase.replaceAll(' ', '_')}`);
    }
    await mkdir(this.placed, { recursive: true });
    const list = join(this.placed, 'keywords.txt');
    await writeFile(list, `${lines.join('\n')}\n`);
    const spotter = new sherpa.KeywordSpotter({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: { transducer: { encoder: at(encoder), decoder: at(decoder), joiner: at(joiner) }, tokens: at(tokens), numThreads: 1, provider: 'cpu', debug: 0 },
      maxActivePaths: 4,
      numTrailingBlanks: 1,
      keywordsScore: 1,
      keywordsThreshold: threshold,
      keywordsFile: list,
    });
    this.spotters.set(key, spotter);
    for (const old of [...this.spotters.keys()].slice(0, -KEPT)) this.spotters.delete(old);
    return { ok: true, spotter };
  }
}

// The phrase as a person wrote it, of the name the keyword model gives it.
export const phraseNamed = (name: string): string => name.replaceAll('_', ' ');
