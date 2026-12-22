# Transcription

A Frontier Application that transcribes what is said into a surface's
microphone on your own workers, with nothing sent anywhere else. It is one of
Frontier's Initial Applications, written against Frontier's Application
Interface (`interfaces/application.d.ts`) like any other Application.

Its id is `github.com/frontierengineer/application-transcription`, the
repository it is published from.

It offers one Speech Transcriber, **Transcription**, which transcribes English
as it is spoken with the model chosen on its configuration view, Whisper
base.en unless another is. A person chooses it, and the worker it runs on, in
the Speech tab of Settings.

It also offers **dictation**, beside the real time a chat holds: a key, then
speech, then the key again, and the words are typed where the cursor is.

## Dictation

Press **Ctrl+Shift+Space** (**Cmd+Shift+Space** on a Mac) on a Workstation, or
run **Start or stop dictation** from the Command Palette, and speak. Nothing
is typed while you speak. Press the key again to stop: the microphone is let
go and everything said is typed at the cursor, once, as one line, into
whatever has the focus: a chat's composer, a terminal, any Panel's field.
Nothing is sent and no Turn starts. The key can be bound to another chord in
the Key bindings tab of Settings.

- **The key works while another app has the focus**, on a Workstation: an
  editor, a browser, a terminal outside Frontier. Frontier holds the chord at
  the operating system, so the press reaches it, and the words are typed into
  whatever has the focus there. A chord bound in its place must be one chord
  holding Cmd, Ctrl or Alt. Where the operating system refuses the chord, as
  when another app holds it, or a Wayland desktop with no global shortcuts
  portal, the key works only while Frontier has the focus, and a notice says
  so once, with why.
- **A tone rises** as it starts listening, and **another falls** as it stops,
  so you hear it start and end without looking. Frontier plays them and tells
  the speech transcriber what it plays, as it does with everything Frontier
  says aloud, so a tone is never heard as speech.

- **What hears it** is the speech transcriber set as main in the Speech tab,
  whichever it is, in the Surface's language, through Core's live
  transcription: Transcription never sees the audio.
- **While it listens** the Badge Dock says so, as it does for every listener:
  Waiting until something is said, Listening while it is, with Transcription
  named in its info.
- **One line**: what was said is typed with no line break in it, so a terminal
  never runs what it heard.
- **It ends** at the next press and at no other time on its own, except when
  another listener takes the microphone, as a chat's real time turned on does,
  or when it fails. Either of those types nothing, so nothing lands somewhere
  the person did not expect; another listener is told of in a notice, and a
  failure the Shell tells with why.
- **Holding the key** is one press: the key repeating, while it is held, runs
  nothing more.
- **Only a person starts it**, at the Surface they are at: an agent that
  calls the Action is refused, in a Session or outside any, and a Surface that
  is not a Workstation, with no cursor to type at, answers that it is
  unavailable.
- **Nothing said is lost**: each thing dictated is kept in the **Dictation
  history** Panel, on every Surface, newest first, the last 200 of them: typed,
  not typed and why, or cut short. With nothing dictated yet the Panel holds
  one control, **Start or stop dictation**, named as the Action it runs, since
  pressed while dictation listens it stops it. Each can be inserted at the cursor, where
  the focus was before Insert was pressed, or copied. When the cursor does not
  take what was said, as when nothing that takes text has the focus, the press
  that stopped it answers why, the words themselves, and that they are kept
  there. Each is kept in the Application's store at
  `dictation/<time>-<letters>`, so two Surfaces dictating at once keep both;
  **Delete** removes one, and **Clear** removes them all, on every Surface.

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

From the moment it runs on a worker, it gets the chosen model ready
there, and its readiness in the Speech tab of Settings says how far it has got:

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

The configuration view, opened from Transcription's row in Applications, keeps
the settings in the Application's store at `settings/transcription` as JSON. The worker reads
them when it mounts and follows every change from then on, without a
restart. A value that is missing or not valid is its default, and a number
outside its range is the nearest it allows (`src/settings.ts`).

| Setting | Default | Range | What it does |
| --- | --- | --- | --- |
| `model` | `whisper-base-en` | an id in `MODELS` | The model that transcribes. Another one is prepared as above. |
| `settleMs` | 700 | 200 to 3000 | The pause that settles what was said into its final text. |
| `vadThreshold` | 0.5 | 0.1 to 0.9 | How sure Silero must be that it hears speech. Raise it where noise is taken for speech. |
| `phraseThreshold` | 0.1 | 0.05 to 0.9 | How sure the keyword model must be that it heard a wake word. Raise it if one is heard when nobody said it. One of a single word is never below 0.4. |
| `partialEveryMs` | 300 | 100 to 5000 | The least time between two partial decodes of one utterance. |
| `threads` | 0 | 0 to 32 | The threads decoding uses; 0 is all the worker's cores but one, up to 8. Each further piece of speech decoded at the same time takes about one core more. Another number loads the model again. |

