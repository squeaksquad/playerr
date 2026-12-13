// Reactive facade over the headless Engine. The engine mutates its own
// objects; this class keeps reactive snapshots the components render from.
import { Engine, versionTags, type LoopMode, type ShareManifest, type TrackMeta, type TrackState } from "$engine/engine.ts";
import type { SaveStatus } from "$engine/messages.ts";
import { audioCache } from "$engine/audio-cache.ts";
import { API_BASE, shareBase } from "./api.ts";
import { admin, adminToken, type AlbumDetail } from "./admin-api.ts";
import { installMediaSession, mediaPlaying, reclaimRemoteControls, setNowPlaying, setPosition, setShadowDuration } from "./media-session.ts";
import { versionName } from "./format.ts";

export interface Slot { rate: number; ids: number[] }
export interface MeterPeaks { sample: [number, number]; truePeak: [number, number] }

// Whether tracks are saved on this device while listening; a per-device choice, on unless switched off.
const SAVE_PREF = "playerr.saveWhileListening";
const readSavePref = () => { try { return localStorage.getItem(SAVE_PREF) !== "off"; } catch { return true; } };

export class Player {
  tracks = $state<Record<number, TrackState>>({});
  slots = $state<Slot[]>([]);
  currentId = $state<number | null>(null);
  headSlot = $state(-1);
  playing = $state(false);
  frame = $state(0);
  bufferedFrames = $state(0);
  underruns = $state(0);
  contextRate = $state<number | null>(null);
  gainDb = $state(0);
  actualGain = $state<number | null>(null);
  muted = $state(false);
  loop = $state<LoopMode>("off");
  log = $state<string[]>([]);
  manifest = $state<ShareManifest | null>(null);
  saved = $state<SaveStatus | null>(null);
  offline = $state(false); // opened from the copy kept on this device, without a connection
  saveWhileListening = $state(readSavePref());

  // Level meters: each one on screen has its own running maximum of the sample peaks and true peaks (left, right).
  // Not reactive; a meter reads its own every frame and zeroes it.
  private meters = new Set<MeterPeaks>();
  /** Peaks of the playing audio (linear, before the volume control), kept up to date until `stop()`. The reader zeroes them after each look. */
  watchPeaks(): { peaks: MeterPeaks; stop(): void } {
    const peaks: MeterPeaks = { sample: [0, 0], truePeak: [0, 0] };
    this.meters.add(peaks);
    return { peaks, stop: () => { this.meters.delete(peaks); } };
  }

  readonly engine: Engine;

  constructor() {
    // Lock-screen controls go through a silent shadow media element that has
    // to stay in front of the engine's AudioContexts. See media-session.ts.
    installMediaSession({
      play: () => this.play(), pause: () => this.pause(), previous: () => this.previous(), next: () => this.next(),
      seekTo: (sec) => this.seek(sec * this.rate),
      log: (m) => this.addLog(m),
    });
    this.engine = new Engine({
      onTrack: (t) => { this.tracks[t.id] = { ...t }; this.slots = this.engine.slots.map((s) => ({ rate: s.rate, ids: s.versions.map((v) => v.id) })); },
      onPosition: (ev) => {
        const trackChanged = ev.id !== this.currentId;
        const playingChanged = ev.playing !== this.playing;
        this.currentId = ev.id; this.frame = ev.frame; this.bufferedFrames = ev.queuedFrames; this.underruns = ev.underruns; this.playing = ev.playing;
        this.headSlot = this.engine.headSlot; this.actualGain = this.engine.actualGain;
        for (const m of this.meters) for (let c = 0; c < 2; c++) {
          if (ev.peak[c] > m.sample[c]) m.sample[c] = ev.peak[c];
          if (ev.truePeak[c] > m.truePeak[c]) m.truePeak[c] = ev.truePeak[c];
        }
        if (trackChanged) this.announce();
        if (playingChanged) mediaPlaying(ev.playing);
        if (ev.playing) this.reportPlay(playingChanged);
        setPosition(this.frame / this.rate, this.duration / this.rate);
      },
      onLog: (m) => this.addLog(m),
      // No more position events after this, so the shadow element has to be told directly.
      onPlaylistEnd: () => { this.playing = false; this.frame = this.duration; this.bufferedFrames = 0; mediaPlaying(false); },
      onContext: (ctx) => { this.contextRate = ctx.sampleRate; },
      // A context that starts running jumps in front of the shadow element for lock-screen commands.
      onContextState: (ctx) => { if (ctx.state === "running") reclaimRemoteControls(`a ${ctx.sampleRate} Hz context started`); },
      onSaveStatus: (s) => { this.saved = s; },
    });
    if (!this.saveWhileListening) this.engine.setSaveWhileListening(false);
    // ?ctxrate=48000 forces the device-rate path (what iOS does) for testing the resampler anywhere.
    const forced = Number(new URLSearchParams(location.search).get("ctxrate"));
    if (forced > 0) this.engine.forceContextRate = forced;
  }

