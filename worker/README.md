# Playerr Worker

Cloudflare Worker: API, storage and (later) the player. D1 holds metadata,
R2 holds audio. Nothing in R2 is public; every byte goes through the Worker.

## Local development

```bash
cp wrangler.example.jsonc wrangler.jsonc   # once; your copy is gitignored
npm install
npm run db:migrate:local      # apply migrations to the local D1
npm run dev                   # http://localhost:8787 with local D1 + R2
```

`.dev.vars` holds `INGEST_TOKEN` and `SHARE_SECRET` for local runs. In
production set both with `wrangler secret put`.

### Admin sign-in

Admin routes (`/api/*`) accept, in this order (`src/auth.ts`):

1. `Authorization: Bearer <INGEST_TOKEN>`: the CLI, local dev, first setup.
2. The `playerr_admin` session cookie (HttpOnly, SameSite=Strict, 30 days
   from last use, extended at most daily). D1 keeps only its SHA-256
   (`admin_sessions`). Sessions come from a **passkey** sign-in, from adding
   a passkey, or from the Access hand-off.
3. A Cloudflare Access JWT (`cf-access-jwt-assertion` or the
   `CF_Authorization` cookie), checked against `ACCESS_TEAM_DOMAIN` /
   `ACCESS_AUD`.

Admins are **email addresses** (`admin_users`, migration 0009; seeded from
the Access email that added the first passkey, and from any Access sign-in).
Passkeys (`src/passkeys.ts`, `@simplewebauthn/server`) belong to one: they're
created with the email as the WebAuthn user name, so password managers list
them under it, and a passkey sign-in starts a session for that email. They are
discoverable, so sign-in needs no username. A new device gets in with a
**one-time code by email** (6 digits, 10 minutes, 5 tries, one email a minute;
unknown addresses get the same answer and no email), then adds its own passkey.
Codes go out through Cloudflare Email Sending (`send_email` binding `EMAIL`,
sender `EMAIL_FROM`); the sender's domain must be onboarded under Email →
Email Sending, or sign-in by email answers 503. Locally, `wrangler dev`
simulates sending and prints the message (with the code) in its log. The
relying party is the page's origin: only `PUBLIC_BASE_URL`'s origin in
production; any `localhost` port when `PUBLIC_BASE_URL` is localhost (decide
from that var, because `wrangler dev` reports the production route as the
request URL). Challenges are single-use and last 5 minutes. Removing a passkey
also ends the sessions it started.

