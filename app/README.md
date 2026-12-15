# Playerr app

The client-facing player: Svelte 5 + Vite, built on the headless engine in
`../engine-prototype/src/engine` (imported through the `$engine` alias).

```bash
npm install
npm run dev        # http://localhost:5174, talks to the Worker on :8787 (.env.development)
npm run build      # dist/, served by the Worker's assets binding in production
npm run check      # svelte-check
```

Open `http://localhost:5174/s/<token>` with a share token from the Worker
(`POST /api/shares`). The landing page at `/` takes a pasted link.

## Design notes (from review)

- One typeface, Geist, with tabular figures for numbers instead of a mono
  face, so zeros are plain.
- One **Download** button per track, as WAV or FLAC (a "Download as" WAV / FLAC
  switch beside the heading when the link offers both; the choice sticks on the
  device). The WAV is rebuilt from the FLAC: the bounce's samples, without any
  extra chunks it had.
  If the album has a deliverables link (the Deliverables section of the
  album's Manage view in admin, e.g. a Dropbox folder), album links with
  downloads on show **Approve album** first (also before a deliverables link
  is set; the page then offers **Email me when the deliverables are ready**,
  one email with the link once they are). Approving asks for a name and
  unlocks **Deliverables**, or the name given with the link ("Mastering
  deliverables"; "… on Dropbox" for a Dropbox link),
  which opens the link in a new tab. Admin shows who approved, and can reset
  the approval or mark the album approved. For more than one set of
  deliverables (mixing deliverables beside the masters), "+ add another
  labeled link" in the Deliverables section (or "+ add labeled link" in a
  track's expanded row in Manage) adds a named link for the album or one track; each shows as its own button, under the same unlock rules as
  collaborators' links (below).
  Each track also has its own **Approve** toggle beside Download (any link,
  at the version shown; filled once approved, "Approve v3" when another
  version was approved; tap again to undo until the album is approved; an
  icon button on upright phones). A track can have its own deliverables link
  (a single released from the album; "add deliverables link" in the track's
  expanded row in Manage, tagged "deliverables" in the table): its card shows
  **Deliverables** once that track is approved, and until the link is there an
  approved track's card offers **Email me** for it (answered by the track's
  link or the album's, whichever comes first). Otherwise track approvals
  don't unlock anything (except on a **Single**: automatically an album with one track, or set
  either way with the checkbox in Manage, which has an "automatic" link back; there the track's approval
  is the album's and the page shows one **Approve** button): approving the
  album does, and it approves the tracks not yet approved at their newest
  version. One status strip above the tracks says where the album stands
  ("2 of 5 tracks approved", "Approved by … · deliverables coming") with at
  most one action beside it: Approve album, Email me, or Deliverables. After
  approving with no deliverables link yet, the email form opens on its own.
  The name is the one used for comments, asked for once. In admin, the
  Player view's track rows mark or clear a track's approval (as "you") and
  the Manage table tags approved tracks.
  Links with downloads on and more than one track also get **Download all**:
  one zip of each track's newest version (`/s/:token/download-all`). On
  password links both carry the unlock proof as `?unlock=`, since a plain link
  can't send the header.
- **Waveform overview** on each track card (`Waveform.svelte`): the version's
  1024 peak levels from ingest, drawn on a dB scale (−48…0 dBFS). It follows
  the version switch, shows progress on the playing track, and seeks: drag
  with a mouse, tap on touch (a swipe still scrolls). Versions without peaks
  show no waveform. The transport's timeline is the top half of the playing
  version's waveform (taller on desktop): it is the seek slider, with the
  played part in the accent colour, a thin buffered line under it and comment
  markers above. Dragging it moves the playhead and shows the time without
  playing; the seek lands on release, so a drag doesn't scrub audibly.
  Versions without peaks get the plain bar
  (`Timeline.svelte`; drawing shared in `lib/peaks.ts`).
- Pages widen to 1600px on large screens (share page and admin album), so
  the tracks table and waveforms use the space. The admin album list stays
  at 960px, since its cards are one line each.
- On phones the share page header puts the label ("Shared for review") and
  QR Scan on one row, with the artwork centred beside the title and
  artist below it (admins see their nav links there instead of the label).
- Phones keep the transport to the waveform plus one row (title and time,
  prev/play/next, loop); the version switch and format live on the track's
  row instead, and the volume control is left to the hardware buttons.
  Landscape phones get the same single row and the compact track rows, and
  content clears the notch via the safe-area insets. Track rows drop the "1 version" line and show
  Approve and Download as quiet icons. On phones the rows show no waveform
  (the player bar has it), only the selected track shows its version switch
  and format line, and the others are one line each. File-name titles wrap
  at underscores; a long title wraps onto a second line rather than pushing
  the length, Approve or Download onto a row of their own.
- Versions are a first-class control: a labelled switch listing every
  version (newest marked) on each track row and in the transport; number
  keys 1–9 pick a version of the playing track. Switching is seamless.

**Loop control** in the transport cycles off → album → track. Track loop
restarts the current track (every version of it) from sample 0 with a short
decoder gap; album loop starts over from the first track when the last one
ends. Both are implemented in the engine, not the page.

**QR handoff.** The landing page's "Open from my phone" shows a QR code;
the share page's "QR Scan" button opens the camera (jsQR), with a
line telling the other screen to go to this site (`location.host`) and choose
"Open from my phone", and sends the current link to that screen. Each live
link in the admin album's Manage view has the same "QR Scan" button,
so a link can go to a screen without opening it first. `Handoff.svelte` covers the native
camera-app path. Opened share links are remembered per device in
localStorage for that list.

## Saved audio and offline

The share page's **On this device** panel explains and controls audio saved
in the browser (the engine's `audio-cache.ts` and `saver.ts`): tracks saved
while listening, and on links with downloads on, **Keep album on this
device**. The panel is one summary line until opened. The admin Player view
uses the same store (as `admin:<album id>`), so audio a link saved on this
browser plays there without downloading, and the other way round. A kept
album also opens without a connection:

- `service-worker.js` (built into `dist/sw.js` by the plugin in
  `vite.config.ts`, with this build's file list and a version from their
  contents) keeps a copy of the app itself. Page loads for `/` and share
  links come from the network, or from that copy when there's no
  connection (or none within 6 s). Share data, audio, comments and admin
  pages never go through it. Each deploy installs a new worker, which
  caches the new files and deletes the old copy. Production builds only.
- A kept link's record stores its path and share manifest. With no
  connection the engine opens the album from that manifest, plays from the
  saved chunks, and the page says it's offline and hides comments and
  downloads. The start page lists kept albums, which is how the installed
  app (it opens at `/`) reaches them offline.
- Safari loads an audio worklet's URL without the service worker, so in a
  build the engine loads the worklet from a blob: URL of the code it fetched
  itself (`workletModuleUrl` in `engine.ts`).

## Installing the app (`InstallCard.svelte`, `lib/install.svelte.ts`)

The share page, `/` and `/projects` show a dismissible "Add Playerr to your
Home Screen" card (dismissal lasts 60 days per browser; hidden in the
installed app and offline). Where the browser fires `beforeinstallprompt`
(Chromium) the button opens its install dialog; elsewhere it shows steps
for iOS Safari (Share → Add to Home Screen, "Open as Web App" on), other
iOS browsers (open in Safari first), Android or a generic menu.
`main.ts` imports the module early so an early prompt event is caught.

The Home Screen app on iOS has its own storage, separate from Safari, and
opens at `/`, so it doesn't know the link the person was on. The iOS steps
on a share link therefore start with **Copy link**, and the installed start
page offers **Paste link** (clipboard read) plus **Recently opened**
(links from `recentShares` that aren't kept). Collaborators are told to
sign in with their email instead; share links shown to signed-in
collaborators carry no copy step.

**Narrow screens.** Grid columns of `1fr`/`auto` grow to fit an unbreakable
string (a long email or URL), which made iOS open the page wider than the
screen. The share page, `main` and the collaborator panel use
`minmax(0, 1fr)` columns; keep that when adding grids that hold user text.

To test offline locally, serve the build from a second `wrangler dev` (its
own port and a copy of `.wrangler/state`), keep an album, then stop that
server and reload.

## Collaborators (`/projects`)

People an admin added to an album (Collaborators in Manage) sign in at
`/projects` with a one-time code to that address. If an admin signs in there,
or a collaborator signs in on `/admin`, each is sent to their own side.
`/projects` lists their albums. `/projects/<album id>` is the share player,
fed by a token the session hands over (`/m/albums/:id/open`; never in the
address bar, not remembered on the device, no "QR Scan").
They see where approval stands and can approve the album or a track **on
behalf of the artist**, after a confirmation ("Approve for the artist"); it
shows as approved by "<name>, for the artist". Every share page has a small
**Collaborator? Sign in** link (`/projects?return=/s/<token>`, back to the
album once signed in). A collaborator signed in on the device who opens the
client's link gets the same there: their panel, and approvals on the artist's
behalf (the page checks `/m/me` only if this device has signed someone in as a
collaborator). A one-song link still holds only that song, for everyone; a
collaborator on it gets **Open the full album** (`/projects/<album id>`). The
sign-in link carries `&album=<id>` (plus `&track=1` from a one-song link, so
signing in from it lands on the whole album). Someone already signed in, or
signing in, with an address that isn't on that album stays on `/projects`
with "Not on this album", naming the address, and **Use another address**
(sign out, keeping the way back) instead of bouncing to the same page. An
admin who reaches `/projects` (already signed in, or signing in there with an
admin address) goes to that album's admin page (`/admin/albums/<id>`), else
`/admin`. With "can add links" they also get **Your deliverables**
(`CollaboratorPanel.svelte`) above the tracks: name, https link, whole album or
one track, each marked "visible to the client" or "shows once approved". On
every player, collaborators' links show as extra buttons under the status
strip (album) or on the track's card (track), with the collaborator's name.
In admin, the Deliverables section lists them with a remove link, and the
Player view previews them.

## Admin (`/admin`)

The album list marks albums with client comments since the album was last
opened in admin ("N new") and their approval state: approved albums get an
accent-tinted card with a filled check, others an empty circle, plus
"Awaiting approval" when a deliverables link is set, and "2 of 5 approved"
once some of the tracks of an album not yet approved are. **Sort by** orders it
by latest upload (default), latest client comment, last update, creation date
or title/artist; the choice is kept in localStorage and each row shows the
matching date. **Notifications** on
the list page sets this admin's emails (see the worker README).

Album list and album detail: rename album and tracks, reorder by drag or
arrows, per-version details with "carry comments forward", version stacks,
delete, and share links
(create with scope, label, expiry, password and download toggle; Copy link
and Open on every live link; **edit** any live link's label, expiry,
password and download toggle in place; revoke).

**Manage | Player.** The switch in an album's header swaps the management
tables for the share page's player (track cards with version switches,
measurements, comments) on the same preview player, so playback carries on
across the switch and no link or new tab is needed. The player's keyboard
shortcuts work in that view; comments posted there are admin comments (not
tied to a link). `#player` in the URL keeps the view across reloads. It
uses the share page's columns and components: the album's approval is in
the tracks' status strip (with reset / mark approved), and On this device
sits under the comments.

**Activity** (third in that switch, `#activity`; `routes/admin/AdminActivity.svelte`)
counts what people did through the album's links, from
`GET /api/albums/:id/activity`, for 7, 30 or 90 days or all time: people
(distinct hashed addresses), opens, plays, downloads (and how many came in
zips), deliverables clicks and the last activity; plays, people and
downloads per track with plays per version; clicks per deliverables button;
each link's counts (collaborators' players named by who they are); area by
city or country and device; and a recent-events list. The share page reports
plays itself (`Player.reportPlay`, `POST /s/:token/play`), because the
requests can't show them: every version of a track loads at once and the next
track is saved ahead. A play is a track started from its top or moved to; a
version switched to in the same listen is reported once, as a switch. Offline
plays and the admin's previews aren't reported. Older plays, logged per audio
request, are left out of the counts. Area and device exist only for events
since migration 0028.

**Version labels.** "Label the next files you drop" (above the drop zone)
tags the versions those uploads create. An uploaded version's label is
edited in place: click beside its number in the tracks table (the newest
version) or in the expanded version rows. Players show it as "v2 · Prod"
wherever versions are listed.

**Roughs.** "mark rough" in a version's expanded row names it **Rough**
("Rough 1", "Rough 2" if there are several) everywhere, and the numbered
versions count from v1 without it: Rough, v1, v2. "number it" undoes it.
The **Rough** checkbox beside the upload label marks the versions the next
uploads create (the ingest job carries it; the worker marks the version when
the job reports it). Track titles are renamed in place: Enter or clicking
away saves, Escape cancels.
Storage and sample alignment still use the underlying version order. A track with one version shows
its name as a small tag beside the title when it says more than "v1" (Rough,
or a label), since the version switch is hidden then. The player bar title and the
lock screen carry the same tag (and on phones, the playing version's name
whenever a track has several).

**Artwork.** The square left of the album title: click or drop a JPEG, PNG or
WebP (× removes it). It shows in the share page header, on the lock screen
(Media Session artwork, admin preview too) and as the image of link previews.
Password links preview like any other (title and artwork). The player keeps a
copy on the device (Cache Storage, `art/<albumId>`, next to saved audio), so a
kept album shows its artwork offline: on Home's "Kept on this device" list, in
the player and on the lock screen. Home deletes artwork of albums no longer kept.

**Now playing** (`NowPlaying.svelte`): tapping the artwork or title in the
bottom bar opens a full-screen player: big artwork, title, album, waveform
scrubber, version switch, transport and loop. On wide screens (≥900×540) the
artwork fills the left, the title, version switch and comments sit in a column
on its right (always open there, so no Comments button), and the waveform runs
across the bottom with the transport under the artwork; the swipe-down is
touch-only there (chevron or Escape with a mouse). The artwork (or its
placeholder) fills only the height the rows under it leave, so a version switch never pushes it into the title. On landscape phones
the artwork sits left and the controls are centred on the right; the sheet's
top clears `--top-cover`, the strip `app.css` paints under the status bar.
**Comments** swaps the artwork for the version's comments (read, add,
reply, resolve; tap a time to seek), with a small artwork beside the title, as
lyrics do in a music app; not offered offline. Tapping a comment marker on any
timeline seeks there and opens that comment: the list scrolls to it and
highlights it (showing resolved ones if it's resolved), and the full-screen
player switches to its comments first (`lib/comment-focus.svelte.ts`). Hovering
a marker (mouse) or focusing it shows the comment's author, time and text.
Signed in as the admin, every comment and reply has **delete** (with a
confirm; a comment's replies go with it), in the admin player, on share pages
and in the full-screen player. Swipe down (or the chevron, or Escape) to return to the page.

**Preview title** (share form and link editor): what Messages, Slack and email
show for the link. Left blank, the placeholder shows the default the worker
uses: the track or album name and its newest version, "Name · v2".

**Share** (album header, in both views) opens a panel with this album's live links and
the playing track's, each with Share (the system share sheet where there is
one, otherwise copy) and Copy, plus one-click **New album link** / **New link
to "<track>"** (no password, expiry or downloads; "password, expiry,
downloads…" jumps to the full Share links section under Manage).

**Stacks.** Dragging a track by its grip reorders when dropped in the top or
bottom quarter of a row, and stacks when dropped in the middle: the dragged
track's versions become that track's newest versions, after a confirmation
(tracks at different sample rates can't stack; the row says so mid-drag).
Without drag (phones, keyboard), an expanded row has **Stack onto** and
**delete track**; each version of a stack has **unstack** (back to a track of
its own, titled from its filename) and **delete**. Deleting removes the
audio files from R2 too. **delete album** in the header removes the whole
album the same way (with its links revoked) and returns to the album list.

**Sign-in** (`AdminGate.svelte`) is a passkey: Face ID / Touch ID, or a
phone via QR. The Worker sets a 30-day HttpOnly session cookie, so the
installed app stays signed in. Passkeys belong to your email address. On a
new device, **Email me a code** signs you in with a 6-digit code and opens
the Passkeys panel to add one there. Other ways in on the same page: the
Cloudflare Access hand-off (`/auth/access`) and the ingest token (local dev, first setup; kept in localStorage only until a passkey
is added, then forgotten). **Sign in from another device** shows a code
and QR code; approving it on a signed-in device (Passkeys panel, or
`/admin/approve/<code>`) signs this one in, which is how the installed
iPhone app gets in to add its own passkey. **Passkeys** on the album list adds, lists and
removes passkeys; while signed in without one, a banner offers to add one.
"Sign out" ends the session and forgets any token. Opening `/`
while signed in goes straight to the album list, and the player page shows
"Albums" and "Manage this album" links to a signed-in admin.

## Structure

- `src/lib/player.svelte.ts` — reactive facade over `Engine`: tracks, slots,
  playhead, playing state, gain; `load(token)`, `toggle()`, `seek()`,
  `selectVersion()`, `jumpTo()`.
- `src/lib/api.ts` — manifest, unlock, comments; sends the unlock proof for
  password shares.
- `src/routes/SharePage.svelte` — loads the share, gates on password, owns
  the comment list for the active version, keyboard shortcuts (space, ←/→
  5 s, shift 30 s, m).
- `src/components/Transport.svelte` — timeline (half waveform) with comment markers,
  transport, clock in samples, format + integrity chips, gain in dB with
  the unity badge (reads the GainNode's actual value).
- `src/components/Meter.svelte` — LED-style left/right peak meter in the
  transport on wide screens (hidden from 701 to 1000 px and on phones held
  sideways). On phones it is `compact`: the two bars alone, with no letters
  or scale, on a row between the waveform and the title, and under the
  waveform in the full-screen player. It shows the
  file's sample peaks in dBFS from -60 to 0, before the volume control, with
  a peak hold. The scale is top-weighted (the top 20 dB take over half the
  width) and labelled every 3 dB near the top. The red light at the end is
  the true peak: a sample, or the 4x-interpolated waveform between samples,
  at or over 0 dBFS. The worklet measures the peaks
  and sends them with each position event; `Player.watchPeaks()` gives each
  meter on screen its own running maximum, which it zeroes after drawing.
- `src/components/VersionSwitch.svelte` — segmented control over every
  version of a track, used by the track list and the transport.
- `src/components/TrackList.svelte` — tracks with the version switch, the
  Download button, and the selected track's format and measurements (LUFS,
  true peak), MD5 verification and a warning when the output rate differs
  from the file's. On wider screens every card reserves that line, so cards
  keep their height as playback moves; phones still show it only on the
  selected track.

- `src/components/Comments.svelte` — threads at sample positions, pinned
  position when you start typing, replies, resolve/reopen, carried marker.
  The composer is one line ("Add a note at 0:42…") until focused; a
  remembered name shows as "as Name · change" instead of a field.

## Verified in the browser

Loads from a share URL; plays gapless through a 96k → 44.1k boundary;
version switch is instant; comment posts at the playhead and appears on
the timeline; phone width and light theme both lay out correctly; no
console errors.

## Not yet

- Service worker (the PWA manifest and Media Session are in; see
  `src/lib/media-session.ts` for the iOS lock-screen workarounds).
- Drag-and-drop upload on the admin page, matching filenames to existing
  tracks as new versions (container-backed ingest; next step).

## Icons

`icon-source.svg` is the source of the app icons in `public/`; its header
comment has the commands that regenerate the PNGs. `public/favicon.svg` is the
same art in a rounded tile, so a change goes in both. The PNGs stay opaque to
the edge: iOS draws transparent pixels as black.