  private addLog(m: string) { this.log = [...this.log.slice(-199), `${(performance.now() / 1000).toFixed(3).padStart(8)}  ${m}`]; } // seconds since the page loaded

  get current(): TrackState | null { return this.currentId === null ? null : this.tracks[this.currentId] ?? null; }
  get currentSlot(): Slot | null { return this.slots[this.headSlot] ?? null; }
  get rate(): number { return this.current?.info?.sampleRate ?? this.contextRate ?? 48000; }
  get duration(): number { return this.current?.info?.totalSamples ?? 0; }
  /** The playing version's name when it's worth saying: there are several, or it's more than "v1" (Rough, a label). */
  get versionTag(): string | null {
    const meta = this.current?.meta;
    if (!meta) return null;
    const name = versionName(meta);
    return (this.currentSlot?.ids.length ?? 1) > 1 || name !== "v1" ? name : null;
  }
  get versionId(): string | null { return this.current?.meta?.versionId ?? null; }

  /** The album's artwork (page header, lock screen), or null. Not available offline. */
  artworkUrl = $state<string | null>(null);
  /** Album title and artist for the lock screen in the admin preview (there's no manifest). */
  private adminAlbum: { title: string; artist: string | null } | null = null;
  /** The album's title and artist, from the share manifest or the admin preview. */
  get albumInfo(): { title: string; artist: string | null } | null {
    const a = this.manifest?.album;
    return a ? { title: a.title, artist: a.artist } : this.adminAlbum;
  }

