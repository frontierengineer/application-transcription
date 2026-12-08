import type { Remote } from './files.ts';

// How sherpa-onnx runs a model, by the names of its files.
export type Recipe =
  | { kind: 'whisper'; encoder: string; decoder: string; tokens: string }
  | { kind: 'moonshine'; preprocessor: string; encoder: string; uncachedDecoder: string; cachedDecoder: string; tokens: string }
  | { kind: 'nemo-transducer'; encoder: string; decoder: string; joiner: string; tokens: string };

// A model a person can choose, its files pinned: each is downloaded into a
// directory of the model's own, named by its id.
export interface Model {
  id: string;
  title: string;
  // What it is good for, in one line.
  about: string;
  license: string;
  files: readonly Remote[];
  recipe: Recipe;
}

const HUGGING_FACE = 'https://huggingface.co/csukuangfj';
const BASE = `${HUGGING_FACE}/sherpa-onnx-whisper-base.en/resolve/59eea950fc76df2453efb57e6c0fd334548e8ffe`;
const SMALL = `${HUGGING_FACE}/sherpa-onnx-whisper-small.en/resolve/d9533f69affd85061aee349af7fea5cb2996dbbe`;
const DISTIL = `${HUGGING_FACE}/sherpa-onnx-whisper-distil-large-v3/resolve/589fe9a7ce0ca4f026841dd4ca073f8dbd09d5b8`;
const MOONSHINE = `${HUGGING_FACE}/sherpa-onnx-moonshine-base-en-int8/resolve/052b0798ad1bf046a140fdd4efcd9426530fa3f5`;
const PARAKEET = `${HUGGING_FACE}/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8/resolve/84b478d541cdbf0c296a7ab5f1e20a6f8f998114`;