`settleMs` and `vadThreshold` apply from the next live transcription,
`partialEveryMs` at once. Another `phraseThreshold`, or another model, ends a live
transcription that waits for a wake word, for its application to open it again.

## How it hears

Silero's voice activity detector listens to the microphone's audio and hands
the model only what someone said, since Whisper, given silence or noise,
makes up words. While someone speaks, the stream publishes `speech-started`,
then a partial of what it has heard so far, once it has heard a second of
it, since words over a reply are what stops the reply, and from then no more
often than `partialEveryMs`, nor than twice as long as the last decode took, so
a slow worker keeps up. A pause of `settleMs`
settles the utterance: its `final`, decoded with the 0.4 s before it, as Silero
may mark a quiet beginning late, then `speech-ended`, which waits while the
person is already speaking again, so a reply spoken over never plays on before
the words over it are known. It does not judge turns, so an application
decides when the person has finished. Its finals carry no word timings.

One engine hears everyone who speaks to the worker, each on a surface of their
own. Finals are decoded before partials, the one that ended first before the
others, since an application waits for a final; partials take turns, so nobody
holds up the rest (`src/turns.ts`). Where the worker has cores beyond `threads`
it decodes two or three pieces of speech at once, with room kept for a final
(`decodesAtOnce` in `src/settings.ts`). Each person's finals are published in
the order they were said. A partial is of everything heard by its turn, comes
less often the more people speak, and is skipped when its utterance ended
first.

It hears English alone; another language is refused.

## Waiting for a wake word

An application can have a live transcription wait for a phrase before it
transcribes anything, for a panel on a wall that listens all day. `live()`
answers with the live transcription's `id` and the `applicationId` of whoever
transcribes it, and Transcription has the method `wait-for-phrase` for them:

```ts
const SILENT_MS = 8000;

async function listen(context: PanelContext, act: (said: string) => void, show: (state: string) => void): Promise<void> {
  let silent: ReturnType<typeof setTimeout> | undefined;
  let speaking = false;
  let awake = false;
  let paused = false;
  const showWaiting = (): void => show(paused ? 'Paused while you talk' : 'Say “hey frontier”');
  const again = (): void => { setTimeout(() => void listen(context, act, show), 5000); };

  const live = await context.speechTranscription.live({ yields: true }, (event) => {
    if (event.kind === 'paused' || event.kind === 'resumed') {
      paused = event.kind === 'paused';
      if (awake) void wait();
      else showWaiting();
    }
    if (event.kind === 'speech-started') {
      speaking = true;
      clearTimeout(silent);
    }
    if (event.kind === 'final') {
      act(event.text);
      void wait();
    }
    if (event.kind === 'ended' && event.reason === 'failed') again();
  });
  if (!live.ok) return again();
  const { id, applicationId } = live.value;

  const wait = async (): Promise<void> => {
    clearTimeout(silent);
    speaking = false;
    awake = false;
    const waiting = await context.methods.subscribe<{ phrase: string }>(applicationId, 'wait-for-phrase', { id, phrases: ['hey frontier'] }, () => {
      awake = true;
      show('Listening');
      if (!speaking) silent = setTimeout(() => void wait(), SILENT_MS);
    });
    if (waiting.ok) {
      waiting.value.onLost?.((failure) => { if (failure.retriable) void wait(); });
      return showWaiting();
    }
    live.value.cancel();
    again();
  };
  await wait();
}
```

- It answers once it waits. From then on nothing is published, not even
  `speech-started`, until one of the phrases is heard: the method then
  publishes `{ phrase, atMs }` once, and what is said after it is transcribed,
  in the same breath too, as in "hey frontier, show me my devices".
- It takes 1 to 8 phrases of English words, any a person chooses, with no
  training for them. Two words or more are told apart from other talk far
  better than one.
- `yields` lets it listen all day beside everything else: a chat spoken on the
  same surface has the microphone while it lasts, and it hears nothing until
  `resumed`. Without it, the newer one ends it with `mic-taken`.
- The microphone belongs to the surface, and each surface waits for itself.
  When several that wait for the same phrase hear it said, the one nearest to
  the person wakes and the others wait on. It then wakes half a second later;
  where no other waits for that phrase, nothing is waited for.
- **A wait that is lost ends the live transcription** with a Failure that is
  retriable, as when Transcription's host starts again or its settings change.
  An application that opens it again when it fails, as above, never goes deaf
  without knowing.
- The subscription's `onLost` says when the wait itself ended: retriable when
  the connection to Transcription's host dropped, where waiting again within
  10 seconds keeps the live transcription; not retriable once the phrase was
  heard or a newer wait took its place.
- Ending the subscription before the phrase leaves the live transcription
  silent, never transcribing, and ends it after 10 seconds unless it waits
  again.
- Another transcriber need not offer this: its answer is then Unavailable.