  // ---- plays, for the admin's Activity view ----
  // The server can't tell a play from its requests (every version of a track loads at once, and the
  // next track is saved ahead), so a share page says when one starts. A listen is one track from its
  // start or from moving to it; each version heard in it is reported once, the first as the play and
  // any switched to after it (A/B) as `switched`. The admin preview has no share and reports nothing.
  private share: { token: string; unlock?: string } | null = null;
  private listen: { slot: number; heard: Set<string> } | null = null;
  private reportPlay(started: boolean) {
    const vid = this.versionId;
    if (!this.share || this.offline || !vid) return;
    if (!this.listen || this.listen.slot !== this.headSlot || (started && this.frame < this.rate)) this.listen = { slot: this.headSlot, heard: new Set() };
    if (this.listen.heard.has(vid)) return;
    const switched = this.listen.heard.size > 0;
    this.listen.heard.add(vid);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.share.unlock) headers["x-playerr-unlock"] = this.share.unlock;
    void fetch(`${shareBase(this.share.token)}/play`, { method: "POST", headers, body: JSON.stringify({ version_id: vid, switched }) }).catch(() => {});
  }

  async load(token: string, unlock?: string) { // artwork needs no unlock: it's what the link's preview shows anyway
    this.share = { token, unlock }; this.listen = null;
    this.manifest = await this.engine.loadShare(shareBase(token), unlock);
    this.offline = this.engine.openedOffline;
    const album = this.manifest?.album;
    this.artworkUrl = null;
    if (album?.has_artwork) {
      if (!this.offline) {
        const url = `${shareBase(token)}/artwork`;
        this.artworkUrl = url;
        // Keep a copy on the device: a kept album shows its artwork offline too (Home prunes the rest).
        void (async () => {
          try { const cache = await audioCache(); const r = await fetch(url); if (cache && r.ok) await cache.putArtwork(album.id, await r.blob()); } catch {}
        })();
      } else {
        const blob = await (await audioCache())?.artwork(album.id).catch(() => null);
        if (blob) this.artworkUrl = URL.createObjectURL(blob);
      }
    }
    return this.manifest;
  }

  /** Admin preview: every track of an album, newest version primary, streamed from the admin audio route. */
  async loadAdminAlbum(album: AlbumDetail) {
    const token = adminToken.get();
    const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
    const url = (id: string) => `${API_BASE}/api/audio/${id}`;
    // Same saved-audio store as share links: a version saved on this device by
    // any link plays from here too, and what plays here is saved for them.
    this.artworkUrl = admin.artworkUrl(album);
    this.adminAlbum = { title: album.title, artist: album.artist };
    const all = album.tracks.flatMap((t) => t.versions).filter((v) => v.flac_bytes > 0);
    const saving = await this.engine.saveAs(`admin:${album.id}`, all.map((v) => ({ id: v.id, size: v.flac_bytes, url: url(v.id), headers })));
    for (const t of album.tracks) {
      if (!t.versions.length) continue;
      const newestFirst = [...t.versions].sort((a, b) => b.version_number - a.version_number);
      const tags = versionTags(t.versions);
      const entry = (v: (typeof t.versions)[number]) => ({
        name: `${t.title} · ${tags.get(v.id)}`,
        source: { kind: "url" as const, url: url(v.id), headers, ...(saving && v.flac_bytes > 0 ? { saved: { id: v.id, size: v.flac_bytes } } : {}) },
        meta: {
          title: t.title, trackId: t.id, versionId: v.id, versionNumber: v.version_number, tag: tags.get(v.id), label: v.label,
          integratedLufs: v.integrated_lufs, loudnessRange: v.loudness_range, truePeakDbtp: v.true_peak_dbtp, samplePeakDbfs: v.sample_peak_dbfs,
          comments: { total: 0, open: 0 }, downloadUrl: null, peaks: v.peaks,
        } satisfies TrackMeta,
      });
      const [primary, ...older] = newestFirst;
      const [id] = await this.engine.addSources([entry(primary!)], null);
      if (older.length && id !== undefined) await this.engine.addSources(older.map(entry), id);
    }
  }

  /** Forget everything loaded (admin preview rebuild). */
  reset() {
    this.engine.reset();
    this.tracks = {}; this.slots = []; this.currentId = null; this.headSlot = -1; this.playing = false; this.frame = 0; this.bufferedFrames = 0;
  }

  /** Stop playback and release the engine; call when the page that owns this player unmounts. */
  destroy() {
    this.engine.destroy();
    this.playing = false;
    mediaPlaying(false);
  }

  /** Play a specific version by its server id (admin preview). */
  async playVersion(versionId: string) {
    const t = Object.values(this.tracks).find((x) => x.meta?.versionId === versionId);
    if (!t) return;
    await this.selectVersion(t.id);
    this.play();
  }

  /** Keyboard shortcuts of a player page: space, ← → seek 5 s (shift 30 s), m mute, 1–9 a version of the playing track. */
  handleKey(e: KeyboardEvent) {
    const tag = (e.target as HTMLElement).tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    if (e.code === "Space") { e.preventDefault(); this.toggle(); }
    else if (e.key === "ArrowLeft") this.seekBy(e.shiftKey ? -30 : -5);
    else if (e.key === "ArrowRight") this.seekBy(e.shiftKey ? 30 : 5);
    else if (e.key === "m") this.toggleMute();
    else if (/^[1-9]$/.test(e.key)) {
      // Number keys pick a version of the playing track, in version order.
      const ids = this.currentSlot?.ids ?? [];
      const sorted = ids.map((id) => this.tracks[id]).filter(Boolean).sort((a, b) => (a.meta?.versionNumber ?? 0) - (b.meta?.versionNumber ?? 0));
      const pick = sorted[Number(e.key) - 1];
      if (pick) this.switchTo(pick.id);
    }
  }

  cycleLoop() {
    const next: Record<LoopMode, LoopMode> = { off: "album", album: "track", track: "off" };
    this.loop = next[this.loop];
    this.engine.setLoop(this.loop);
  }

  /** Lock-screen metadata for the current track. */
  private announce() {
    const t = this.current;
    if (!t) return;
    const tag = this.versionTag;
    const title = t.meta ? (tag ? `${t.meta.title} (${tag})` : t.meta.title) : t.name;
    const album = this.manifest?.album ?? this.adminAlbum;
    setNowPlaying({ title, artist: album?.artist ?? null, album: album?.title ?? null, artwork: this.artworkUrl });
    if (t.info) setShadowDuration(t.info.totalSamples / t.info.sampleRate);
  }

  play() {
    // Engine first: the media session that starts last gets the lock-screen commands, and it has to be the shadow element.
    const started = this.engine.play();
    mediaPlaying(true);
    this.announce();
    void started.then(() => reclaimRemoteControls("play"));
  }
  pause() { this.engine.pause(); mediaPlaying(false); }
  toggle() { this.playing ? this.pause() : this.play(); }
  next() { this.engine.skip(); }
  previous() { void this.engine.previous(this.frame, this.rate); }
  jumpTo(slotIndex: number) { return this.engine.jumpTo(slotIndex); }
  seek(frame: number) { this.engine.seek(Math.max(0, Math.min(Math.floor(frame), Math.max(0, this.duration - 1)))); }
  seekBy(seconds: number) { this.seek(this.frame + seconds * this.rate); }
  switchTo(id: number) { this.engine.switchTo(id); }

  /** Make a version audible: switch within the current slot, or jump to its slot first. */
  async selectVersion(id: number) {
    const slotIndex = this.slots.findIndex((s) => s.ids.includes(id));
    if (slotIndex < 0) return;
    if (slotIndex !== this.headSlot) await this.jumpTo(slotIndex);
    if (this.currentId !== id) this.switchTo(id);
  }

  setSaveWhileListening(on: boolean) {
    this.saveWhileListening = on;
    try { localStorage.setItem(SAVE_PREF, on ? "on" : "off"); } catch {}
    this.engine.setSaveWhileListening(on);
  }
  keepOnDevice(keep: boolean) {
    // Ask the browser not to clear kept audio when storage runs low. It may decline; keeping still works.
    if (keep) void navigator.storage?.persist?.().catch(() => false);
    this.engine.keepOnDevice(keep);
  }

  setGain(db: number) { this.gainDb = db; this.muted = false; this.engine.setGainDb(db); }
  toggleMute() { this.muted = !this.muted; this.engine.setGainDb(this.muted ? -Infinity : this.gainDb); }
}