// Silero's voice activity detector, which tells every model when someone
// speaks: Whisper alone, given silence or noise, makes up words.
export const SILERO: Remote = { name: 'silero_vad.onnx', url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx', bytes: 643854, sha256: '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6' };

export const MODELS: readonly Model[] = [
  {
    id: 'whisper-base-en',
    title: 'Whisper base.en',
    about: 'Quick on any recent laptop, and good for everyday dictation and commands.',
    license: 'MIT',
    files: [
      { name: 'base.en-encoder.int8.onnx', url: `${BASE}/base.en-encoder.int8.onnx`, bytes: 29120534, sha256: 'ef6b936f4c9b1d90a3b68634b60c4ed8576b26172b33c2535ec0e933c9edb823' },
      { name: 'base.en-decoder.int8.onnx', url: `${BASE}/base.en-decoder.int8.onnx`, bytes: 130669978, sha256: 'f7162ad6db2dbef16cfaeaa7f945b9d7dd9c1b8d472f6aca82f2273d185e4d41' },
      { name: 'base.en-tokens.txt', url: `${BASE}/base.en-tokens.txt`, bytes: 835554, sha256: '306cd27f03c1a714eca7108e03d66b7dc042abe8c258b44c199a7ed9838dd930' },
    ],
    recipe: { kind: 'whisper', encoder: 'base.en-encoder.int8.onnx', decoder: 'base.en-decoder.int8.onnx', tokens: 'base.en-tokens.txt' },
  },
  {
    id: 'whisper-small-en',
    title: 'Whisper small.en',
    about: 'Hears names and unusual words better than base.en, at about three times the work.',
    license: 'MIT',
    files: [
      { name: 'small.en-encoder.int8.onnx', url: `${SMALL}/small.en-encoder.int8.onnx`, bytes: 112442483, sha256: '8bdac288f369aa94ee2194059238c465ed82ea9d47ee8fa4a8c0a891873e462f' },
      { name: 'small.en-decoder.int8.onnx', url: `${SMALL}/small.en-decoder.int8.onnx`, bytes: 262223042, sha256: '710ccf890e10f3faa15f51ec346081a2723c9f3adb6e4da81c6573a5a6f877fb' },
      { name: 'small.en-tokens.txt', url: `${SMALL}/small.en-tokens.txt`, bytes: 835554, sha256: '306cd27f03c1a714eca7108e03d66b7dc042abe8c258b44c199a7ed9838dd930' },
    ],
    recipe: { kind: 'whisper', encoder: 'small.en-encoder.int8.onnx', decoder: 'small.en-decoder.int8.onnx', tokens: 'small.en-tokens.txt' },
  },
  {
    id: 'whisper-distil-large-v3',
    title: 'Whisper distil-large-v3',
    about: 'The most accurate Whisper here, for a worker with a fast processor; slow on a laptop.',
    license: 'MIT',
    files: [
      { name: 'distil-large-v3-encoder.int8.onnx', url: `${DISTIL}/distil-large-v3-encoder.int8.onnx`, bytes: 668147591, sha256: 'b4220a4b837a6d32d2b1e37fbe01123f511655bce92321691385728b49f5ea76' },
      { name: 'distil-large-v3-decoder.int8.onnx', url: `${DISTIL}/distil-large-v3-decoder.int8.onnx`, bytes: 314871757, sha256: 'c7b673da3cda2a0ef3f97c1c26a47ed9879a387cf15a59aca907ee08eb6a6a5b' },
      { name: 'distil-large-v3-tokens.txt', url: `${DISTIL}/distil-large-v3-tokens.txt`, bytes: 816730, sha256: 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126' },
    ],
    recipe: { kind: 'whisper', encoder: 'distil-large-v3-encoder.int8.onnx', decoder: 'distil-large-v3-decoder.int8.onnx', tokens: 'distil-large-v3-tokens.txt' },
  },
  {
    id: 'moonshine-base-en',
    title: 'Moonshine base',
    about: 'Made for live speech on small devices: its work grows with what was said, so short phrases come back soonest.',
    license: 'MIT',
    files: [
      { name: 'preprocess.onnx', url: `${MOONSHINE}/preprocess.onnx`, bytes: 14077290, sha256: 'ffa630d395c5ccf76f5d4954be5b882df76aaf6491519ec01fd82ea7a3819fb2' },
      { name: 'encode.int8.onnx', url: `${MOONSHINE}/encode.int8.onnx`, bytes: 50311494, sha256: '7e38770f776f2e5583a53b052936005df2ba5c833d7e09c2a5fd796b94bf73e2' },
      { name: 'uncached_decode.int8.onnx', url: `${MOONSHINE}/uncached_decode.int8.onnx`, bytes: 122120451, sha256: 'c01f4b35093bcac20d352d23a75a539e772964579f9d024a90e5e6f09cae9987' },
      { name: 'cached_decode.int8.onnx', url: `${MOONSHINE}/cached_decode.int8.onnx`, bytes: 99983837, sha256: '2db74e51cedf64a8b1be3c8192e0bb5e4923af0e90bd9e87f8e8771873f8ea03' },
      { name: 'tokens.txt', url: `${MOONSHINE}/tokens.txt`, bytes: 436688, sha256: '1165c2aeb9f72f457a83be2d459a09054f27490acd9b41bd43794dfd25e296ea' },
    ],
    recipe: { kind: 'moonshine', preprocessor: 'preprocess.onnx', encoder: 'encode.int8.onnx', uncachedDecoder: 'uncached_decode.int8.onnx', cachedDecoder: 'cached_decode.int8.onnx', tokens: 'tokens.txt' },
  },
  {
    id: 'parakeet-tdt-0.6b-v2',
    title: 'Parakeet TDT 0.6B v2',
    about: "NVIDIA's English model: very accurate, with punctuation and capitals, and quick for its size.",
    license: 'CC-BY-4.0',
    files: [
      { name: 'encoder.int8.onnx', url: `${PARAKEET}/encoder.int8.onnx`, bytes: 652282309, sha256: '92a10bd9c23936ea0566c29f963bc57c2a5df4261b6a8921c39abea66557ca8b' },
      { name: 'decoder.int8.onnx', url: `${PARAKEET}/decoder.int8.onnx`, bytes: 7257753, sha256: '4d097bae3bac5c96018d5293ba39f1b657296102b142affda40378f38b020f41' },
      { name: 'joiner.int8.onnx', url: `${PARAKEET}/joiner.int8.onnx`, bytes: 1739080, sha256: '77a29f3e5ac7d37074e0af465391b80f314015d5b97f0f90c6c7767f1d56f428' },
      { name: 'tokens.txt', url: `${PARAKEET}/tokens.txt`, bytes: 9384, sha256: 'ec182b70dd42113aff6c5372c75cac58c952443eb22322f57bbd7f53977d497d' },
    ],
    recipe: { kind: 'nemo-transducer', encoder: 'encoder.int8.onnx', decoder: 'decoder.int8.onnx', joiner: 'joiner.int8.onnx', tokens: 'tokens.txt' },
  },
];

export const DEFAULT_MODEL = 'whisper-base-en';

export const bytesOf = (model: Model): number => model.files.reduce((sum, file) => sum + file.bytes, 0);

// The model named by id, else the default, else the first.
export function modelOf(id: string, models: readonly Model[] = MODELS): Model {
  return models.find((model) => model.id === id) ?? models.find((model) => model.id === DEFAULT_MODEL) ?? (models[0] as Model);
}
