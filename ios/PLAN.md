# Playerr for iOS

Build one native app that lets an artist open a mix immediately and return to projects across independently hosted Playerr studios. Keep the web player and admin available throughout.

**Start with 01.** Each checkbox is a separately reviewable change. Complete its check before ticking it. Record device, OS, audio route and results for hardware tests in the PR. Use generated audio and local or disposable test studios only.

## Design assumptions

- SwiftUI client in this directory. Reuse the Worker, D1, R2 and ingest pipeline. Keep Cloudflare credentials and ingest tokens out of the app.
- A studio is a Playerr HTTPS origin. A link, invitation or manually entered URL introduces it. Show the hostname before sending an email address. Verify separately with each studio. No central account or directory.
- The library combines results locally. A new phone needs a link or address for each studio. Email alone cannot discover unknown servers. Opening a public share does not enroll its listener as a collaborator.
- Access follows the server response for each project. Artist and producer are use cases. Keep today's permissions until a separate permissions change is agreed.
- Prefer existing endpoints. If an API change proves necessary, ship it additively, test the web client and document behavior against older self-hosted Workers.

## A · First playable share

**Exit** — Paste a link on an iPhone, hear a track before the full file downloads, lock the phone and keep listening.

- [ ] **01 · Establish the iOS test target** — No dependencies. Create the Xcode project, shared scheme and unit tests. Record the supported iOS version, simulator command and device signing steps in an iOS README. Follow the [local setup](../README.md#running-locally) to create a test album with two tracks and two same-rate versions. Capture sanitized manifest fixtures.
  - **Check** — A clean checkout builds and runs tests without production credentials. The same fixture plays in the web client.
- [ ] **02 · Open a share** — Requires 01. Parse a pasted HTTPS `/s/<token>` URL. Load `GET /s/:token/manifest`, display artwork, tracks and versions, and handle password unlock via `POST /s/:token/unlock` and `x-playerr-unlock`. Keep secrets out of logs. Reject cross-origin credential forwarding. See the [web requests](../app/src/lib/api.ts) and [Worker routes](../worker/src/shares.ts).
  - **Check** — Album and single-track links work without sign-in. Wrong password can be retried. Expired, revoked, malformed and non-Playerr links show actionable errors.
- [ ] **03 · Prove native FLAC playback** — Requires 02. Prototype a range reader against `/s/:token/audio/:versionId`, incremental decoding and AVAudioEngine output. Compare platform decoding with libFLAC only if needed. Keep a source-frame playhead independent of the hardware rate. Document the decoder choice before expanding the UI.
  - **Check** — Play, pause and seek on a phone. Compare decoded PCM and seek positions with generated 16- and 24-bit references. Exercise 206, 416, interrupted requests and revocation on the next fetch. Record time to first sound and peak memory.
- [ ] **04 · Make playback survive daily use** — Requires 03. Configure the audio session, background playback, Now Playing metadata and remote controls. Handle interruptions, headphone disconnects and output changes.
  - **Check** — Lock and unlock during playback, pause from Control Center, disconnect headphones and resume after an interruption. Confirm no unexpected speaker playback. Record requested and actual output rates.

## B · Listener TestFlight

**Exit** — An artist can open a share, compare versions and return offline. A producer can see invited projects from two studios in one library. Work on 06–08 can start alongside audio after 02.

- [ ] **05 · Match the listening workflow** — Requires 03. Build the queue, waveform, seek, meters and version selector. Prebuffer adjacent tracks and align version switches to source frames. Report actual starts and switches via `/play`, excluding prefetch. Use the [engine fixtures and tests](../engine-prototype/README.md) as the reference.
  - **Check** — Compare rendered PCM across a non-block-aligned same-rate track split and repeated A/B switches. Require no missing or repeated frames at the split and no playhead jump on switch. Test unequal lengths, underruns and mixed rates separately. Document rate transitions and any conversion.
- [ ] **06 · Sign in to one studio** — Requires 02. Add a studio by URL or invitation. Use `/auth/email/start` and `/auth/email/verify`, then `GET /m/me` and `POST /m/albums/:id/open`. Feed the returned share into 02. Handle admin and member responses separately. See [Projects](../app/src/routes/Projects.svelte), [auth](../worker/src/passkeys.ts) and [membership](../worker/src/members.ts).
  - **Check** — Test an invited member, an unknown email, an expired code, a removed member and an admin email. An admin session must not silently become a member session. Offer a web handoff until 13.
- [ ] **07 · Combine studios** — Requires 06. Keep separate session stores per origin and account, persist secrets in Keychain and scope library records by studio, identity and project or share. Show studio names, recent links and invited projects. Add refresh, sign-out and forget-studio actions.
  - **Check** — Connect two test studios with identical album IDs and the same email. Take one offline, then sign out of it. The other still plays. Verify no cookies, unlock proofs, cached artwork or audio cross studios.
- [ ] **08 · Bring links into the app** — Requires 02 and 06. Add an iOS share extension to save links from arbitrary domains for the app to consume. Handle project invitations and track targets. Configure Universal Links for associated domains only. Keep paste and browser fallback. Document setup for a friend running a fresh deployment.
  - **Check** — Test cold and warm launches, an unassociated custom domain, a supported domain and a phone without the app. A second studio works without rebuilding the app.
- [ ] **09 · Keep albums offline** — Requires 05 and 07. Match [web download eligibility](../app/README.md#saved-audio-and-offline). Save a versioned manifest and audio, support resume and removal, and show disk use. Enforce known expiry locally, revalidate on reconnect and clear inaccessible copies on confirmed revocation or sign-out. Explain that a disconnected device cannot learn of revocation immediately.
  - **Check** — Interrupt a save, resume, force quit and play in airplane mode. Disable online actions offline. Verify a stream-only link cannot be kept. Check low storage, new versions and removal on reconnect.
- [ ] **10 · Cut the listener beta** — Requires 04–09. Document privacy disclosures, signing, distribution and a repeatable two-studio smoke test. Archive a release build. Distribute through TestFlight once authorized.
  - **Check** — On a clean install, complete both exit scenarios. Repeat on the oldest supported iOS and a current device. Check built-in output, Bluetooth and a USB DAC. Record any untested routes and limitations before inviting testers.

## C · Artist and producer collaboration

- [ ] **11 · Review mixes** — Requires 05 and 07. Add version-specific comments, replies, resolve and tap-to-seek using source sample positions. Follow [SharePage](../app/src/routes/SharePage.svelte).
  - **Check** — Post on iOS, reply on web and seek to the same frame on both. Switching versions never posts to the previous version.
- [ ] **12 · Approve and receive files** — Requires 07 and 11. Distinguish direct share approval from confirmed approval on the artist's behalf. Respect download, single-track and deliverables rules. Support contributors' own links when permitted. See [collaborator rules](../worker/src/collaborators.ts).
  - **Check** — Verify attribution, track and album approval, reset, locked deliverables and permission removal against the web UI. Today every collaborator can approve on behalf. If listen-only members are needed, add server enforcement and migration tests before offering that role.

## D · Studio tools

- [ ] **13 · Connect an engineer** — Requires 07. Evaluate existing device approval for admin sign-in. Add studio-scoped album browsing and preview using the [admin API](../worker/src/api.ts).
  - **Check** — Approve a device, relaunch and revoke its session. Member-only access cannot reach admin functions. Switching studios stops access to the previous studio's private preview.
- [ ] **14 · Manage a project** — Requires 13. Add album creation and rename, track ordering, version management, share creation and revocation, collaborator invitations and activity. Confirm destructive changes with studio and project names.
  - **Check** — Create a disposable album, invite a member and revoke a share. Verify results in the browser and on a second device.
- [ ] **15 · Upload from Files** — Requires 14. Use the existing browser upload and ingest flow. Show upload and processing progress separately. Handle cancellation, retry and duplicate files.
  - **Check** — Interrupt an upload, retry and verify one playable version with correct sample count, waveform and loudness in both clients.

## Optional work after the beta

- [ ] **16 · Push notifications** — Requires 07. Decide who operates the APNs provider before implementation. Keep the app's signing keys off independent Workers. Evaluate an opt-in relay with authenticated studio registration, per-project preferences and minimal payloads. Preserve email for studios that opt out.
  - **Check** — A new version opens the correct studio and project after access is rechecked. Removed users stop receiving alerts. Disabling the relay leaves playback and email intact.

Global email discovery remains outside this plan. Revisit only if onboarding across independent studios proves difficult.
