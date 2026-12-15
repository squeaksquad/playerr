# Playerr ingest CLI

`playerr_ingest.py` takes bounces off your Mac and puts them into Playerr:
analyse, encode to FLAC, verify lossless, upload, register. Standard
library only; needs `ffmpeg`, `ffprobe`, `flac` and `metaflac` on PATH
(`brew install ffmpeg flac`).

```bash
export PLAYERR_API=http://localhost:8787        # or your deployed Worker
export PLAYERR_TOKEN=...                        # the Worker's INGEST_TOKEN

# analyse only, no network
./playerr_ingest.py --dry-run ~/Bounces/*.wav

# ingest an album
./playerr_ingest.py --album "Record Title" --artist "Artist" ~/Bounces/*.wav

# a revised mix of one song becomes the next version of that track
./playerr_ingest.py --album "Record Title" --artist "Artist" --label "v2 vocal up" "~/Bounces/03 - Song.wav"

# waveform peaks for versions ingested before peaks existed (downloads each FLAC once)
./playerr_ingest.py --backfill-peaks
```

## What happens per file

0. **Decode** MP3 and M4A to a WAV first (`decode_to_wav`), at the file's
   own rate with no dither or gain; that WAV is the source from here on (it
   is the "original"). ALAC is lossless and keeps its bit depth. MP3 and AAC
   decode to floating point, written as 24-bit (rounded; anything over full
   scale clips), so the FLAC is exact to that decode, not to a lossless
   master: fine for roughs and references.
1. **Probe** with ffprobe: sample rate, bit depth, channels, duration in
   samples. 16 and 24-bit fixed point only; float bounces are refused with a
   message.
2. **Measure** with ffmpeg's `ebur128` filter: integrated LUFS, loudness
   range, true peak (4× oversampled) and sample peak.
3. **Encode** with `flac -8`. FLAC inputs are decode-tested and used as-is.
4. **Verify**: the FLAC's STREAMINFO MD5 must equal the MD5 of the source
   PCM as decoded by ffmpeg. A mismatch aborts the ingest.
   **Peaks** for the waveform overview come from one more decode: 1024
   slices, each the max |sample| over all channels, as 0–255 linear, base64
   (about 2 s for 5 min at 96 kHz). Display only; nothing about the audio changes.
5. **Upload** the FLAC and the untouched original to R2 through the
   Worker's multipart API, 48 MB parts. Keys are content-addressed, so a
   file already in the bucket is skipped. The original is temporary: the
   Worker's cron decodes the FLAC, checks the PCM MD5 and deletes the
   original (downloads are WAV rebuilt from the FLAC; see the worker README).
6. **Register**: album (matched by title and artist), track (matched by
   title within the album), version (numbered per track; the same original
   bytes never create a second version).

Track titles and positions come from filenames: `03 - Song Name.wav` gives
title "Song Name" at position 3. Without a leading number the track is
appended. Underscores become spaces, and a last word that numbers the bounce
(letters ending in Mix, Master or Mstr, then digits) loses its number, since
the player numbers versions itself: `Typical_JDMix5_BDMaster2.wav` gives
"Typical JDMix5 BDMaster", so it lands on the same track as `..._BDMaster1`
as its next version. Only the last word changes ("JDMix5" stays). Matching a
title to a track ignores case and treats `_` and spaces alike.

## Tested

Against the local Worker with WAV, AIFF and FLAC inputs: all three verify,
upload and register; a −3 dB re-bounce of track 1 became version 2; the
identical file re-ingested deduplicated to version 1 with no re-upload.

## Container mode

`server.py` wraps the same pipeline in a small HTTP server for the ingest
container (`Dockerfile`: python 3.12 + ffmpeg + flac). The Worker POSTs a
job (`{job_id, key, filename, album_id, label, target_track_id, api, token}`); the server
downloads the browser upload from `/api/objects/<key>`, runs `prepare()`,
uploads the FLAC and original, registers track (or, with `target_track_id`,
an agent upload aimed at an existing track, uses that one) and version, deletes the
temporary upload, and reports progress with `PATCH /api/ingest/<job_id>`.
Jobs run one at a time. A job id that is already queued, running or done in
this process is acknowledged (`202 {duplicate: true}`) and not run again: a
cold container receives the job that woke it twice (see
`worker/src/container.ts`). Failed ids are forgotten, so retries run.

Tested locally by running `python3 server.py` on the Mac and feeding it
jobs: a file with a new title became a new track; a file named like an
existing track became that track's next version; temporary uploads were
removed.
