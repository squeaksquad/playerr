// Lock-screen / hardware media controls.
//
// iOS only surfaces a Now Playing card for a page that is playing a media
// element, and it treats that element as the thing being played: the
// lock-screen scrubber shows the element's time and length, and play,
// pause and scrubbing are applied to the element. So the player keeps a
// silent "shadow" element that mirrors the real track: same duration,
// position kept in sync with the engine, and play/pause that the system
// applies to it forwarded to the engine. It is digital silence in its own
// stream and has nothing to do with the audio path. Media Session handlers
// carry every lock-screen action, including next, previous and scrubbing.
//
// iOS quirks the code below works around (from WebKit's source, confirmed in
// the iOS simulator's WebKit media logs):
// - Whichever media session most recently began playback moves to the front
//   of WebKit's session list (PlatformMediaSessionManager::setCurrentSession)
//   and lock-screen commands go to the front session
//   (processDidReceiveRemoteControlCommand). The engine's AudioContext is a
//   session too, eligible because it sets navigator.audioSession.type =
//   "playback" so Web Audio survives the phone locking, and it only
//   understands play/pause: next, previous and seek are dropped on the floor
//   (AudioContext::didReceiveRemoteControlCommand). So the element has to
//   (re)start AFTER any context does: Player starts the engine before the
//   element, and reclaimRemoteControls() runs whenever a context starts
//   running (first play, a new context at a rate boundary, one built ahead
//   for the next segment, the end of an interruption) and when the page is
//   hidden, which is what locking the phone does.
// - A session that pauses is moved behind any session still playing
//   (sessionWillEndPlayback), and the engine's AudioContext keeps running
//   while the player is paused. So the engine unwires its output while
//   paused: a context with nothing connected to its destination can't take
//   commands (AudioContext::isNowPlayingEligible), and the paused element
//   keeps them.
// - Whether the lock screen may seek is only worked out when the set of
//   registered actions changes, from whichever session is in front at that
//   moment (RemoteCommandListenerCocoa::updateSupportedCommands). If that was
//   the AudioContext (on a share link opened fresh, it started a moment
//   after the element), the scrubber stayed disabled for the life of the
//   page. reclaimRemoteControls() flips an extra "stop" action afterwards so
//   WebKit rebuilds the list with the element in front.
// - Action handlers and metadata registered before the element plays, or
//   before its src changes, are dropped when the element (re)starts. Both
//   are re-applied on the element's play / loadedmetadata events.
// - The Now Playing card shows either previous/next or skip ±15 s, and the
//   seek pair wins when both are registered, so seekbackward/seekforward
//   are deliberately not registered. Scrubbing goes through the seekto
//   handler; WebKit never moves the element itself while handlers exist.
//
// Every action the page receives, and every reclaim, is written to the engine
// log ("show engine log" on the share page, signed-in admins only) for
// checking on a device.

export interface MediaSessionHooks {
  play(): void; pause(): void; previous(): void; next(): void; seekTo(seconds: number): void;
  log(message: string): void;
}

let el: HTMLAudioElement | null = null;
let elDuration = 0;
let elUrl: string | null = null;
let hooks: MediaSessionHooks | null = null;
let expectedPlaying = false; // what the page last asked the element to do; events that agree are our own
let selfPauses = 0; // pause() calls from reclaimRemoteControls() whose events are still to come
let lastKnownPos = 0;
let lastMeta: MediaMetadata | null = null;
let stopRegistered = false; // flipped to make WebKit rebuild the lock-screen command list
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let lastAction = { key: "", at: -Infinity, taskRunning: false }; // for dropping the echoes described in registerHandlers()
let taskEnd: MessageChannel | undefined; // a message posted to it arrives in a later task
// Only WebKit lets an AudioContext take the lock-screen controls (it needs navigator.audioSession).
const contextsCompeteForControls = typeof navigator !== "undefined" && "audioSession" in navigator;