| Method | Path | |
|---|---|---|
| POST | `/auth/login/options` → `/auth/login/verify` | passkey sign-in; sets the session cookie |
| POST | `/auth/email/start` → `/auth/email/verify` | `{email}`, then `{email, code}`: a one-time code by email; sets the session cookie |
| POST | `/auth/logout` | ends this browser's session |
| GET | `/auth/access` | behind Access: turns the Access sign-in into a session, then redirects to `/admin?passkey=offer` |
| GET | `/api/passkeys` | list (admin) |
| POST | `/api/passkeys/register/options` → `/register/verify` | add a passkey (admin) `{challengeId, response, name}`; also signs this browser in with it |
| DELETE | `/api/passkeys/:id` | remove it and its sessions |
| POST | `/auth/device` → `/auth/device/:code` | **sign in from another device**: a new device (e.g. the installed iPhone app, which has no passkey yet and can't follow the Access redirect) gets an 8-character code plus a poll secret, shows the code, and polls with the secret; once approved it receives a session, once. Codes last 10 minutes (migration 0008) |
| GET, POST | `/api/passkeys/device/:code`, `…/approve` | the signed-in side: what's asking, and approve it (Passkeys panel, or `/admin/approve/<code>` from the QR code) |

Keep the ingest token for the CLI; it bypasses everything else on purpose.
Locally, passkeys work from the dev app on any localhost port. The admin
preview's audio requests carry only the bearer token, though, so preview in
dev while signed in with the token.

`npm run types` regenerates `worker-configuration.d.ts` (the `Env` type)
after any change to `wrangler.jsonc`. That file is each deployment's own
config and is gitignored; `wrangler.example.jsonc` is the template, so a new
binding, var or limit goes in both. `npm run check` typechecks.

## Layout

- `migrations/0001_init.sql` — schema: albums → tracks → versions, plus
  comments (positions in samples), shares (hashed tokens) and events.
- `src/index.ts` — Hono app, `/healthz`, mounts the API.
- `src/auth.ts` — `requireAdmin` for `/api/*`: bearer token, session cookie, Access JWT; session helpers.
- `src/passkeys.ts` — WebAuthn sign-in (`/auth/*`) and passkey management (`/api/passkeys`).
- `migrations/0006_version_peaks.sql`, `0007_admin_passkeys.sql`, `0008_admin_device_signin.sql`, `0009_admin_email.sql` — waveform peaks; passkeys, sessions, challenges; device codes; admin emails and email codes.
- `src/api.ts` — ingest/admin API.
- `src/db.ts` — row types and small helpers.
- `src/shares.ts` — share tokens, password unlock, Range streaming from R2,
  and the public `/s/:token` routes.
- `src/comments.ts` — comment validation, insertion, resolution and
  carry-forward; used by both the public and admin routes.
- `src/mcp.ts`, `src/oauth.ts`, `src/agents.ts` — the MCP endpoint for AI
  agents, its OAuth consent page, and the admin's list of connected agents
  (see [MCP](#mcp-ai-agents)).
- `migrations/0002_comment_share.sql` — records which share a comment came through.

## API (all under `/api`, bearer `INGEST_TOKEN`)

| Method | Path | Purpose |
|---|---|---|
| GET | `/albums` | list albums, each with `new_comments`: client comments since the admin last opened it (`GET /albums/:id` marks it seen, migration 0013), plus `last_upload` and `last_comment` for sorting |
| POST | `/albums` | `{title, artist?}` → album; same title+artist returns the existing album |
| GET | `/albums/:idOrSlug` | album with tracks and versions |
| PATCH | `/albums/:id` | `{title?, artist?, deliverables_url?, deliverables_label?, approved?, single?}`; `deliverables_url` must be https (empty clears it); `deliverables_label` (migration 0027, at most 60 characters, empty clears it) names its button, else "Deliverables", and reaches the manifest as `album.deliverables_label` and reaches the share manifest only on links that allow downloads, once the album is approved. `approved: true` marks it approved by the admin, `false` resets the client's approval. `single` (migrations 0017, 0018): `true`/`false` is the admin's choice, `null` goes back to automatic, where an album is a single exactly while it has one track (`single_auto`; the routes that add, stack, unstack or delete tracks keep it in step). On a single, approving its track (any link, or the admin) approves the album and resetting either resets both; switching it on while a track is approved approves the album. A single's track links can also use `/s/:token/approve`, and the manifest's `album.single` tells the page |
| DELETE | `/albums/:id` | delete an album with its tracks, versions, comments and upload jobs; its links and its tracks' links are revoked, and its audio (unless another version uses the same keys) and unfinished uploads leave R2 |
| PUT | `/albums/:id/artwork` | body is the image (`content-type` image/jpeg, png or webp, ≤10 MB) → album. Stored content-addressed as `artwork/<sha256>.<ext>`; the previous image leaves R2 unless another album uses it (also on DELETE and album delete). The admin page scales images over 2 MB to a 1600px JPEG first |
| DELETE | `/albums/:id/artwork` | remove the artwork |
| GET | `/albums/:id/artwork` | the image, for the admin pages |
| PUT | `/albums/:id/order` | `{track_ids}`: every track of the album in the new order |
| PATCH | `/tracks/:id` | `{title}` rename; versions, comments and shares stay attached. Or `{approved, version_id?}`: mark the track approved by the admin (the given version, else the newest) or clear it. Or `{deliverables_url?, deliverables_label?}` (migrations 0024, 0027): the track's own deliverables link (https; empty clears it) and its button's name, for a single released from the album; shown on the track's card once the track is approved, and emails anyone waiting for it |
| POST | `/albums/:id/tracks` | `{title, position?}` → track; same title in the album returns the existing track. A taken position inserts there and moves later tracks down one |
| POST | `/tracks/:id/versions` | version record (see `VersionInput` in `src/api.ts`); both R2 objects must exist; same `original_sha256` returns the existing version; a sample rate other than the track's versions' is refused (409) |
| POST | `/tracks/:id/stack` | `{onto}`: this track's versions become the newest versions of `onto` (same album, same sample rate, else 409); its row goes, positions close up, and links to just this track now open `onto`. Version ids, comments and play history don't change |
| POST | `/versions/:id/unstack` | the version becomes its own track right below, titled from its filename (or "Track (label)" if that title is taken); the rest renumber |
| (ingest) | `POST /ingest` `rough` | migration 0020: a job started with `rough: true` marks the version it reports (`PATCH /ingest/:id` with `version_id`) as a rough |
| PATCH | `/versions/:id` | `{label?, rough?}`: set or clear (null/empty) a version's label, up to 60 characters; `rough` (migration 0019) names it "Rough" and the numbered versions count from v1 without it (players use `versionTags` in the engine; emails name versions the same way). The manifest carries each version's `rough` |
| DELETE | `/versions/:id` | delete a version and its comments; the rest renumber 1..n. Refused for a track's only version |
| DELETE | `/tracks/:id` | delete a track with its versions and comments; links to just this track are revoked, positions close up |
| HEAD | `/objects/<key>` | 200 if the object is in the bucket |
| POST | `/uploads` | `{key, contentType}` → `{uploadId}` (multipart) |
| PUT | `/uploads/part?key=&uploadId=&part=` | one part, ≤ `MAX_PART_BYTES` (64 MiB) |
| POST | `/uploads/complete` | `{key, uploadId, parts}` |
| POST | `/uploads/abort` | `{key, uploadId}` |

| POST | `/shares` | `{scope, scope_id, label?, allow_download?, download_format?, expires_at?, password?, preview_title?}` → share; the **token is returned once** and stored only as a SHA-256 |
| GET | `/shares?scope_id=` | list shares (no tokens) |
| PATCH | `/shares/:id` | `{label?, allow_download?, download_format?, expires_at?, password?, preview_title?}` on a live share (`preview_title`, migration 0021, ≤120 characters; empty or null goes back to the default wording); `password: null` removes it. The token is unchanged, so the same link keeps working. Setting, changing or removing the password invalidates every earlier unlock (proofs are bound to the password hash) |
| GET | `/shares/:id/link` | the full link again (token stored AES-GCM-encrypted under `SHARE_SECRET`; links made before this existed report "not recoverable") |
| POST | `/shares/:id/revoke` | revoke; takes effect on the next request, mid-stream |
| GET | `/shares/:id/events` | open / play / download / deliverables events with hashed IPs; `via: "zip"` marks a file sent in a Download all zip (migration 0023), on a play `start` / `ab` (see `POST /s/:token/play`) |
| GET | `/albums/:id/activity` | the admin's Activity view: `{shares, links, events, truncated}`, every link to the album or one of its tracks (collaborators' players included, with `collaborator` their name or address), its labeled deliverables links, and up to 20,000 of their events, newest first. Each event has `country`, `region`, `city` (Cloudflare's `request.cf`, never the address) and `device` ("iPhone · Safari", from the user agent) since migration 0028, NULL before. The app does the counting |
| GET | `/versions/:id/comments` | all comments on a version, by position then time |
| PUT | `/versions/:id/peaks` | `{peaks}`: base64 of 1024 bytes (waveform overview); used by `playerr_ingest.py --backfill-peaks`. `POST /tracks/:id/versions` also takes `peaks` |
| POST | `/versions/:id/comments` | `{author_name, position_samples, body, parent_id?}`; admin-authored (no share id) |
| POST | `/comments/:id/resolve` | `{resolved: true\|false}`; top-level comments only |
| DELETE | `/comments/:id` | delete; replies cascade |
| POST | `/versions/:id/carry-forward` | `{from_version_id?, unresolved_only?}` copy threads from the previous version (default) at the same sample position; idempotent |

| GET | `/ingest?album_id=` | upload jobs (browser and agent) with status |
| POST | `/ingest` | `{album_id, key, filename, label?}`: queue a job for the ingest container |
| POST | `/ingest/presigned` | `{album_id, filename, rough?, label?, track_id?}` → `{upload_id, put_url, expires_at, max_bytes, required_headers}`: an agent upload (MCP `create_upload`, migration 0030). See [Agent uploads](#agent-uploads) |
| POST | `/ingest/:id/finalize` | start an agent upload whose file has landed; idempotent; 409 while the file hasn't arrived |
| PATCH | `/ingest/:id` | status updates from the container; a job that is `done` stays done (409) |
| GET/DELETE | `/objects/uploads/…` | fetch or remove a browser upload (container use) |

Object keys are content-addressed: `audio/<sha256>.flac`,
`originals/<sha256>.<ext>`, `artwork/<sha256>.<ext>`. Re-uploading the same
bytes is a no-op. Deleting a version or track deletes its objects unless
another version still uses the same keys.

## Public share routes (`/s/:token`, no bearer; rate-limited per IP)

| Method | Path | Purpose |
|---|---|---|
| GET | `/s/:token` (page) | the app, with `<title>` and Open Graph tags so pasted links preview as what they open. Title: the link's `preview_title` if set, else the name and newest version, "Not the Hardest Part · v2" (the track for a track link or a one-track album, else the album, with its most recent upload's version name; no artist). Image: the album artwork (`/s/:token/artwork`), else the app icon. Password links preview the same way (the description adds "password protected"); revoked or expired links say so. No event is logged |
| GET | `/s/:token/artwork` | the album's artwork, with the same token, revocation and expiry checks as audio but no password check, since previews of password links show it too; 404 when there is none. Cached privately for 5 minutes |
| GET | `/s/:token` | manifest: share settings, album, tracks, versions with format and loudness. Object keys are never exposed |
| POST | `/s/:token/unlock` | `{password}` → `{unlock}` for password-protected shares; send it back as `x-playerr-unlock` |
| GET | `/s/:token/audio/:versionId` | the FLAC, with full `Range` support (206, suffix ranges, 416). Token, revocation, expiry, password and scope are checked on **every** request. No play is logged here (the player opens every version of a track at once and saves the next track ahead); see `/play` |
| POST | `/s/:token/play` | `{version_id, switched?}`: the share page started playing a version in scope, logged as a `play` event with `via = 'start'` (a listen: the track's first version heard) or `'ab'` (another version switched to in the same listen). Plays with no `via` are from before, one per audio request starting at byte 0, which overcounted. 204 |
| GET | `/s/:token/download/:versionId?format=wav\|flac` | attachment named after the bounce (`.wav` / `.flac`), if the share allows downloads and offers that format. A share's `download_format` is `original` (meaning WAV), `flac` or `both`; `?format=original` is an old spelling of `wav`. WAV is rebuilt from the FLAC as it streams (no Range) |
| POST | `/s/:token/approve` | `{name}`; album links that allow downloads (with or without a deliverables link yet). Records who approved and when (once; a repeat is a no-op) and returns `{deliverables_url, approval, can_approve}`. The manifest's `album` carries the same three fields. Approving the album also approves every track not yet approved, at its newest version |
| POST | `/s/:token/deliverables-notify` | `{email, track_id?}`: email me when the deliverables are ready (links that allow downloads, album has no deliverables link yet; 20 waiting addresses per album). With `track_id` (migration 0024): one track's, allowed once the track is approved while it has no link of its own and the album isn't approved yet (409 otherwise; after that the album's request covers it); a track's request is answered by its own link or the album's, whichever unlocks first. One waiting request per address, album and track; asking again replaces it. The manifest's `album.deliverables_pending` and each track's `deliverables_pending` say when to offer it |
| POST, DELETE | `/s/:token/tracks/:trackId/approve` | per-track approval (migration 0015), from any link that can see the track: POST `{name, version_id}` records who approved which version; DELETE takes it back. Both 409 once the album is approved. Unlocks the track's own deliverables link if it has one (not the album's). The manifest gives each track `approval: {version_id, approved_at, approved_by} | null`, `deliverables_url` (the track's own link, once approved on a link that allows downloads; never on a single) and `deliverables_pending`, and a top-level `can_approve_tracks` |
| GET | `/s/:token/download-all?format=wav\|flac` | every track's newest version in one zip (stored, not compressed, so each file is byte-identical to its single download), with Content-Length; numbered in album order unless the filename already is. Same download checks as above; logs a download per file, with `via = 'zip'` |
| GET | `/s/:token/deliverables?track=\|link=` | the share page's “Deliverables” buttons: re-checks the link, logs a `deliverables` event and 302s to the album's deliverables URL, with `track` that track's, or with `link` a collaborator's (`via = 'link:<id>'`) (the event's `version_id` is the approved version, which names the track). 404 unless the link would show it: downloads allowed, album (or track) approved, link set |
| GET | `/s/:token/comments/:versionId` | comments on a version in scope |
| POST | `/s/:token/comments/:versionId` | add a comment or a reply (replies inherit the parent's position; one level deep) |
| POST | `/s/:token/comments/:versionId/:commentId/resolve` | `{resolved}` toggle |

The manifest carries `comments: {total, open}` per version.

## Collaborators (migration 0025, `src/collaborators.ts`, `src/members.ts`)

People on the project besides the engineer: the mix engineer, a producer,
management, the artist. An admin adds them per album by address
(`collaborators`, one row per album and address, with an optional name that
clients see beside their links). Every collaborator:

- is emailed when they're added (how to sign in), on approvals (above), and
  when another collaborator's link goes up;
- can **sign in** at `/projects` with a one-time code to that address
  (`/auth/email/start` and `/verify` send codes to collaborators as well as
  admins). A collaborator who isn't an admin gets a separate session: the
  `playerr_member` cookie, hashed in `member_sessions`, which `requireAdmin`
  never reads, so it can't reach `/api`. It opens only `/m`.

Any collaborator can also **approve on the artist's behalf**, the album or a
track, after confirming in the page (`/m` requires `on_behalf: true`). It's
credited "<name>, for the artist" and otherwise counts as the client's
approval: the same emails (without a "via" link label), unlocks and
take-back rule for tracks. While a collaborator on the album is signed in on a
browser, the client's own approve routes refuse that browser (403), so an
approval through the artist's link can't pass as the artist's.

One marked **can add links** also gets a panel on their player to add, rename
and remove their own deliverables links (`deliverable_links`: label, https
URL, the whole album or one track; 20 each). Clients see them under the same
rules as the engineer's links: an album link once the album is approved, a
track link once that track is (not on a single), on links that allow
downloads; the manifest's `album.links` and each track's `links`, as
`{id, label, url, by}`. Leave it off when the delivery spec doesn't include
their files: they then get no panel and no prompt.

The player behind `/projects/<album id>` is an album share link marked with
the collaborator's id (`shares.collaborator_id`): made on first open, handed
only to the signed-in collaborator by `/m`, never emailed, and left out of
`GET /api/shares`. It can't approve the album or tracks (403), and its manifest
carries `share.collaborator` and `my_links`. Removing the collaborator revokes
it and deletes their links; turning "can add links" off keeps both. Its events
show in the downloads email "via “<name> (collaborator)”".

| Method | Path | |
|---|---|---|
| POST | `/api/albums/:id/collaborators` | `{email, name?, can_add_links?}` (several addresses separated by spaces or commas; 20 per album); emails each new one |
| PATCH | `/api/collaborators/:id` | `{name?, can_add_links?}`; turning links on emails them |
| POST | `/api/collaborators/:id/invite` | email the invitation again |
| DELETE | `/api/collaborators/:id` | remove: revokes their player's link, deletes their links |
| POST | `/api/albums/:id/links` | `{label, url, track_id?}` (migration 0026): the engineer's own labeled deliverables link ("Mixing deliverables" beside the mastering link), for the album or one track; stored in `deliverable_links` with `collaborator_id` NULL (20 per album). Clients see it as they see collaborators' links, with no name beside it |
| PATCH | `/api/collaborator-links/:id` | `{label?, url?}`: rename or repoint a labeled link (the engineer's or a collaborator's) |
| DELETE | `/api/collaborator-links/:id` | take down one labeled link (the engineer's or a collaborator's) |
| GET | `/api/albums/:id` | also returns `collaborators` (with `signed_in`) and `collaborator_links` |
| GET | `/m/me` | the signed-in collaborator's albums |
| POST | `/m/albums/:id/open` | `{token}` of the share behind their player |
| POST | `/m/albums/:id/approve` | `{on_behalf: true}`: approve the album for the artist |
| POST, DELETE | `/m/tracks/:id/approve` | `{on_behalf: true, version_id}`: approve a track for the artist; DELETE takes a track approval back (until the album is approved) |
| GET | `/m/albums/:id/links` | `{my_links}`: their own links on the album (for the panel on the client's link) |
| POST | `/m/albums/:id/links` | `{label, url, track_id?}` (can add links only) |
| PATCH, DELETE | `/m/links/:id` | `{label?, url?}`; their own links only |

## QR handoff (`/pair`, public, rate-limited)

| Method | Path | Purpose |
|---|---|---|
| POST | `/pair` | new 8-character code, valid 10 minutes; the landing page shows it as a QR of `/handoff/<code>` |
| POST | `/pair/:code` | `{url}`: a phone attaches a share link on this origin (once) |
| GET | `/pair/:code` | `waiting` → `ready` with the url (handed over once) → `expired` |

The share page's "QR Scan" button scans the QR with the
phone camera; scanning it with the native camera app instead opens
`/handoff/<code>`, which lists the share links that phone has opened.

Comment rules: positions are integer samples within `0..duration_samples`
at the version's rate; author ≤ 80 chars, body ≤ 4000; one level of
replies. Carry-forward assumes versions are sample-aligned (see the design
doc's note on per-version offsets).

### WAV downloads and dropped originals (migration 0014)

The bucket keeps only the FLAC. `src/flac.ts` is a streaming FLAC decoder (pure
TypeScript, constant memory, about 150x real time at 96 kHz/24-bit) and
`src/wav.ts` wraps its PCM in a WAV header (WAVE_FORMAT_EXTENSIBLE above two
channels) with the exact length known up front. Every WAV hashes its PCM as it
streams and errors at the end unless the MD5 equals both STREAMINFO and the
version's `pcm_md5` (which ingest checked against the bounce), so a fault
fails the download instead of handing out wrong audio. 8/16/24/32-bit only;
12/20-bit versions keep their original, which a WAV request then serves.

Ingest still uploads the original (the container is unchanged); the cron runs
`dropOriginals`: decode the FLAC, check the MD5s, point `original_key` at the
FLAC, delete the original object if nothing else uses it, and record
`original_check` (`dropped`, or the error that kept the original). Each run
spends up to 60 s; `limits.cpu_ms` is 5 minutes for this and for WAV zips.

`node scripts/test-flac.mts <files.flac>` decodes with `src/flac.ts` and
compares against the STREAMINFO MD5 and `flac -d` output byte for byte.

Verified locally: Range bytes match the object; a WAV download's data chunk
is byte-identical to `flac -d` of the same FLAC; the engine's `RangeSource` streams a shared
track through libFLAC with the MD5 verified and seeks landing exactly.

## Notifications (email)

Each admin address can get email about its albums (migration 0012,
`src/notify.ts`): a comment digest (off, hourly, or daily at a chosen hour
in a chosen time zone; skipped when there's nothing new), downloads and
deliverables-link opens (off, as
they happen, or daily), and approvals (sent right away from the approve
route). Digests cover client comments through share links, not the admin's
own or carried-forward copies, and tracks a client approved one by one in
albums of more than one track (a single's approval is the album's; tracks
approved by approving the album are in that email instead).

Each album can also list collaborators (the album's Collaborators section
under Manage; see "Collaborators" below): they get the album-approval email
too, without the admin links or settings footer. Addresses that are already
admins getting approvals aren't emailed twice. They also hear right away when
a client approves a track that has its own deliverables link (a single from
the album, migration 0024; the engineer's link or a collaborator's); other
track approvals stay in the admins' digest. A collaborator who can add links
and hasn't for the album (or that track) gets a prompt with a button to
`/projects/<album id>` in that email. When a collaborator adds a link that
clients can already see, the album's other collaborators are emailed it, and
admins who get approvals hear of every link a collaborator adds, changes or
removes.

Clients can ask to be emailed when the deliverables are ready (migration
0016, `deliverables_requests`): any link that allows downloads, while the
album has no deliverables link. The email goes once, from `notifyDeliverables`,
when the album has a deliverables link and is approved (on approval, on
saving the link, or on the next cron run as a fallback),
or for a request about one track (migration 0024, `track_id`) when that
track has its own link and is approved, or the album's deliverables open,
whichever is first; with the share link
the request came from (decrypted from `token_enc`). Requests from a link
that has since been revoked, expired or lost downloads are closed silently.
The approval email to admins says how many clients are waiting when there's
no link yet. `GET /api/albums/:id` lists the requests. A cron trigger (`*/5 * * * *`) runs the
digests; each type keeps a cursor so nothing is sent twice and turning a type
on doesn't send a backlog. Mail goes through the `EMAIL` binding from
`NOTIFY_FROM` (digest@…, falling back to `EMAIL_FROM`), so it needs the sender's domain onboarded in Email Sending; until
then nothing is sent and cursors wait.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/notifications` | this admin's settings (defaults if none saved), `configured`, `email_ready`. The ingest-token sign-in has no address and gets `email: null` |
| PUT | `/api/notifications` | `{comments, downloads, approvals, digest_hour, timezone}` |
| POST | `/api/notifications/test` | send a test email to this admin |

Locally, `wrangler dev --test-scheduled` exposes `/__scheduled` to run the
cron, and simulated emails are written to files named in the dev log.

## MCP (AI agents)

`/mcp` is a remote [MCP](https://modelcontextprotocol.io) server, so an AI
agent (Claude, or another app that speaks MCP) can work in Playerr for an
admin: read albums and comments, leave comments, make and revoke links,
create albums and upload audio.
Connect it by giving the agent `https://playerr.example.com/mcp` as a custom
connector or remote MCP server.

**Sign-in is OAuth 2.1**, run by `@cloudflare/workers-oauth-provider`
(`src/oauth.ts`; grants and tokens in the `OAUTH_KV` namespace, stored only
as hashes). The agent finds the authorization server from `/mcp`'s 401
(`/.well-known/oauth-protected-resource/mcp`), registers itself
(`/oauth/register`, or a Client ID Metadata Document, which is why the
config has `global_fetch_strictly_public`), and sends the admin to
`/oauth/authorize`. That page needs the admin signed in in the same browser,
shows the app's name and where access goes, and lets the admin untick
scopes. The session cookie is `SameSite=Strict`, so it doesn't arrive with
the redirect from the agent's site: the page asks `/api/whoami` to show who
is signed in, and the form posts same-origin, where the session is checked
again. Access tokens last an hour; a grant lasts while the agent keeps using
it (30 days idle), at most 90 days. Connecting the same app again replaces
its earlier grant.

| Scope | Tools |
|---|---|
| `playerr:read` (always) | `list_albums`, `get_album`, `list_comments`, `list_links`, `album_activity`, `list_uploads` |
| `playerr:comment` | `add_comment`, `resolve_comment`, `carry_forward_comments` |
| `playerr:manage` | `create_link`, `get_link`, `update_link`, `revoke_link`, `create_album`, `update_album`, `update_track`, `update_version`, `reorder_tracks`, `create_upload`, `finalize_upload` |

Tools outside the granted scopes aren't listed. There is no tool to delete
an album, track, version or comment, or manage collaborators.

**Each tool calls the admin API in-process** (`src/mcp.ts`): the request is
registered in a `WeakMap` in `src/auth.ts` with the admin it acts for, so
`requireAdmin` accepts it without a token, and nothing arriving over the
network can claim to be one. The API's validation applies unchanged.
Results drop object keys, token and password hashes, peaks and checksums.
`get_album` passes `?seen=0` so an agent reading an album doesn't clear the
admin's new-comment count. Positions stay integer samples; `add_comment`
also takes `at` as `m:ss.mmm` or seconds and converts at the version's rate,
and results add a `time` for display. `create_link` returns the URL but not
the bare token.

**Every call is logged** in `mcp_calls` (migration 0029): admin, client, tool,
arguments (a password becomes `(set)`), error. Results aren't kept.

| Method | Path | |
|---|---|---|
| GET | `/api/agents` | this admin's connected agents: scopes, connected, last used, calls |
| DELETE | `/api/agents/:id` | disconnect one (its refresh token stops at once, an access token within the hour) |
| GET | `/api/agents/log?limit=` | recent calls, newest first |

The admin app shows these under **Agents** on the albums page.

To test locally, `wrangler dev` needs `--local-upstream localhost:<port>`:
otherwise requests carry the production hostname from `routes`, which
doesn't match the resource the provider was built for, and `/mcp` answers
without its discovery link.

### Agent uploads

`create_album` is `POST /api/albums` (same slug, same "same title and
artist returns the existing album"), then `PATCH` for `single` if given.
`create_upload` (`POST /api/ingest/presigned`) records an `ingest_jobs` row
with status `awaiting_file`, `rough`, `label`, `expires_at` and an optional
`target_track_id` (migration 0030), and returns an R2 **presigned PUT URL**
for that row's `uploads/<uuid>/<filename>` key: S3 SigV4 (`src/presign.ts`)
over the method, the key, `host` and `content-type`, for one hour. It is the
one write to R2 that doesn't pass through the Worker, because a single file
can be bigger than a Worker request body (100 MB). Allowed: `.wav`, `.aif(f)`,
`.flac`, `.mp3` (`audio/mpeg`), `.m4a` (`audio/mp4`); the agent must send
the returned `content-type`. R2 can't cap a presigned PUT's size, so a
file over `max_bytes` (500 MB) is deleted when it's noticed and the row
marked error.

The file is noticed by whichever comes first: `finalize_upload`
(`POST /api/ingest/:id/finalize`), `list_uploads` (it finalizes any
`awaiting_file` row it lists), or the 5-minute cron (`sweepAgentUploads`).
Finalizing moves the row to `queued` with a conditional update, so only one
caller dispatches it, and from there it is a browser upload: `dispatchJob`,
the container, `PATCH /ingest/:id`, `rough` applied to the version. With a
`target_track_id`, `server.py` adds the version to that track instead of
matching by title. A row still `awaiting_file` 15 minutes after its URL
expired is marked error and its key deleted. Rows that are `awaiting_file`
aren't re-dispatched by the container and can't be retried.

Setup: an R2 API token (dashboard → R2 → Manage API tokens: Object Read &
Write, this bucket only). Its Access Key ID and Secret Access Key are the
secrets `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`; `R2_ACCOUNT_ID` and
`R2_BUCKET_NAME` are vars. Without them `create_upload` says uploads by URL
aren't set up. Tests: `node scripts/test-agent-upload.mts` (local D1 and R2
through wrangler's `getPlatformProxy`, a fake container).

## Ingest container

`src/container.ts` is a Durable Object wrapping the image built from
`../ingest/Dockerfile` (see `containers`, `durable_objects` and
`migrations` in `wrangler.jsonc`). `POST /api/ingest` hands the job to the
single named instance; the container calls back through
`INTERNAL_API_BASE` (local Docker: `http://host.docker.internal:8787`;
production: the Worker's public URL) with the ingest token. The instance
sleeps after ten idle minutes.

Local development needs Docker Desktop running. Without it, start with
`wrangler dev --enable-containers=false`; everything except browser
ingest works, and `POST /api/ingest` marks the job as failed with a clear
message.

## Self-hosting

Standing up your own copy on your own Cloudflare account and domain, in
order from scratch.

### Having a coding agent do it

Most of this is command-line work an agent (Claude Code or similar) can do
in a clone of this repo. Some steps only you can do, in a browser: signing in
to Cloudflare, the paid plan, putting your domain on the account, onboarding
the domain for email, and creating your passkey. A prompt to start from:

> Set up my own Playerr deployment by following "Self-hosting" in
> worker/README.md, step by step. My hostname is `playerr.<my domain>` and
> my admin email is `<my email>`. Check "What you need" first and tell me
> what's missing. Do the command-line steps yourself; when a step needs me
> in a browser, stop, tell me exactly what to click, and wait. Never print
> secret values: generate the two secrets into `worker/.secrets.local` and
> pipe them to `wrangler secret put`. When it's deployed, run the checks in
> step 8, then remind me to save `wrangler.jsonc` and `.secrets.local` in my
> password manager.

### What you need

- A Cloudflare account on the **Workers Paid** plan (the ingest container
  and the 5-minute CPU limit both need it), with **R2** enabled.
- A domain whose zone is on that account. The Worker gets a hostname on it,
  e.g. `playerr.example.com`.
- Node, and **Docker Desktop running** for every deploy (wrangler builds the
  ingest image from `../ingest/Dockerfile` and skips the push when it hasn't
  changed). If wrangler can't find Docker, point `WRANGLER_DOCKER_BIN` at
  the binary.
- Optional: `ffmpeg` and `flac` on your Mac for the ingest CLI
  (`../ingest/README.md`). Uploading in the browser at `/admin` works
  without them.

### 1. Create the resources

```bash
cd worker && npm install
npx wrangler login
npx wrangler d1 create playerr              # prints a database_id
npx wrangler r2 bucket create playerr-audio
npx wrangler kv namespace create OAUTH_KV    # prints an id (MCP sign-in)
```

Keep the D1 name `playerr`: the `db:migrate` scripts in `package.json` use
it. The bucket can have any name if you change it in the config too.

### 2. Fill in `wrangler.jsonc`

```bash
cp wrangler.example.jsonc wrangler.jsonc
```

Everything account-specific is in this one file, which git ignores (keep a
copy somewhere safe). Replace the placeholders:

| Setting | Set it to |
|---|---|
| `routes[0].pattern` | your hostname, e.g. `playerr.example.com` |
| `d1_databases[0].database_id` | the id from step 1 |
| `kv_namespaces[0].id` | the `OAUTH_KV` id from step 1 |
| `vars.PUBLIC_BASE_URL` | `https://<your hostname>` (also the passkey relying party; no trailing slash) |
| `vars.INTERNAL_API_BASE` | the same URL (the container calls back through it) |
| `vars.EMAIL_FROM`, `vars.NOTIFY_FROM` | sender addresses on your domain, e.g. `signin@example.com`, `digest@example.com` |
| `vars.ACCESS_TEAM_DOMAIN`, `vars.ACCESS_AUD` | leave commented out unless you set up Cloudflare Access (step 7) |

The rate-limit `namespace_id`s are per account and can stay as they are.
Run `npm run types` afterwards.

### 3. Email (optional, recommended)

Sign-in codes and notifications go through Cloudflare Email Sending. In the
dashboard, onboard your domain under **Email → Email Sending** so the
`EMAIL_FROM` and `NOTIFY_FROM` addresses can send. Without it, passkeys and
"approve from a signed-in device" still work; signing in by email code
answers 503 and no notifications go out. To skip email altogether, also
delete the `send_email` line.

### 4. Migrate and deploy

```bash
npm run db:migrate                          # all migrations, to the remote D1
cd ../app && npm install && npm run build   # dist/, which the Worker serves
cd ../worker && npm run deploy
```

`npm run deploy` first runs `scripts/check-config.mjs`, which stops if your
`wrangler.jsonc` is missing a setting the template has or still contains a
placeholder, then runs `wrangler deploy`. The deploy creates the
custom-domain DNS record and certificate; the hostname can take a minute or
two to answer.

### 5. Set the two secrets

```bash
openssl rand -hex 32      # run twice; keep both values in a password manager
npx wrangler secret put INGEST_TOKEN
npx wrangler secret put SHARE_SECRET
```

`INGEST_TOKEN` is the master admin credential (the CLI and first sign-in).
`SHARE_SECRET` encrypts the stored copy of every share token: don't rotate
it once links exist, or "copy link" and emailed links stop working for the
old ones. If you also keep them in a file here, name it `.secrets.local`
(gitignored).

Optional, for agents to upload audio (MCP `create_upload`): in the dashboard,
R2 → Manage API tokens → create a token with Object Read & Write on this
bucket only, then `npx wrangler secret put R2_ACCESS_KEY_ID` and
`R2_SECRET_ACCESS_KEY` with its keys, and set the vars `R2_ACCOUNT_ID` and
`R2_BUCKET_NAME` in `wrangler.jsonc` (see [Agent uploads](#agent-uploads)).

### 6. First sign-in

Admins are email addresses in D1, and a passkey can only be made for one
that's there. On a new database the table is empty, so add yourself once:

```bash
npx wrangler d1 execute playerr --remote --command \
  "INSERT INTO admin_users (email, created_at) VALUES ('you@example.com', strftime('%Y-%m-%dT%H:%M:%fZ','now'))"
```

Use lowercase. Then:

1. Open `https://<your hostname>/admin`, choose **Use the ingest token** and
   paste `INGEST_TOKEN`.
2. Add a passkey when offered. The browser then signs in with the passkey
   and forgets the token.
3. Other devices: sign in with an email code (step 3) or approve them from
   a signed-in device, then add a passkey on each.

### 7. Cloudflare Access (optional)

Only if you want an Access sign-in as another way in. In Zero Trust →
Access → Applications, add a self-hosted application for
`<your hostname>/auth/access` **only** (not `/admin`, not `/s/*`), with a
policy allowing your email. Put your team domain
(`<team>.cloudflareaccess.com`) and the application's AUD tag in
`ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` and deploy again. An Access sign-in
adds its email to `admin_users` by itself, so it can replace the SQL in
step 6. See [Cloudflare Access](#cloudflare-access) for why the path is
that narrow.

### 8. Check it

- `/admin`: drop a WAV on an album. The first upload wakes the container
  (a cold start takes a while); the job should end as done.
- Create a share link, open it in a private window and play.
- Or with the CLI:
  `PLAYERR_API=https://<your hostname> PLAYERR_TOKEN=<INGEST_TOKEN> ../ingest/playerr_ingest.py --album "Test" --artist "Me" tone.wav`

Backups: [../backup/README.md](../backup/README.md) pulls the R2 bucket and
the D1 database onto a machine you own, nightly, with read-only tokens.

Updating later: `git pull`, `npm run db:migrate` if there are new files in
`migrations/`, build the app, `npm run deploy`.

## Production

Notes for running a deployed copy. The hostname, D1 id and sender addresses
are in your `wrangler.jsonc`.

- D1 `playerr`, R2 `playerr-audio`, container app
  `playerr-ingestcontainer`, assets from `../app/dist`.
- Secrets `INGEST_TOKEN`, `SHARE_SECRET` (and, for agent uploads,
  `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`) are set with `wrangler secret
  put`; keep their values in `.secrets.local` (gitignored, mode 600). Use the token with the CLI:
  `PLAYERR_API=https://playerr.example.com PLAYERR_TOKEN=… ./playerr_ingest.py …`
- Deploy: build the app (`cd ../app && npm run build`), then
  `npm run deploy` (Docker must be running; if wrangler can't find it,
  set `WRANGLER_DOCKER_BIN`, e.g.
  `/Applications/Docker.app/Contents/Resources/bin/docker`). Migrations:
  `npm run db:migrate`.
- Jobs the container accepted but had not finished when it restarted are
  re-dispatched from D1 on the next container start (`src/container.ts`),
  and any job can be retried with `POST /api/ingest/:id/retry`. That
  re-dispatch runs before the request that woke the container is forwarded,
  so a cold start delivers the waking job twice; `server.py` ignores a job id
  it already has, and a done job can't be reported as anything else.
  (Before this, the repeat ran after the first, found its upload deleted
  and marked the finished job "HTTP Error 404".)

### Cloudflare Access

Access is now a way **in** rather than the gate itself. Passkeys are the
everyday sign-in, and they don't work if Access redirects `/admin` off-site
(the installed iPhone app can't follow that). In Zero Trust → Access →
Applications, edit the Playerr application:

1. Change its paths from `/admin` and `/admin/*` to `/auth/access` only.
   `/admin` is then served to anyone; it shows the sign-in page and every
   byte of data still needs an admin session, token or Access JWT on `/api/*`.
2. Keep the policy (your email, one-time PIN) and the same AUD, so
   `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` stay valid.
3. The sign-in page's "Sign in with email (Cloudflare Access)" link goes to
   `/auth/access`. Use it on a new device with no passkey, then add one there.

Leave `/s/*` open: share links are their own authorisation.

## Not yet

- Cloudflare Access application (dashboard steps above).
- PWA shell, Media Session.
