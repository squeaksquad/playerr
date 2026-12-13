# Playerr engine prototype

Build-order step 1 from the design doc: prove that a browser can play FLAC
gapless, sample-accurately, at the file's own rate, with no hidden
resampling and with the decoded PCM verified against the FLAC MD5.

## Run

```bash
npm install
npm run dev
```

Open http://localhost:5173, click **Load test fixtures** (or pick your own
FLAC files), then **Play**. The log at the bottom reports every track
boundary and every MD5 verdict.

## What it does

The engine is headless. `Engine` exposes `loadShare(url, unlock?)`,
`addFiles()`, `play()`, `pause()`, `skip()`, `seek(frame)`, `switchTo(id)`,
`setGainDb(db)` and emits track state, positions and log lines. The page in
`index.html` is a test harness, not the product UI.

- `src/engine/sources.ts` / `range-source.ts`: a track's bytes come from a
  local `File` or a URL read through HTTP Range requests (size from HEAD,
  then `bytes=a-b` per slice, with the response body streamed; a response
  that breaks part-way resumes from the byte where it stopped). The decoder
  worker opens either the same way.
- `src/engine/flac-layout.ts`: parses STREAMINFO and SEEKTABLE and finds
  where the frames begin. Pure; runs in the worker and in Node.
- `src/engine/flac-streamer.ts`: pull-based decoder over libFLAC (WASM).
  Reads the file in 2 MB slices; over HTTP it decodes each slice as its bytes
  arrive (at least 64 KB at a time), so the first audio after an open or a
  seek needs only the first few kilobytes, and a seek cancels the rest of the
  request in flight. It recovers the exact integer samples and rewrites the
  floats as `int / 2^(bits-1)` so the output is canonical full-scale. (The
  wasm decoder itself emits `int / (2^(bits-1) - 1)`; rounding undoes that
  exactly.) `seek(sample)` resets the decoder, re-feeds the metadata header,
  resumes at the nearest earlier seek point's byte offset, and discards
  samples up to the exact target.