/** Silent 8 kHz 8-bit mono WAV of `seconds` (8 KB per second) as a Blob URL. */
function silentWavUrl(seconds: number): string {
  const rate = 8000, n = Math.max(1, Math.ceil(seconds * rate)), bytes = 44 + n;
  const b = new ArrayBuffer(bytes), v = new DataView(b), u = new Uint8Array(b);
  const w = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); v.setUint32(4, bytes - 8, true); w(8, "WAVE"); w(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true); w(36, "data"); v.setUint32(40, n, true);
  u.fill(128, 44); // 8-bit PCM silence is 0x80
  return URL.createObjectURL(new Blob([b], { type: "audio/wav" }));
}

function element(): HTMLAudioElement {
  if (!el) {
    el = new Audio();
    el.preload = "auto";
    el.setAttribute("playsinline", "");
    // Play/pause events that match what we asked for are our own; the rest come from the lock screen or headphones.
    el.addEventListener("play", () => { if (!expectedPlaying) { hooks?.log("media session: shadow element started by the system"); hooks?.play(); } });
    el.addEventListener("pause", () => {
      if (selfPauses > 0) { selfPauses--; return; }
      if (expectedPlaying && !el!.ended) { hooks?.log("media session: shadow element paused by the system"); hooks?.pause(); }
    });
    // iOS forgets handlers and metadata when the element (re)starts; put them back.
    for (const ev of ["loadedmetadata", "play", "playing"]) el.addEventListener(ev, reapplySession);
    // Locking the phone hides the page: make sure the element is in front before the lock screen is used.
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") reclaimRemoteControls("page hidden"); });
    // In the document (not just detached) so WebKit treats it as a real,
    // active media element for Now Playing purposes. It renders nothing.
    el.setAttribute("aria-hidden", "true");
    document.body.appendChild(el);
    (window as unknown as { __playerrShadow?: HTMLAudioElement }).__playerrShadow = el; // debugging hook
  }
  return el;
}

/** Give the shadow element the current track's length (rebuilt only when it changes). */
export function setShadowDuration(seconds: number) {
  const e = element();
  // A little longer than the track, so the element never reaches its end and
  // pauses while the engine is still playing. The lock screen shows the
  // length from setPositionState, not the element's.
  const d = Math.max(1, Math.ceil(seconds) + 2);
  if (Math.abs(d - elDuration) < 1) return;
  elDuration = d;
  if (elUrl) URL.revokeObjectURL(elUrl);
  elUrl = silentWavUrl(d);
  e.src = elUrl;
  e.load();
  selfPauses = 0; // load() drops pause events still queued from a reclaim
  if (expectedPlaying) e.play().catch(() => {});
}

function registerHandlers() {
  const h = hooks;
  if (!h || !("mediaSession" in navigator)) return;
  const ms = navigator.mediaSession;
  const set = (a: MediaSessionAction, fn: ((d: MediaSessionActionDetails) => void) | null) => {
    const handler = fn && ((d: MediaSessionActionDetails) => {
      // WebKit on iOS 26 and 27 hands each lock-screen command to every page
      // in the web process that has used media (WebProcess::didReceiveRemoteCommand),
      // and each of them delivers it to the same front session, one after the
      // other in the same task. With another tab of the site open, one press
      // of next arrived twice and skipped two tracks, and when the first
      // handler rebuilt the output the echo came 48 ms after it. So an
      // identical action is dropped while the task that ran the first one is
      // still going (a message posted from its handler has not arrived yet;
      // at most a second, in case it never does) or within 50 ms of it.
      const key = `${a} ${d.seekTime ?? ""}`, now = performance.now(), since = now - lastAction.at;
      if (key === lastAction.key && (since < 50 || (lastAction.taskRunning && since < 1000))) {
        h.log(`media session: ${a} repeated after ${since.toFixed(1)} ms, ignored`);
        return;
      }
      lastAction = { key, at: now, taskRunning: true };
      if (!taskEnd) { taskEnd = new MessageChannel(); taskEnd.port1.onmessage = () => { lastAction.taskRunning = false; }; }
      taskEnd.port2.postMessage(null);
      h.log(`media session: ${a}${d.seekTime !== undefined ? ` to ${d.seekTime.toFixed(1)} s` : ""}`);
      fn(d);
    });
    try { ms.setActionHandler(a, handler); } catch { /* unsupported action */ }
  };
  set("play", () => h.play());
  set("pause", () => h.pause());
  set("previoustrack", () => h.previous());
  set("nexttrack", () => h.next());
  set("seekto", (d) => { if (d.seekTime !== undefined) h.seekTo(d.seekTime); });
  set("seekbackward", null);
  set("seekforward", null);
  set("stop", stopRegistered ? () => h.pause() : null);
}