It costs little, as each step hears only what the one before it let through
(`src/phrases/`), and the model that transcribes is not run at all:

1. **A gate** hears everything: whether the room, above 300 Hz, is louder than
   it has lately been.
2. **Silero** hears only what is louder, and says whether it is a voice.
3. **A keyword model**, 6 MB, downloaded the first time a phrase is waited for,
   hears only what Silero takes for a voice, with a little before it.

Measured on an Intel Xeon X5670:

| | |
| --- | --- |
| Over a day in a home, with people and a television | under 3% of one core; Silero heard 44% of it, the keyword model 28% |
| Television hours | 7 to 9% of one core |
| A quiet hour at night | 0.1 to 0.2% of one core; the keyword model heard none of it |
| Heard by mistake, in 15.4 hours of a home and of people reading aloud | seven phrases of two words or more, never; "computer" alone, 3 times in the 10 hours at home |
| Heard when said, the voice 20 dB above the room | 253 of 256 |
| 10 dB above it | 221 of 256 |
| 5 dB above it | about 160 of 256 |

Which surface is nearest is told by how far the voice swings between its
sounds and its pauses, which a wall and an echo flatten, and not by how loud it
is, as each surface turns its own microphone up (`src/phrases/nearest.ts`).
With 16 voices saying "hey frontier" in one room of a measured pair, a surface
two metres into the next room heard 3 of them and one just inside its doorway
14. The surface in the room with the person was chosen 17 times of 18 against
one 1.5 m or more into the next room; at the doorway itself it is nearly even.

While it waits, nothing is written to the activity either; the phrase heard is,
with how much of the wait each step ran for. The configuration view tries a
wake word on the surface it is open on.

## Activity and decoding

The worker records what the engine does, with timings, so a person can see
where time goes. Each live transcription has a short id of its own (`s1`,
`s2`), and each thing said in it another (`u1`, `u2`). It keeps two logs,
each with a panel of its own, so that the audio and the decoding, which never
pause while someone speaks, can be watched apart from what was said and push
none of it out of what is kept.

| Panel | Kept at | Kept | Written at most |
| --- | --- | --- | --- |
| **Transcription activity** (`activity`) | `activity/<workerId>` | the last 300 events | every 300 ms |
| **Transcription decoding** (`decoding`) | `decoding/<workerId>` | the last 300 events | every 2 s |

Every kind of event is in one log only (`KINDS` in `src/activity.ts`):

- **Transcription activity** holds what happened to what was said, and to the
  engine:
  - a live transcription: `opened`; `speech-started` and `speech-ended`;
    `queued`, a partial or final waiting for other decodes; `skipped`, a
    partial whose speech ended before its turn; `partial` and `final`, with
    what was heard; `latency`, the time from the end of speech to its final
    being published; `flush`, `ended` and `cancelled`; `phrase-waiting`,
    `phrase-heard` and `phrase-stopped`, a wait for a wake word and how much of
    it each step ran for; `phrase-elsewhere`, a phrase that another surface
    heard from nearer;
  - getting a model ready: `preparing`, `installing`, `downloading` with its
    progress, `downloaded`, `loading`, `ready`, `switching` to another model,
    `freed`, the files removed, `settings` that changed, and `disposed`, when
    the engine is taken off the worker;
  - `failed` and `error`: every failure, a decode's included.
- **Transcription decoding** holds the steady stream behind it: `audio`,
  summed up once a second as the milliseconds of audio that came in that
  second of wall time and the longest wait between two pieces of it; and
  `decoded`, each decode with the audio it decoded, how long it took and its
  real-time factor.

A log is written only when something changed, as `{ workerId, workerName,
model, updatedAt, events }`. Each event is `{ at, stream, kind, detail,
openedAt?, ms?, audioMs?, model? }`. An earlier version kept both logs as one
under `activity/<workerId>`: the activity panel shows such a record without
its audio, until the engine replaces it as it next mounts.

Both panels show a section for each Worker, oldest first and kept scrolled to
the newest; for a person who scrolled up, what they are reading stays where it
is. A live transcription's events are timed from its opening, the engine's by
the clock. What was slow stands out: a final published more than a second
after speech ended, a decode slower than half its audio, and a second in which
less than 0.9 s of audio arrived. Each Worker's section sums up its latest live
transcription: its model, with the median time from the end of speech to the
final in one panel, and the median decode and the rate the audio arrives at in
the other. Clear deletes that panel's key for the Worker, and leaves the other
panel's; what the engine does next shows again.

## Checking it

```
node scripts/check.mjs                      Frontier checkout at ../../frontier
FRONTIER_REPO=/path/to/frontier node scripts/check.mjs
```

This type-checks the Application against the Application Interface, runs its
tests against a stand-in for sherpa-onnx, the network and the store, drives
its configuration view and its two panels in Chromium with Frontier's design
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
- The keyword model, trained on GigaSpeech by the makers of sherpa-onnx: Apache
  2.0