- `src/engine/decoder.worker.ts`: one streamer per track, MD5 over the
  integer PCM while the decode is sequential, seek handling with a
  generation counter so chunks decoded before a seek are dropped. A close
  never frees a decoder while a decode or seek is still using it, and a
  decoder that throws (Safari has trapped with "out of bounds memory
  access") is rebuilt and resumed on the sample the worklet expects next,
  up to three times in a row.
- `src/engine/player.worklet.ts`: an AudioWorklet pulls PCM chunks over a
  MessagePort directly from the worker, keeps at most ~4 s buffered per
  track, and rolls from track N into N+1 inside the same 128-frame render
  quantum. It reports the absolute sample position, and with it the largest
  sample peak and true peak (4x interpolated) it wrote to each channel since
  the last report (the app's level meter; read-only, before the gain node). On seek it flushes the
  queue, sets the playhead to the target and ignores chunks from older
  generations. The playlist is a list of slots; a slot holds one or more
  versions of the same piece. Every version in the head slot is decoded and
  consumed in lockstep, so switching versions is a pointer change on the
  next sample. A version that has fallen behind is seeked to the playhead
  by the worklet itself (the worklet owns seek generations and sends seeks
  to the worker over the same ordered port as pulls). It also logs audible
  gaps by cause: the buffer running dry mid-play (audio arriving too slowly,
  so the playhead waits), and a render running late (WebKit plays silence
  for a block of output that isn't rendered in time, however much is
  buffered). Lateness is judged against what is normal for the device over
  the last few seconds, because browsers render in bursts and skip a burst
  now and then when the context rate differs from the device's.
- `src/engine/engine.ts`: owns the playlist. Consecutive same-rate slots
  form a segment, and each segment plays through its own Output: an
  AudioContext created at that rate, a worklet node, and a MessagePort to
  the decoder worker. When the current segment reaches its last slot the
  next segment's Output is built early and its worklet buffers ahead, so a
  rate boundary costs one context swap (measured at 0.2–0.3 ms) instead of
  a cold start. Same-rate boundaries stay gapless inside one worklet.
  Versions of a track must share its sample rate. A GainNode after each
  worklet is the volume control: driven in dB, changed with 20 ms linear
  ramps so the multiplier lands on exactly 1.0 at unity (an exponential
  approach would never reach it), and reported by a badge that reads the
  node's actual value rather than the slider. An output is connected to its
  context's destination only while it plays: on iOS a connected
  AudioContext takes the lock-screen controls from the app's Media Session
  element. The unwired worklet keeps rendering, so positions and seeks
  still update while paused, and gain changes then apply at once.

## Fixtures

`fixtures/a96.flac` and `b96.flac` are one continuous 24/96 stereo tone
(220 Hz + 330.7 Hz) split at sample 288037, deliberately not a multiple of
128, so any gap or repeat at the boundary is audible and the log shows the
rollover landing mid-quantum. `c44.flac` is 16/44.1 to exercise the
rate-mismatch refusal. `long96.flac` is 45 s of slowly modulated tones with
a seek point every 5 s, for seek testing. `long96v2.flac` is the same
length with different pitches, loaded as an alternate version of `long96`
so an A/B switch is obviously audible. `d48.flac` is 3 s at 24/48 so the
fixture playlist crosses two rate boundaries (96k → 44.1k → 48k).

Regenerate with ffmpeg + flac (both via Homebrew):

```bash
cd fixtures
ffmpeg -f lavfi -i "aevalsrc=exprs='sin(2*PI*220*t)*0.5|sin(2*PI*330.7*t)*0.5':s=96000:d=6" -c:a pcm_s24le full96.wav
ffmpeg -i full96.wav -af atrim=start_sample=0:end_sample=288037 -c:a pcm_s24le a96.wav
ffmpeg -i full96.wav -af atrim=start_sample=288037:end_sample=576000 -c:a pcm_s24le b96.wav
flac --best -f a96.wav b96.wav
```

`scripts/probe-scale.mjs <file.flac> <bits>` compares the wasm decoder's
floats against ffmpeg's integer output; it is how the scale factor above
was established.

`node scripts/verify-seek.mjs fixtures/long96.flac` seeks to edge cases
(0, 1, 127, 128, seek-point boundaries and the sample before each, the last
sample) plus twelve random positions, and checks the PCM after every seek
against ffmpeg's sequential decode at that exact sample.

`node scripts/test-worklet.mjs` runs the worklet class in Node with the
AudioWorklet globals shimmed and feeds it synthetic chunks whose sample
values encode version and index. It checks that a switch takes effect on
the very next sample, that the inactive version advanced in lockstep, that
a seek moves both versions, and that a version which fell behind is seeked
to the playhead on switch. With a simulated clock it checks the gap reports:
a render 45 ms late is reported and a 10 ms one on a punctual device is not,
a dry buffer is reported with its position and length, and bursts, skipped
bursts and clock drift over ten minutes report nothing once learned.

`node scripts/test-range-source.mjs` streams the fixture from a fake HTTP
server: the first audio must come from the first bytes of a request, a
connection that drops part-way must resume where it stopped, a seek must
cancel the download in flight, 429 is retried and 404 is not, and the PCM
must match a whole-read decode throughout.

`node scripts/test-decoder-worker.mjs` drives the decoder worker in Node
with injected failures: a decode or seek that throws must resume with
sample-identical output, a decoder that keeps failing must be reported
after the rebuild limit, and a close that arrives mid-decode or mid-open
must free the decoder exactly once, after it is no longer in use.

## Loading a share

`Engine.loadShare(shareUrl)` fetches the share manifest from the Worker and
builds the playlist: each track becomes a slot whose primary is the newest
version, with older versions attached as alternates for A/B. Audio streams
from `/s/:token/audio/:versionId`; loudness figures, comment counts and the
download URL (when the share allows downloads) ride along on `TrackState.meta`.
Password-protected shares: POST `/s/:token/unlock` first and pass the
returned proof as the second argument.

`node scripts/verify-remote.mjs <share-url>` streams a shared track
through the decoder over Range requests, verifies its MD5 and checks four
seeks against a sequential decode.

### Saving audio on the device

A share's tracks can play from copies saved in the browser
(`src/engine/audio-cache.ts`, `saver.ts`). Each version's FLAC is stored in
Cache Storage as 2 MB chunks under its version id, next to one small record
per share link (named by a hash of its token): the versions it reaches,
whether the listener keeps them, and when they last listened. Album artwork
sits there too, one entry per album id (written by the app's player, pruned by
Home). Sources opened
for a share read saved chunks first and the network for the rest
(`savedFirst` in `sources.ts`), so a fully saved version plays without a
request and a partly saved one only fetches what's missing. The decoder
worker does the saving, one chunk at a time:

- While listening (on unless the listener switches it off, per device), it
  saves every version of the playing track and of the next one, starting 5 s
  after playback so it doesn't compete with the first seconds of audio.
- On a share that allows downloads, the listener can keep the whole album;
  every version is saved until they remove it.
- Whenever a link is opened, saves for links nobody listened to in 3 days
  are deleted unless kept. A link that answers 404 or 410 (gone, revoked,
  expired) deletes what it saved, except versions another live link uses.
- A full disk stops saving and is reported; asking to keep again retries.
- A kept link's record also stores the link's path and share manifest.
  When the manifest can't be fetched (no connection, or none within 8 s),
  `loadShare` opens a kept album from that copy and sets `openedOffline`.
  The app's service worker supplies the page itself (see `app/README.md`).

- `saveAs(name, versions)` gives something other than a link the same
  treatment: the admin preview registers `admin:<album id>` (no manifest, so
  it never opens offline or shows on the start page) and its sources set
  `saved`, so admin and links share each version's chunks.

The share page explains all of this in its "On this device" panel.

`node scripts/test-saved-audio.mjs` runs the saver and saved sources against
an in-memory Cache Storage and a fake audio route: what gets saved while
listening, decoding a saved version with the network down (and a partly
saved one) identically to the file, keeping and removing a link, expiry,
dead links, switching saving off, and a full disk.

## Verified so far

- 24/96 and 16/44.1 files decode with MD5 matching STREAMINFO.
- Frame counts match STREAMINFO exactly.
- Track rollover at sample 288037 happens at frame 37 of a quantum with
  zero inserted or dropped samples and zero underruns.
- Context is created at 96000 Hz when the file is 96000 Hz.
- Seeking is sample-exact: 26 of 26 seeks in the Node verifier match
  ffmpeg's output at the target sample, and in the browser a seek lands in
  about 25 ms with the first post-seek chunk starting at exactly the
  requested sample.

- Version A/B: switching between two 45 s versions lands on the next
  sample every time, in lockstep, and the worklet unit test passes all
  eight checks.
- Gain stage: the page's "Check gain stage" button renders 96 000 random
  24-bit-valued samples through a GainNode offline; at 1.0 the output is
  bit-identical to the input, at −6 dB it is not (control).
- From a share URL in the browser: manifest → playlist with v2 primary and
  v1 alternate, every version streamed over Range and MD5-verified, gapless
  rollover, a 96k → 44.1k boundary, a seek to sample 200 000 on both
  versions (~60 ms over HTTP) and an instant lockstep switch at that sample,
  all with zero underruns.
- Mixed rates: 96k → 44.1k → 48k plays through with each context created
  at the file's rate, each file at its correct speed and MD5 verified, and
  the swap at each boundary measured at 0.2–0.3 ms of silence.

## Notes on seeking

- A seek invalidates the MD5 check for that pass, since the stream is no
  longer decoded sequentially. The track then reports "unverified: stream
  was seeked". The real app should verify in a separate background pass.
- Files without a seek table still seek correctly, by re-decoding from the
  start and discarding, which is slow on long files. Both `flac` and
  `ffmpeg` write seek tables by default.

## Notes on A/B

- Versions are aligned by sample index from their own start. If a v2
  bounce has a different pre-roll, the real app needs a per-version offset;
  the worklet's `advance()` and `seekTrack()` are where that would apply.
- The slot ends when the *active* version ends. A shorter inactive
  version simply stops advancing.
- Every version in the head slot decodes in parallel, so A/B costs one
  extra decoder and ~4 s of buffer per version. Decode runs well over 100×
  realtime, so this is not a concern.

## Decoder memory

`@wasm-audio-decoders/flac` mallocs a wasm buffer for every frame's input
and never frees it (not even on reset), so a session leaks roughly the
total bytes decoded. `plugInputLeak()` in `flac-streamer.ts` frees those
buffers after each decode call; `scripts/probe-leak.mjs` shows 102 MB of
growth over 170 MB of input without it and 4 MB with it. On iOS this was
the "out of bounds memory access" crash after a couple of tracks.

## Devices that cannot run at the file rate (phones)

iOS fixes the audio context at the hardware rate (44.1 or 48 kHz). When the
context rate differs from the file rate the worklet resamples with a
32-tap Kaiser-windowed sinc (`src/engine/resampler.ts`, 256 phases, cutoff
at the lower Nyquist); the Node worklet test checks a 96 k → 48 k tone
against the ideal to within 2e-6. The UI shows "resampled" in that case.
When the rates match, none of this code runs and playback stays 1:1.
Once a device has shown its rate is fixed, the engine keeps a single
context for the whole playlist (no rebuild at rate boundaries, which iOS
would leave suspended because no tap created the new context) and reuses
the context across track jumps. Read-ahead is 8 s per version. The
engine also sets the iOS audio session to playback so the silent switch
does not mute Web Audio, and the app accepts `?ctxrate=48000` to force this
path anywhere for testing.

## Notes on rate boundaries

- The gap at a rate boundary is a context swap, not a decode: the next
  context already exists and its worklet has buffered ahead. The old
  context is closed after the swap. The few hundred microseconds of
  silence are inherent; there is no way to make two AudioContexts at
  different rates sample-continuous.
- If the browser cannot honour a requested rate it says so in the log and
  the OS resamples; the readout shows the context rate next to the file
  rate.

## Not yet

- Media Session, PWA shell.
