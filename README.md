# Transcription

A Frontier Application that transcribes what is said into a surface's
microphone on your own workers, with nothing sent anywhere else. It is one of
Frontier's Initial Applications, written against Frontier's Application
Interface (`interfaces/application.d.ts`) like any other Application.

Its id is `github.com/frontierengineer/application-transcription`, the
repository it is published from.

It offers one Speech Transcriber, **Whisper**: Whisper distil-large-v3
transcribes English as it is spoken. A person places it on a worker, and sets
it as the main one, in Workers, Speech.

## What it does

From the moment it is placed on a worker, it gets itself ready there, and its
readiness in Workers, Speech says how far it has got:

1. **Installs sherpa-onnx**, the runtime that runs the model, at the version
   this Application pins (`SHERPA_ONNX_VERSION` in `src/runtime.ts`). Its
   Node package `sherpa-onnx-node` carries a prebuilt addon for each
   platform, so it is installed on the worker itself, with the npm beside the
   Node that runs the worker, into the Application's own directory. Linux,
   macOS and Windows on x64 and arm64 are supported.
2. **Downloads its model** into its own directory on that worker, each file
   pinned by its URL, size and SHA-256 (`WHISPER_FILES` in
   `src/transcriber.ts`): about 984 MB. A file is kept under its name only
   once it checks out, and a dropped download continues where it stopped.
   The directory is removed when the engine moves off the worker.
3. **Loads the model** into memory.

A step that fails says why, and is tried again after 1, 4, 16, then every
60 minutes.

## How it hears

Silero's voice activity detector listens to the microphone's audio and hands
Whisper only what someone said, since Whisper, given silence or noise, makes
up words. While someone speaks, the stream publishes `speech-started`, then a
partial of what it has heard so far about once a second, or less often on a
worker that takes longer to decode. Half a second of quiet settles the
utterance: `speech-ended`, then its `final`. It does not judge turns, so an
application decides when the person has finished. Whisper decodes one piece
of speech at a time for every live transcription on the worker. Its finals
carry no word timings.

It hears English alone; another language is refused.

## Checking it

```
node scripts/check.mjs                      Frontier checkout at ../../frontier
FRONTIER_REPO=/path/to/frontier node scripts/check.mjs
```

This type-checks the Application against the Application Interface, runs its
tests against a stand-in for sherpa-onnx and the network, and bundles it the
way the Host does.

```
node scripts/try.ts <directory> <file.wav> [...] [--expect "words heard"]
```

This tries Whisper for real on this machine, exactly as a worker runs it. It
installs sherpa-onnx and downloads the model into the directory (about 1 GB,
kept for the next run), feeds each WAV file to it as a microphone would, and
prints what it heard. The Speech Application's own try script makes such
files.

## Licenses

This Application is MIT licensed. What it installs and downloads is not part
of it:

- sherpa-onnx: Apache 2.0
- Whisper distil-large-v3: MIT
- Silero VAD: MIT
