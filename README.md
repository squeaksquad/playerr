# Playerr

A private player for sharing mixes and masters with clients: bounces go in
as lossless FLAC, clients open a share link and hear them gapless and
sample-accurate at the file's own rate, switch between versions of a track
instantly, and leave comments pinned to sample positions.

## Layout

| Folder | What it is | Details |
|---|---|---|
| [`app/`](app/README.md) | The player and the `/admin` pages. Svelte 5 + Vite, installable as a PWA, plays kept albums offline. | [app/README.md](app/README.md) |
| [`ios/`](ios/PLAN.md) | Implementation plan for a native iOS player that connects to independently hosted Playerr studios. | [iOS roadmap](ios/PLAN.md) |
| [`worker/`](worker/README.md) | Cloudflare Worker (Hono): API, share links, audio streaming, and an MCP endpoint (`/mcp`) for AI agents acting for an admin. D1 for metadata, R2 for audio, a container for browser uploads. Serves the built app. | [worker/README.md](worker/README.md) |
| [`ingest/`](ingest/README.md) | Python pipeline that measures, encodes to FLAC, verifies lossless, uploads and registers. Runs as a CLI on the Mac and as the Worker's ingest container. | [ingest/README.md](ingest/README.md) |
| [`engine-prototype/`](engine-prototype/README.md) | The headless audio engine (libFLAC in WASM, decoder worker, AudioWorklet) with its test harness, fixtures and Node tests. The app imports it as `$engine`. | [engine-prototype/README.md](engine-prototype/README.md) |
| [`backup/`](backup/README.md) | Nightly backup of a deployment's R2 audio and D1 database to a machine you own (a NAS, any Linux box), with read-only tokens. | [backup/README.md](backup/README.md) |

How they fit together:

```
bounces ──► ingest (CLI or container) ──► worker ──► R2 (audio) + D1 (metadata)
                                            │
                    share link /s/<token> ──┴──► app + engine in the browser
```

## Running locally

Needs Node, and for ingest `ffmpeg` and `flac` (`brew install ffmpeg flac`).
Docker Desktop is only needed for browser uploads through the ingest
container.

```bash
# 1. Worker on http://localhost:8787 (local D1 + R2)
cd worker
cp wrangler.example.jsonc wrangler.jsonc   # once; your copy is gitignored
npm install
npm run db:migrate:local
npm run dev                  # add -- --enable-containers=false without Docker

# 2. App on http://localhost:5174 (talks to the Worker on :8787)
cd app
npm install
npm run dev

# 3. Put some audio in
cd ingest
export PLAYERR_API=http://localhost:8787
export PLAYERR_TOKEN=...     # INGEST_TOKEN from worker/.dev.vars
./playerr_ingest.py --album "Record Title" --artist "Artist" testdata/*
```

Then sign in at `http://localhost:5174/admin` with the same token, create a
share link for the album and open it.

The Worker needs `worker/.dev.vars` with `INGEST_TOKEN` and `SHARE_SECRET`.
That file is not in the repo; create it with any two random values.

The engine can also be run on its own (`cd engine-prototype && npm install
&& npm run dev`, http://localhost:5173) against the fixtures.

## Checks

```bash
cd app && npm run check                              # svelte-check + tsc
cd worker && npm run check                           # tsc
cd engine-prototype && node scripts/test-worklet.mjs # and the other scripts/test-*.mjs
```

## Deploying

```bash
cd app && npm run build
cd ../worker && npm run deploy     # checks wrangler.jsonc, then wrangler deploy
```

Migrations go out with `npm run db:migrate` in `worker/`. See
[worker/README.md](worker/README.md#production) for Docker, secrets and
Cloudflare Access.

To run your own copy on your own Cloudflare account and domain, follow
[Self-hosting](worker/README.md#self-hosting). It includes a prompt for
having a coding agent do most of the setup.

## Secrets

`worker/.secrets.local` and `worker/.dev.vars` hold tokens and are ignored
by git. So is `worker/wrangler.jsonc`, each deployment's own config (domain,
D1 id, sender addresses); `wrangler.example.jsonc` is the template. Keep it
that way: nothing in this repo should contain a token, a share link or
client audio.

Those three files exist only where you put them, so keep a copy of each in a
password manager and update it whenever one changes. That copy is the source
of truth for your deployment.

## Working from another computer

The repo has the code; your deployment's config and secrets come from your
password manager.

To edit code and push:

1. Clone the repo and sign in to GitHub.
2. Set the commit email for the clone if you keep your address private; it is
   a per-clone setting (`git config user.email <your GitHub no-reply address>`).
3. `npm install` in `app/`, `worker/` and `engine-prototype/`.

To run locally or deploy, also:

4. Put your saved `wrangler.jsonc`, `.secrets.local` and `.dev.vars` into
   `worker/`.
5. `cd worker && npx wrangler login` with your Cloudflare account.
6. Install Node and Docker (Docker must be running for a deploy), and
   `ffmpeg` and `flac` for the ingest CLI.

Before deploying from any machine, make sure its `worker/wrangler.jsonc` is
the current one:

- Compare it with the copy in your password manager. If they differ, work out
  which is newer before deploying; a deploy from a stale file silently undoes
  the newer settings. Then run `npm run config:saved` in `worker/`: it records
  the file's fingerprint (in the gitignored `.saved-copy.sha256`), and
  `npm run deploy` refuses while the file differs from it. An unchanged file
  needs no new comparison.
- `npm run deploy` in `worker/` first compares its settings with
  `wrangler.example.jsonc` and stops if a binding or var from the template
  is missing: the code now expects something your config doesn't provide.
  Add it. (`npm run check:config` runs the comparison alone.)
- After changing it, save the new version back to the password manager, run
  `npm run config:saved`, and refresh it on your other machines.

Local test data (the dev database and audio under `worker/.wrangler/`) does
not travel; production data is unaffected.

## License

MIT. See [LICENSE](LICENSE).
