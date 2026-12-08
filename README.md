# Transcription

A Frontier Application that transcribes what is said into a surface's
microphone on your own workers, with nothing sent anywhere else. It is one of
Frontier's Initial Applications, written against Frontier's Application
Interface (`interfaces/application.d.ts`) like any other Application.

Its id is `github.com/frontierengineer/application-transcription`, the
repository it is published from.

It offers one Speech Transcriber, **Transcription**, which transcribes English
as it is spoken with the model chosen on its configuration view, Whisper
base.en unless another is. A person places it on a worker, and sets it as the
main one, in Workers, Speech.

## Models

Each runs on the worker's processor with sherpa-onnx, quantized to 8 bits
where sherpa-onnx offers it, and each of its files is pinned by its URL at a
fixed revision, its size and its SHA-256 (`MODELS` in `src/models.ts`).

| Model | Download | Good for |
| --- | --- | --- |
| Whisper base.en (the default) | 161 MB | Quick on any recent laptop, and good for everyday dictation and commands. |
| Whisper small.en | 376 MB | Hears names and unusual words better than base.en, at about three times the work. |
| Whisper distil-large-v3 | 984 MB | The most accurate Whisper here, for a worker with a fast processor; slow on a laptop. |
| Moonshine base | 287 MB | Made for live speech on small devices: its work grows with what was said, so short phrases come back soonest. |
| Parakeet TDT 0.6B v2 | 661 MB | NVIDIA's English model: very accurate, with punctuation and capitals, and quick for its size. |

## What it does

From the moment it is placed on a worker, it gets the chosen model ready
there, and its readiness in Workers, Speech says how far it has got:

1. **Installs sherpa-onnx**, the runtime that runs the model, at the version
   this Application pins (`SHERPA_ONNX_VERSION` in `src/runtime.ts`). Its
   Node package `sherpa-onnx-node` carries a prebuilt addon for each
   platform, so it is installed on the worker itself, with the npm beside the
   Node that runs the worker, into the Application's own directory. Linux,
   macOS and Windows on x64 and arm64 are supported.
2. **Downloads the model** into a directory of its own, named by the model's
   id, in the engine's directory on that worker, with Silero's voice activity
   detector beside it. A file is kept under its name only once its size and
   SHA-256 check out, and a dropped download continues where it stopped. The
   engine's directory is removed when the engine moves off the worker.
3. **Loads the model** into memory, then removes every other model's files
   from the engine's directory, among them those an earlier version kept
   there.

A step that fails says why, and is tried again after 1, 4, 16, then every
60 minutes.

Choosing another model, or another number of threads, starts over from step
2 for it: until it is ready, readiness says what it is doing and a new live
transcription answers Unavailable with that, while one already open goes on
with the model it opened with. The files of the model it had stay until the
new one is ready.

## Settings

The configuration view, on Transcription's detail view, keeps the settings in
the Application's store at `settings/transcription` as JSON. The worker reads
them when it mounts and follows every change from then on, without a
restart. A value that is missing or not valid is its default, and a number
outside its range is the nearest it allows (`src/settings.ts`).

| Setting | Default | Range | What it does |
| --- | --- | --- | --- |
| `model` | `whisper-base-en` | an id in `MODELS` | The model that transcribes. Another one is prepared as above. |
| `settleMs` | 700 | 200 to 3000 | The pause that settles what was said into its final text. |
| `vadThreshold` | 0.5 | 0.1 to 0.9 | How sure Silero must be that it hears speech. Raise it where noise is taken for speech. |
| `partialEveryMs` | 300 | 100 to 5000 | The least time between two partial decodes of one utterance. |
| `threads` | 0 | 0 to 32 | The threads decoding uses; 0 is all the worker's cores but one, up to 8. Another number loads the model again. |

`settleMs` and `vadThreshold` apply from the next live transcription,
`partialEveryMs` at once.

## How it hears

Silero's voice activity detector listens to the microphone's audio and hands
the model only what someone said, since Whisper, given silence or noise,
makes up words. While someone speaks, the stream publishes `speech-started`,
then a partial of what it has heard so far, once it has heard a second of
it, and from then no more often than `partialEveryMs`, nor than twice as long
as the last decode took, so a slow worker keeps up. A pause of `settleMs` settles the utterance:
`speech-ended`, then its `final`. It does not judge turns, so an application
decides when the person has finished. The model decodes one piece of speech
at a time for every live transcription on the worker; a partial whose
utterance ended before its turn is skipped, so the final waits on less. Its
finals carry no word timings.

It hears English alone; another language is refused.

## Activity

The worker records what the engine does, with timings, so a person can see
where time goes: getting a model ready (installing, downloading with its
progress, loading, ready, failed, switching models, the files freed), and for
each live transcription, by its own short id (`s1`, `s2`): its opening; the
audio arriving, summed once a second as the milliseconds of audio that came
in that second of wall time and the longest wait between two pieces of it;
speech starting and ending in the stream's audio; each partial and final
decode with the audio it decoded, how long it took and its real-time factor,
and what was published; the time from the end of speech to its final being
published; decodes waiting their turn; its end or cancelling; and errors.

The last 300 events of each Worker are kept in memory and written to the
store at `activity/<workerId>`, as `{ workerId, workerName, model,
updatedAt, events }`, at most every 250 ms and only when something changed.
Each event is `{ at, stream, kind, detail, ms?, audioMs?, model? }`
(`src/activity.ts`).

The **Transcription activity** panel shows them, a section for each Worker,
oldest first and kept scrolled to the newest unless the person scrolled up.
A live transcription's events are timed from its opening, the engine's by the
clock. A decode slower than half its audio, a final published more than a
second after speech ended, and a second in which less than 0.9 s of audio
arrived stand out. Each Worker's section sums up its latest live
transcription: its model, the median decode, the median time from the end of
speech to the final, and the rate the audio arrives at. Clear deletes the
Worker's key; what the engine does next shows again.

## Checking it

```
node scripts/check.mjs                      Frontier checkout at ../../frontier
FRONTIER_REPO=/path/to/frontier node scripts/check.mjs
```

This type-checks the Application against the Application Interface, runs its
tests against a stand-in for sherpa-onnx, the network and the store, drives
its configuration view and activity panel in Chromium with Frontier's design
system, and bundles it the way the Host does.

```
node scripts/try.ts <directory> <file.wav> [...] [--model <id>] [--expect "words heard"]
```

This tries a model for real on this machine, exactly as a worker runs it,
Whisper base.en unless `--model` names another. It installs sherpa-onnx and
downloads the model into the directory (kept for the next run), feeds each
WAV file to it as a microphone would, and prints what it heard with how long
each decode took. The Speech Application's own try script makes such files.

## Licenses

This Application is MIT licensed. What it installs and downloads is not part
of it:

- sherpa-onnx: Apache 2.0
- Whisper base.en, small.en and distil-large-v3: MIT
- Moonshine base: MIT
- Parakeet TDT 0.6B v2: CC-BY-4.0
- Silero VAD: MIT