function reapplySession() {
  registerHandlers();
  if ("mediaSession" in navigator && lastMeta) navigator.mediaSession.metadata = lastMeta;
}

/** Create the shadow element and register the handlers; call from the Player's constructor. */
export function installMediaSession(h: MediaSessionHooks) {
  hooks = h;
  element();
  registerHandlers();
}

export function setNowPlaying(meta: { title: string; artist?: string | null; album?: string | null; artwork?: string | null }) {
  if (!("mediaSession" in navigator)) return;
  lastMeta = new MediaMetadata({
    title: meta.title, artist: meta.artist ?? "", album: meta.album ?? "",
    // The album's artwork when it has some, else the app icon.
    artwork: meta.artwork ? [{ src: new URL(meta.artwork, location.href).toString() }] : [{ src: `${location.origin}/icon-maskable-512.png`, sizes: "512x512", type: "image/png" }],
  });
  navigator.mediaSession.metadata = lastMeta;
}

/**
 * Put the shadow element back in front of the engine's AudioContext for
 * lock-screen commands (see the note at the top). A pause/play of a silent
 * element is inaudible; WebKit re-admits the element and moves it first.
 * Works before the element has a source too: the session order is what counts.
 */
export function reclaimRemoteControls(why: string) {
  if (!contextsCompeteForControls || !expectedPlaying) return;
  hooks?.log(`media session: shadow element back in front (${why})`);
  const e = element();
  if (!e.paused) { selfPauses++; e.pause(); }
  else if (e.ended) { try { e.currentTime = Math.min(lastKnownPos, Math.max(0, elDuration - 0.05)); } catch {} } // play() from the end would seek to 0
  e.play().catch(() => {});
  refreshRemoteCommands();
}

/**
 * Flip the "stop" action so WebKit rebuilds the lock-screen command list,
 * and with it whether the scrubber is enabled, while the element is in
 * front. Debounced: two flips inside one WebKit update would cancel out.
 */
function refreshRemoteCommands() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    if (!expectedPlaying) return;
    stopRegistered = !stopRegistered;
    registerHandlers();
    hooks?.log("media session: lock-screen command list rebuilt");
  }, 300);
}

/** Start/stop the shadow element. Call from the user's play/pause so autoplay rules are satisfied. */
export function mediaPlaying(playing: boolean) {
  const e = element();
  expectedPlaying = playing;
  if (playing) e.play().catch(() => { /* blocked until a gesture; harmless */ });
  else e.pause();
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = playing ? "playing" : "paused";
}

let lastSync = 0;
/** Keep the shadow element and the Media Session position in step with the engine (about once a second). */
export function setPosition(positionSeconds: number, durationSeconds: number) {
  lastKnownPos = positionSeconds;
  const now = performance.now();
  if (now - lastSync < 1000) return;
  lastSync = now;
  const e = element();
  if (e.readyState >= 1 && Math.abs(e.currentTime - positionSeconds) > 0.75) {
    try { e.currentTime = Math.min(positionSeconds, Math.max(0, elDuration - 0.05)); } catch {}
  }
  if ("mediaSession" in navigator && "setPositionState" in navigator.mediaSession) {
    try { navigator.mediaSession.setPositionState({ duration: Math.max(0, durationSeconds), position: Math.min(Math.max(0, positionSeconds), Math.max(0, durationSeconds)), playbackRate: 1 }); } catch {}
  }
}
