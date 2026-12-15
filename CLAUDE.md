# Playerr

Private player for sharing mixes and masters with clients: lossless FLAC,
gapless and sample-accurate, instant version A/B, comments at sample
positions. Production is a live deployment with real client albums; its
hostname is in `worker/wrangler.jsonc` (gitignored, like the secrets).

Each folder has a detailed README. Read the relevant one before changing
that part, and update it in the same change when behavior moves.

## Layout

- `engine-prototype/src/engine/` — the headless audio engine (libFLAC WASM,
  decoder worker, AudioWorklet, saved-audio cache). Despite the folder name
  this is the production engine: `app` imports it through the `$engine`
  alias (`app/vite.config.ts`). The rest of `engine-prototype/` is a test
  harness, fixtures and Node test scripts.
- `app/` — Svelte 5 + Vite. Share page (`/s/<token>`), landing page, `/admin`,
  `/projects` (collaborators signed in by email code).
  `src/lib/player.svelte.ts` is the reactive facade over the engine.
- `worker/` — Cloudflare Worker (Hono). D1 metadata, R2 audio, rate limits,
  a Durable Object wrapping the ingest container. Serves `app/dist`.
- `ingest/` — Python, standard library only. `playerr_ingest.py` is both the
  Mac CLI and the pipeline `server.py` runs inside the container.
- `backup/` — scripts a NAS runs from cron to pull R2 and D1 out of
  Cloudflare (bash + Python standard library). Not part of the app; the copy
  that runs lives on the backup machine, so redeploy it there after a change.

No root package.json; run npm inside each folder.

## Commands

```bash
# worker (http://localhost:8787)
cd worker && npm run dev            # needs Docker; else: npm run dev -- --enable-containers=false
npm run db:migrate:local            # after adding a migration
npm run check                       # tsc
npm run types                       # after editing wrangler.jsonc (and mirror structural changes in wrangler.example.jsonc)
node scripts/test-agent-upload.mts  # MCP create_album/create_upload flow on local D1 + R2

# app (http://localhost:5174, uses the worker on :8787)
cd app && npm run dev
npm run check                       # svelte-check + tsc
npm run build                       # dist/, which the worker serves

# engine tests (Node, no browser)
cd engine-prototype
node scripts/test-worklet.mjs
node scripts/test-range-source.mjs
node scripts/test-decoder-worker.mjs
node scripts/test-saved-audio.mjs
node scripts/verify-seek.mjs fixtures/long96.flac   # needs ffmpeg
```

There is no test runner and no CI. After a change run the `check` for the
folder you touched, and for engine changes the matching `scripts/test-*.mjs`.

## Rules that are easy to break

- **Audio stays bit-exact.** No resampling, dithering or gain change when the
  context rate equals the file rate; gain lands on exactly 1.0 at unity.
  Positions everywhere (engine, comments, API, DB) are integer samples, never
  seconds.
- **Ingest must verify lossless.** The FLAC's STREAMINFO MD5 has to match the
  source PCM or the ingest aborts. Don't add a path around that check.
- **Nothing in R2 is public.** Every byte goes through the Worker, and share
  routes re-check token, revocation, expiry, password and scope on every
  request, including each Range request. Object keys never reach the client.
- **Share tokens are shown once** and stored as a SHA-256 (plus an encrypted
  copy for "copy link"). Don't log them or put them in fixtures, commits or
  READMEs.
- **Object keys are content-addressed** (`audio/<sha256>.flac` etc.). Deleting
  a version removes its objects only if no other version uses the same keys.
- **Versions of a track share a sample rate** and are aligned by sample
  index; stacking across rates is refused (409).
- **D1 schema changes are new numbered files** in `worker/migrations/`; never
  edit an applied migration.
- **Ingest jobs are idempotent.** A cold container receives the waking job
  twice; `server.py` ignores a job id it already has and a `done` job stays
  done. Keep both halves.
- **iOS/WebKit workarounds are deliberate.** `app/src/lib/media-session.ts`,
  the blob-URL worklet load, the fixed-rate single-context path and the
  connect-only-while-playing output each fix a bug found on a device. Read
  the comments before simplifying, and test in Safari, not only Chromium.

## Secrets and production

- `worker/.dev.vars` (local) and `worker/.secrets.local` (production values)
  are gitignored. Never read their values into output, commits or a browser;
  for browser testing start a worker with throwaway `--var INGEST_TOKEN:…
  --var SHARE_SECRET:…` (they override `.dev.vars`).
- Don't deploy, run `db:migrate` (remote), or call the production API unless
  asked. Deploy is `cd app && npm run build`, then `npm run deploy` in
  `worker/` (not bare `wrangler deploy`, which skips the config check).
- `worker/wrangler.jsonc` is this deployment's config and is gitignored;
  `wrangler.example.jsonc` is the committed template with placeholders. A new
  binding, var or limit goes in both. Keep real hostnames, ids and addresses
  out of the template, READMEs and commits (docs use `playerr.example.com`).
- **Keep `wrangler.jsonc` current, and check before trusting it.** It and the
  secrets files live only on each machine plus a copy in the owner's password
  manager app, which is the source of truth (ask the user which app and item
  if you don't know; compare by hash, never print values). When one of them
  changes, update that copy in the same change, then run `npm run
  config:saved` in `worker/`. `npm run check:config` (run before `npm run
  deploy`) compares the file with `wrangler.example.jsonc` and with the
  fingerprint `config:saved` recorded; when it says the file is unchanged,
  don't open the password manager (each read asks the owner for a fingerprint,
  often away from the laptop). Compare with the saved copy only when it reports
  a change or no record, on a new machine, or when the file is missing. If
  they disagree, don't guess and don't deploy: say what differs, work out
  which is newer, and agree the way forward with the user.
- Don't commit client audio or client names. Fixtures are generated tones;
  make new ones with ffmpeg.

## Testing against a running stack

- Vite on 5174 is `strictPort` and wrangler defaults to 8787. If those are
  already running, start your own pair on other ports (wrangler `--port` +
  `--inspector-port` + `--persist-to <scratch dir>`, app with
  `VITE_API_BASE=http://localhost:<port>` and `--port`) instead of stopping
  them.
- Saving an engine or app file triggers HMR, which rebuilds the player and
  pauses playback; a playback test in progress is void after a save.
- The 2–3 s test tones are too short for transport, seek or lock-screen
  tests; generate tracks of a minute or more.
- Offline behavior needs the production build served by a worker that is
  then stopped; the service worker is not built in dev.
