// Main-thread facade. The playlist is a list of slots (one or more versions of
// a piece, all at one sample rate). Consecutive same-rate slots form a
// segment, and each segment plays through its own Output: an AudioContext at
// that rate, a worklet node, and a MessagePort to the decoder worker. When
// the current segment reaches its last slot, the next segment's Output is
// built early and its worklet buffers ahead, so the rate boundary costs one
// context swap rather than a cold start. Same-rate boundaries stay gapless
// inside a single worklet as before.

import workletUrl from "./player.worklet.ts?worker&url";
import { parseStreamInfo } from "./streaminfo.ts";
import { openByteSource, type TrackSource } from "./sources.ts";
import { audioCache, shareKey } from "./audio-cache.ts";
import type { SaveStatus, StreamInfo, WorkerCommand, WorkerEvent, WorkletCommand, WorkletEvent } from "./messages.ts";

/** A track position as m:ss.mmm, for the log. */
const clock = (frame: number, rate: number) => {
  const s = frame / rate;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(3).padStart(6, "0")}`;
};

/**
 * Names for a track's versions: roughs are "Rough" ("Rough 1", "Rough 2" when there are
 * several), and the rest count v1, v2… in version order without them, so a track can
 * start with a rough and go straight on to v1.
 */
export function versionTags(versions: { id: string; version_number: number; rough?: number | boolean | null }[]): Map<string, string> {
  const sorted = [...versions].sort((a, b) => a.version_number - b.version_number);
  const roughs = sorted.filter((v) => v.rough).length;
  const tags = new Map<string, string>();
  let r = 0, n = 0;
  for (const v of sorted) tags.set(v.id, v.rough ? (roughs > 1 ? `Rough ${++r}` : "Rough") : `v${++n}`);
  return tags;
}

/** Presentation data from a share manifest, when the track came from one. */
export interface TrackMeta {
  title: string;
  /** The track (song) this version belongs to, for per-track state such as approval. */
  trackId?: string;
  versionId: string;
  versionNumber: number;
  /** What players call it: "Rough" (or "Rough 2"), else "v1", "v2" numbered without the roughs. */
  tag?: string;
  label: string | null;
  integratedLufs: number | null;
  loudnessRange: number | null;
  truePeakDbtp: number | null;
  samplePeakDbfs: number | null;
  comments: { total: number; open: number };
  downloadUrl: string | null;
  /** Waveform overview from ingest: base64 of 1024 peak levels (0–255), or null. */
  peaks?: string | null;
}

export interface TrackState {
  id: number;
  name: string;
  source: TrackSource;
  meta: TrackMeta | null;
  info: StreamInfo | null;
  seekPoints: number;
  versionOf: number | null;
  framesDecoded: number;
  md5Note?: string;
  md5Match?: boolean | null;
  error?: string;
}

interface Slot {
  rate: number;
  versions: TrackState[];
}

interface Output {
  portId: number;
  ctx: AudioContext;
  node: AudioWorkletNode;
  gain: GainNode;
  rate: number;
  start: number; // playlist index of the first slot in this output
  end: number; // exclusive
  head: number; // playlist index of the slot at the worklet's head
  live: boolean; // worklet → gain → destination wired up; only while playing (see wire())
}

export interface ShareVersion {
  id: string; version_number: number; rough?: number | boolean; label: string | null; sample_rate: number; bit_depth: number; channels: number; duration_samples: number; flac_bytes: number;
  integrated_lufs: number | null; loudness_range: number | null; true_peak_dbtp: number | null; sample_peak_dbfs: number | null;
  comments: { total: number; open: number };
  peaks?: string | null;
}
export interface ShareManifest {
  share: { id: string; scope: "album" | "track"; label: string | null; allow_download: boolean; download_format: "original" | "flac" | "both"; expires_at: string | null;
    /** A collaborator's private link: can't approve; may add deliverables links. */
    collaborator?: { name: string | null; email: string; can_add_links: boolean } | null };
  /** On a collaborator's link: their own deliverables links, whatever the approvals. */
  my_links?: CollaboratorLink[];
  album: { id: string; slug: string; title: string; artist: string | null; has_artwork: boolean; deliverables_url?: string | null;
    /** The deliverables button's name; null: "Deliverables". */
    deliverables_label?: string | null;
    approval?: { approved_at: string | null; approved_by: string | null } | null; can_approve?: boolean;
    /** Downloads allowed but no deliverables link yet: the page offers to email the client when there is one. */
    deliverables_pending?: boolean;
    /** A single: approving its track approves the album. */
    single?: boolean;
    /** Collaborators' deliverables links for the album, once it's approved. */
    links?: SharedLink[] } | null;
  /** The client may approve (or take back) single tracks: until the album is approved. */
  can_approve_tracks?: boolean;
  tracks: { id: string; position: number; title: string; versions: ShareVersion[]; approval?: TrackApproval | null;
    /** The track's own deliverables (not on a single), once the track is approved on a link that allows downloads. */
    deliverables_url?: string | null; deliverables_label?: string | null;
    /** Approved, no link of its own yet, album deliverables not open: the card offers "email me". */
    deliverables_pending?: boolean;
    /** Collaborators' deliverables links for this track, once it's approved. */
    links?: SharedLink[] }[];
}
/** A collaborator's deliverables link as clients see it; `by` is the collaborator's name, if set. */
export interface SharedLink { id: string; label: string; url: string; by: string | null }
/** A collaborator's own link, on their private page; `track_id` null is the whole album. */
export interface CollaboratorLink { id: string; track_id: string | null; label: string; url: string }
/** A track approved at one version; unlocks the track's own deliverables link, if it has one (the album's need the album approved). */
export interface TrackApproval { version_id: string | null; approved_at: string; approved_by: string | null }

export type LoopMode = "off" | "album" | "track";

export interface EngineEvents {
  onTrack(t: TrackState): void;
  /** The last slot finished and no output remains. Position events stop here. */
  onPlaylistEnd?(): void;
  onPosition(ev: Extract<WorkletEvent, { type: "position" }>): void;
  onLog(message: string): void;
  onContext(ctx: AudioContext): void;
  /** Any output's context changed state (running, suspended, interrupted, closed), including one built ahead. */
  onContextState?(ctx: AudioContext): void;
  /** What the open share link has saved on this device. */
  onSaveStatus?(status: SaveStatus): void;
}

const timeout = (ms: number) => new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), ms));

/**
 * The URL to load the worklet from. In a build, a blob: URL of its code as
 * fetched by the page: the page's requests go through the service worker, so
 * this works offline, whereas Safari loads a worklet's own URL straight from
 * the network (WebKit gives worklets no service worker). In dev the worklet
 * imports other modules, which a blob: URL can't resolve, so it loads as is.
 */
let workletModule: Promise<string> | undefined;
function workletModuleUrl(): Promise<string> {
  if (!import.meta.env.PROD) return Promise.resolve(workletUrl);
  return (workletModule ??= fetch(workletUrl)
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`worklet request failed (${r.status})`))))
    .then((code) => URL.createObjectURL(new Blob([code], { type: "text/javascript" })))
    .catch(() => workletUrl));
}

export class Engine {
  /**
   * Closing an AudioContext releases the output device asynchronously; a new
   * context opened before that finishes can fail with a renderer error
   * (seen when the app navigates away from and back to a player). Every
   * context creation waits for the last close.
   */
  private static lastClose: Promise<unknown> = Promise.resolve();
  private static closeContext(ctx: AudioContext) {
    if (ctx.state === "closed") return;
    Engine.lastClose = Engine.lastClose.then(() => ctx.close()).catch(() => undefined);
  }

  private worker: Worker;
  private nextId = 1;
  private nextPortId = 1;
  private seekStartedAt = 0;
  private switchStartedAt = 0;
  private boundaryStartedAt = 0;
  private events: EngineEvents;
  private playlist: Slot[] = [];
  private current: Output | null = null;
  private pending: Output | null = null;
  private building: Promise<void> | null = null;
  private wantPlaying = false;
  private saveKey: string | null = null; // the open share link, when audio can be saved for it
  private saveWhileListening = true;
  private savedWants = "";
  private gainDb = 0; // -Infinity = mute
  private loopMode: LoopMode = "off";
  /** Debug: force every context to this rate (reproduces phones that cannot run at the file rate). */
  forceContextRate: number | null = null;
  /**
   * Set once a device shows it cannot follow the file rate (iOS). From then
   * on one context carries the whole playlist and the worklet resamples per
   * track: no rebuilds at rate boundaries, which iOS would leave suspended.
   */
  private fixedRate: number | null = null;
  /** A context kept alive across rebuilds so playback never needs a fresh one (iOS only starts contexts created by a tap). */
  private spareCtx: AudioContext | null = null;
  /** Active track at the head of the current output, from position events. */
  currentId: number | null = null;
  /** Whether the worklet is consuming audio, from position events. */
  playing = false;
  /** The open share came from the copy kept on this device, because the network couldn't be reached. */
  openedOffline = false;
  readonly tracks = new Map<number, TrackState>();

  constructor(events: EngineEvents) {
    this.events = events;
    this.worker = new Worker(new URL("./decoder.worker.ts", import.meta.url), { type: "module" });
    this.worker.onmessage = (e: MessageEvent<WorkerEvent>) => this.onWorker(e.data);
    this.worker.onerror = (e) => events.onLog(`worker error: ${e.message}`);
  }

  get context() { return this.current?.ctx ?? null; }

  // ---- gain ---------------------------------------------------------------

  static dbToLinear(db: number): number { return db === -Infinity ? 0 : 10 ** (db / 20); }
  static linearToDb(lin: number): number { return lin <= 0 ? -Infinity : 20 * Math.log10(lin); }

  /** Requested gain in dB. */
  get gainDbValue() { return this.gainDb; }

  /** What the gain stage is actually applying right now (ramps take ~20 ms). */
  get actualGain(): number | null { return this.current ? this.current.gain.gain.value : null; }

  /**
   * Set output gain. Linear ramps (not setTargetAtTime) so the value lands
   * exactly: at 0 dB the multiplier is exactly 1.0 and the stage is
   * bit-transparent; an exponential approach would never quite get there.
   */
  setGainDb(db: number) {
    this.gainDb = db;
    const lin = Engine.dbToLinear(db);
    for (const out of [this.current, this.pending]) {
      if (!out) continue;
      const g = out.gain.gain, now = out.ctx.currentTime;
      g.cancelScheduledValues(now);
      // An unwired gain node isn't rendered, so a ramp wouldn't advance and the badge would read the old value.
      if (!out.live) { g.value = lin; continue; }
      g.setValueAtTime(g.value, now);
      g.linearRampToValueAtTime(lin, now + 0.02);
    }
  }

  // ---- playlist -----------------------------------------------------------

  /** Add local files as playlist entries, or as alternate versions of an existing track. */
  addFiles(files: File[], versionOf: number | null = null): Promise<number[]> {
    return this.addSources(files.map((file) => ({ name: file.name, source: { kind: "file", file } as TrackSource })), versionOf);
  }

  /**
   * Load a share: every track becomes a slot whose primary is the newest
   * version, with older versions attached as alternates for A/B.
   */
  async loadShare(shareUrl: string, unlock?: string) {
    const base = shareUrl.replace(/\/+$/, "");
    const headers: Record<string, string> = unlock ? { "x-playerr-unlock": unlock } : {};
    const key = await shareKey(base.slice(base.lastIndexOf("/") + 1));
    const record = key ? await (await audioCache())?.share(key) : null;
    const kept = record?.kept && record.manifest ? record.manifest as ShareManifest : null;
    let manifest: ShareManifest;
    try {
      const request = fetch(`${base}/manifest`, { headers });
      // With a kept copy to fall back on, a connection that isn't getting through isn't waited on for long.
      const res = await (kept ? Promise.race([request, timeout(8000)]) : request);
      const body = await res.json() as ShareManifest & { error?: string; needs_password?: boolean };
      // A link that stopped working takes what it saved on this device with it.
      if (key && (res.status === 404 || res.status === 410)) this.worker.postMessage({ type: "save-forget", key } satisfies WorkerCommand);
      if (!res.ok || body.error) {
        // Carry the status through so a page can show a password gate instead of a generic failure.
        throw Object.assign(new Error(body.error ?? `share request failed (${res.status})`), { status: res.status, needsPassword: !!body.needs_password || res.status === 401 });
      }
      manifest = body;
    } catch (err) {
      if ((err as { status?: number }).status !== undefined) throw err; // the server answered
      // No connection: an album kept on this device opens from its saved copy.
      if (!kept) throw new Error("Can't reach Playerr. Check your internet connection and try again.");
      manifest = kept;
      this.openedOffline = true;
    }
    const offline = this.openedOffline;
    this.events.onLog(`share "${manifest.share.label ?? manifest.share.id}": ${manifest.album?.title ?? "(no album)"}: ${manifest.tracks.length} track(s), downloads ${manifest.share.allow_download ? manifest.share.download_format : "off"}${offline ? " (offline: opened from the copy kept on this device)" : ""}`);
    const audioUrl = (v: ShareVersion) => `${base}/audio/${v.id}`;
    if (key) {
      this.saveKey = key;
      const versions = manifest.tracks.flatMap((t) => t.versions.map((v) => ({ id: v.id, size: v.flac_bytes, url: audioUrl(v), headers })));
      const path = new URL(base, location.href).pathname;
      this.worker.postMessage({ type: "save-share", key, path, manifest, versions } satisfies WorkerCommand);
    }
    for (const t of manifest.tracks) {
      if (!t.versions.length) continue;
      const newestFirst = [...t.versions].sort((a, b) => b.version_number - a.version_number);
      const tags = versionTags(t.versions);
      const entry = (v: ShareVersion) => ({
        name: `${t.title} · v${v.version_number}${v.label ? ` ${v.label}` : ""}`,
        source: { kind: "url", url: audioUrl(v), headers, ...(key && v.flac_bytes ? { saved: { id: v.id, size: v.flac_bytes } } : {}) } as TrackSource,
        meta: {
          title: t.title, trackId: t.id, versionId: v.id, versionNumber: v.version_number, tag: tags.get(v.id), label: v.label,
          integratedLufs: v.integrated_lufs, loudnessRange: v.loudness_range, truePeakDbtp: v.true_peak_dbtp, samplePeakDbfs: v.sample_peak_dbfs,
          comments: v.comments, downloadUrl: manifest.share.allow_download && !offline ? `${base}/download/${v.id}` : null,
          peaks: v.peaks ?? null,
        } satisfies TrackMeta,
      });
      const [primary, ...older] = newestFirst;
      const [id] = await this.addSources([entry(primary!)], null);
      if (older.length && id !== undefined) await this.addSources(older.map(entry), id);
    }
    return manifest;
  }

  /**
   * Save audio for something other than a share link (the admin preview of an
   * album): `name` becomes its record in the saved-audio store, so it shares
   * chunks with any link to the same versions and follows the same rules
   * (the playing track and the next while listening, cleared after
   * TEMPORARY_DAYS unplayed). Sources opt in with `saved` on their TrackSource.
   * Returns false where nothing can be saved (no Cache Storage or crypto.subtle).
   */
  async saveAs(name: string, versions: { id: string; size: number; url: string; headers: Record<string, string> }[]): Promise<boolean> {
    const key = await shareKey(name);
    if (!key || !(await audioCache())) return false;
    this.saveKey = key;
    this.savedWants = "";
    // No manifest: the record can't open anything offline, so the start page doesn't list it.
    this.worker.postMessage({ type: "save-share", key, path: location.pathname, manifest: null, versions } satisfies WorkerCommand);
    return true;
  }

  async addSources(items: { name: string; source: TrackSource; meta?: TrackMeta }[], versionOf: number | null): Promise<number[]> {
    const ids: number[] = [];
    for (const item of items) {
      const id = this.nextId++;
      ids.push(id);
      const t: TrackState = { id, name: item.name, source: item.source, meta: item.meta ?? null, info: null, seekPoints: 0, versionOf, framesDecoded: 0 };
      this.tracks.set(id, t);
      try {
        // STREAMINFO is read here first so the context can be created at the
        // file's rate before the worker and worklet are wired together.
        const bs = await openByteSource(item.source);
        t.info = parseStreamInfo(await bs.read(0, Math.min(bs.size, 64 * 1024)));
        if (versionOf !== null) {
          const slotIndex = this.playlist.findIndex((s) => s.versions.some((v) => v.id === versionOf));
          if (slotIndex < 0) throw new Error(`track ${versionOf} is not in the playlist`);
          const slot = this.playlist[slotIndex]!;
          if (slot.rate !== t.info.sampleRate) throw new Error(`version is ${t.info.sampleRate} Hz but the track is ${slot.rate} Hz; versions must share a rate`);
          slot.versions.push(t);
          const out = this.outputFor(slotIndex);
          if (out) this.openIn(out, t, versionOf);
        } else {
          this.playlist.push({ rate: t.info.sampleRate, versions: [t] });
          const slotIndex = this.playlist.length - 1;
          // Extend an existing output if this slot continues its segment.
          const tail = this.pending ?? this.current;
          if (tail && tail.end === slotIndex && (tail.rate === t.info.sampleRate || this.fixedRate !== null)) {
            tail.end = slotIndex + 1;
            this.openIn(tail, t, null);
          } else if (!this.current) {
            await this.ensureCurrent();
          }
        }
      } catch (err) {
        t.error = (err as Error).message;
        this.events.onLog(`${t.name}: ${t.error}`);
      }
      this.events.onTrack(t);
    }
    void this.maybePrebuild();
    return ids;
  }

  private outputFor(slotIndex: number): Output | null {
    for (const o of [this.current, this.pending]) if (o && slotIndex >= o.start && slotIndex < o.end) return o;
    return null;
  }

  /** Length of the same-rate run starting at `from`; the whole playlist on a fixed-rate device. */
  private segmentEnd(from: number): number {
    if (this.fixedRate !== null) return this.playlist.length;
    const rate = this.playlist[from].rate;
    let end = from;
    while (end < this.playlist.length && this.playlist[end].rate === rate) end++;
    return end;
  }

  // ---- outputs ------------------------------------------------------------

  private async ensureCurrent() {
    if (this.current || this.playlist.length === 0) return;
    this.current = await this.buildOutput(0);
    this.events.onContext(this.current.ctx);
  }

  /** Build the Output for the segment starting at playlist index `start`. */
  private async buildOutput(start: number): Promise<Output> {
    const rate = this.playlist[start].rate;
    const wanted = this.fixedRate ?? this.forceContextRate ?? rate;
    let ctx: AudioContext;
    let created = false;
    if (this.spareCtx && this.spareCtx.sampleRate === wanted && this.spareCtx.state !== "closed") {
      ctx = this.spareCtx; // reuse: already unlocked by the user's earlier tap
      this.spareCtx = null;
    } else {
      created = true;
      await Engine.lastClose;
      try {
        ctx = new AudioContext({ sampleRate: wanted, latencyHint: "playback" });
      } catch (err) {
        // iOS and some devices refuse rates they can't run. Fall back to the
        // device rate; the worklet resamples (windowed sinc) and the UI shows it.
        this.events.onLog(`device refused a ${wanted} Hz context (${(err as Error).message}); using the device rate`);
        ctx = new AudioContext({ latencyHint: "playback" });
      }
      await ctx.audioWorklet.addModule(await workletModuleUrl());
    }
    if (ctx.sampleRate !== rate && this.fixedRate === null) {
      this.fixedRate = ctx.sampleRate;
      this.events.onLog(`device output is fixed at ${ctx.sampleRate} Hz: one context for the whole playlist, resampling per track`);
    }
    const end = this.segmentEnd(start);
    const node = new AudioWorkletNode(ctx, "playerr-processor", { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
    const gain = new GainNode(ctx, { gain: Engine.dbToLinear(this.gainDb) });
    const portId = this.nextPortId++;
    const out: Output = { portId, ctx, node, gain, rate, start, end, head: start, live: false };
    node.port.onmessage = (e: MessageEvent<WorkletEvent>) => this.onWorklet(out, e.data);
    node.onprocessorerror = (e) => this.events.onLog(`worklet processor error: ${(e as ErrorEvent).message ?? "unknown"}`);
    ctx.onstatechange = () => { this.events.onLog(`context ${portId} state: ${ctx.state}`); this.events.onContextState?.(ctx); };
    // A context created inside a user activation starts running on its own, possibly before the handler above existed.
    if (created && ctx.state === "running") this.events.onContextState?.(ctx);
    if (this.loopMode === "track") node.port.postMessage({ type: "loop", track: true } satisfies WorkletCommand);
    const channel = new MessageChannel();
    node.port.postMessage({ type: "source", port: channel.port1 } satisfies WorkletCommand, [channel.port1]);
    this.worker.postMessage({ type: "attach", portId, port: channel.port2 } satisfies WorkerCommand, [channel.port2]);
    for (let i = start; i < end; i++) {
      const [first, ...rest] = this.playlist[i].versions;
      this.openIn(out, first, null);
      for (const v of rest) this.openIn(out, v, first.id);
    }
    if (ctx.sampleRate !== rate) this.events.onLog(`context runs at ${ctx.sampleRate} Hz for ${rate} Hz audio; the worklet resamples`);
    this.events.onLog(`output ${portId}: context at ${ctx.sampleRate} Hz for slots ${start + 1}–${end} (${end - start} slot${end - start === 1 ? "" : "s"})`);
    return out;
  }

  /** Open a track's decoder session on an output's port and add it to that worklet. */
  private openIn(out: Output, t: TrackState, versionOf: number | null) {
    if (!t.info) return;
    this.worker.postMessage({ type: "open", id: t.id, source: t.source, portId: out.portId } satisfies WorkerCommand);
    out.node.port.postMessage({ type: "add", id: t.id, channels: t.info.channels, totalFrames: t.info.totalSamples, rate: t.info.sampleRate, versionOf: versionOf ?? undefined } satisfies WorkletCommand);
  }

  /** Pre-build the next segment's output once the current one is on its last slot. */
  private async maybePrebuild() {
    const cur = this.current;
    if (!cur || this.pending || this.building) return;
    if (cur.head !== cur.end - 1 || cur.end >= this.playlist.length) return;
    this.building = (async () => {
      const out = await this.buildOutput(cur.end);
      // The current output may have ended while we were building.
      if (this.current === cur) this.pending = out;
      else { this.current = out; this.events.onContext(out.ctx); if (this.wantPlaying) await this.startOutput(out); }
    })().finally(() => { this.building = null; });
    await this.building;
  }

  private async startOutput(out: Output) {
    // iOS: without a playback-type audio session the ring/silent switch mutes Web Audio.
    const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
    if (session) { try { session.type = "playback"; } catch { /* older iOS */ } }
    this.wire(out, true);
    if (out.ctx.state !== "running") await out.ctx.resume();
    out.node.port.postMessage({ type: "play" } satisfies WorkletCommand);
  }

  /**
   * Connect an output to the speakers only while it plays. With a playback
   * audio session, WebKit lets any AudioContext whose destination has an
   * input take the lock-screen controls, and an AudioContext ignores next,
   * previous and seek. An unwired worklet node is still rendered (automatic
   * pull), so positions, seeks and buffering carry on while paused.
   */
  private wire(out: Output, live: boolean) {
    if (out.live === live) return;
    if (live) out.node.connect(out.gain).connect(out.ctx.destination);
    else { out.node.disconnect(); out.gain.disconnect(); }
    out.live = live;
  }

  private teardown(out: Output) {
    for (let i = out.start; i < out.end; i++) {
      for (const v of this.playlist[i].versions) this.worker.postMessage({ type: "close", id: v.id } satisfies WorkerCommand);
    }
    this.worker.postMessage({ type: "detach", portId: out.portId } satisfies WorkerCommand);
    this.wire(out, false);
    out.node.port.close();
    if (this.spareCtx && this.spareCtx !== out.ctx) Engine.closeContext(this.spareCtx);
    this.spareCtx = out.ctx; // kept for the next output; closed on reset()
  }

  /** The current output's worklet ran out of slots. */
  private async onSegmentEnd(out: Output) {
    if (out !== this.current) return;
    this.boundaryStartedAt = performance.now();
    const oldRate = out.rate;
    this.teardown(out);
    this.current = null;
    if (this.building) await this.building; // maybePrebuild will promote it
    if (this.pending) { this.current = this.pending; this.pending = null; }
    else if (out.end < this.playlist.length) this.current = await this.buildOutput(out.end);
    else if (this.loopMode === "album" && this.playlist.length) { this.events.onLog("album loop: starting over"); this.current = await this.buildOutput(0); }
    if (!this.current) { this.wantPlaying = false; this.playing = false; this.updateSaveWants(); this.events.onLog("playlist finished"); this.events.onPlaylistEnd?.(); return; }
    this.events.onContext(this.current.ctx);
    if (this.wantPlaying) await this.startOutput(this.current);
    const ms = (performance.now() - this.boundaryStartedAt).toFixed(1);
    this.events.onLog(`rate boundary ${oldRate} → ${this.current.rate} Hz: swapped context in ${ms} ms (that span is silence)`);
    void this.maybePrebuild();
  }

  /** Drop every track and output. Used when the admin playlist is rebuilt after an upload. */
  reset() {
    for (const out of [this.current, this.pending]) if (out) this.teardown(out);
    if (this.spareCtx) { Engine.closeContext(this.spareCtx); this.spareCtx = null; }
    this.current = null;
    this.pending = null;
    this.playlist = [];
    this.tracks.clear();
    this.currentId = null;
    this.playing = false;
    this.wantPlaying = false;
  }

  /** Stop everything and release the decoder worker. The engine is unusable afterwards. */
  destroy() {
    this.reset();
    this.worker.terminate();
  }

  // ---- looping ------------------------------------------------------------

  get loop(): LoopMode { return this.loopMode; }

  /** off: stop at the end. album: start over from the first slot. track: restart the current slot. */
  setLoop(mode: LoopMode) {
    this.loopMode = mode;
    for (const out of [this.current, this.pending]) out?.node.port.postMessage({ type: "loop", track: mode === "track" } satisfies WorkletCommand);
  }

  // ---- playlist view ------------------------------------------------------

  /** Slots in order, each with its versions (index 0 is the primary). */
  get slots(): { rate: number; versions: TrackState[] }[] { return this.playlist.map((s) => ({ rate: s.rate, versions: s.versions })); }

  /** Playlist index of the slot at the current output's head, or -1. */
  get headSlot(): number { return this.current ? this.current.head : -1; }

  /**
   * Jump to a slot anywhere in the playlist. The current output is rebuilt
   * from that slot's segment; this is a deliberate track selection, so a few
   * tens of milliseconds of silence are acceptable. Within a slot, a jump to
   * the head is a seek to 0.
   */
  async jumpTo(slotIndex: number) {
    if (slotIndex < 0 || slotIndex >= this.playlist.length) return;
    if (this.current && this.current.head === slotIndex) { this.seek(0); return; }
    // Forward within the current output: skip inside the worklet. No rebuild,
    // and the next slot is usually buffered already.
    if (this.current && slotIndex > this.current.head && slotIndex < this.current.end) {
      this.current.node.port.postMessage({ type: "goto", slots: slotIndex - this.current.head } satisfies WorkletCommand);
      return;
    }
    if (this.building) await this.building;
    for (const out of [this.current, this.pending]) if (out) this.teardown(out);
    this.current = null;
    this.pending = null;
    this.current = await this.buildOutput(slotIndex);
    this.events.onContext(this.current.ctx);
    if (this.wantPlaying) await this.startOutput(this.current);
    this.updateSaveWants();
    void this.maybePrebuild();
  }

  // ---- saving audio on this device ------------------------------------------

  /** Save the playing track and the next on this device while listening (on unless switched off). Off deletes what it saved. */
  setSaveWhileListening(on: boolean) {
    this.saveWhileListening = on;
    if (!on) this.worker.postMessage({ type: "save-off" } satisfies WorkerCommand);
    this.updateSaveWants();
  }

  /** Keep every version of the open share link on this device, or stop keeping them. */
  keepOnDevice(keep: boolean) {
    if (this.saveKey) this.worker.postMessage({ type: "save-keep", key: this.saveKey, keep } satisfies WorkerCommand);
  }

  /** While playing, the versions to save: every version of the playing slot, then of the next. */
  private updateSaveWants() {
    if (!this.saveKey) return;
    const head = this.headSlot;
    const ids = this.saveWhileListening && this.wantPlaying && head >= 0
      ? [head, head + 1].flatMap((i) => this.playlist[i]?.versions ?? []).flatMap((t) => (t.meta ? [t.meta.versionId] : []))
      : [];
    if (ids.join() === this.savedWants) return;
    this.savedWants = ids.join();
    this.worker.postMessage({ type: "save-want", key: this.saveKey, versionIds: ids } satisfies WorkerCommand);
  }

  /** Previous track, or restart the current one if more than 3 s in. */
  async previous(positionFrame: number, rate: number) {
    const head = this.headSlot;
    if (head < 0) return;
    if (positionFrame > 3 * rate || head === 0) {
      // Already at the top of the first track, often still buffering after a jump: a seek would only discard that buffer.
      if (head === 0 && positionFrame < 0.5 * rate) return;
      this.seek(0);
      return;
    }
    await this.jumpTo(head - 1);
  }

  // ---- transport ----------------------------------------------------------

  async play() {
    this.wantPlaying = true;
    if (!this.current) await this.ensureCurrent();
    if (!this.current) return;
    await this.startOutput(this.current);
    this.updateSaveWants();
    void this.maybePrebuild();
  }
  pause() {
    this.wantPlaying = false;
    this.updateSaveWants();
    this.current?.node.port.postMessage({ type: "pause" } satisfies WorkletCommand);
  }
  skip() { this.current?.node.port.postMessage({ type: "next" } satisfies WorkletCommand); }

  /** Seek every version of the current slot to an absolute sample index. */
  seek(frame: number) {
    const id = this.currentId;
    if (id === null || !this.current) return;
    const t = this.tracks.get(id);
    if (!t?.info) return;
    frame = Math.max(0, Math.min(Math.floor(frame), t.info.totalSamples || frame));
    this.seekStartedAt = performance.now();
    this.current.node.port.postMessage({ type: "seek", frame } satisfies WorkletCommand);
  }

  /** Make a version audible at the current sample of its slot. */
  switchTo(id: number) {
    this.switchStartedAt = performance.now();
    this.current?.node.port.postMessage({ type: "switch", id } satisfies WorkletCommand);
  }

  // ---- events -------------------------------------------------------------

  private onWorker(ev: WorkerEvent) {
    if (ev.type === "save-status") { if (ev.key === this.saveKey) this.events.onSaveStatus?.(ev); return; }
    const t = this.tracks.get(ev.id);
    if (!t) { if (ev.type === "error" || ev.type === "log") this.events.onLog(`worker: ${ev.message}`); return; }
    switch (ev.type) {
      case "info":
        t.info = ev.info;
        t.seekPoints = ev.seekPoints;
        if (!ev.seekPoints) this.events.onLog(`${t.name}: no seek table; seeks will re-decode from the start`);
        break;
      case "progress":
        t.framesDecoded = ev.framesDecoded;
        break;
      case "seeked":
        this.events.onLog(
          ev.pointSample !== null
            ? `${t.name}: seek gen ${ev.gen}: target ${ev.target} via seek point at sample ${ev.pointSample} (byte ${ev.byteOffset}), skipping ${ev.skipped} samples`
            : `${t.name}: seek gen ${ev.gen}: target ${ev.target} with no seek point; re-decoding from start and skipping ${ev.skipped} samples`,
        );
        // Say so now rather than when the decode reaches the end: the MD5 can't be checked after a jump.
        if (!ev.sequential && t.md5Match === undefined) t.md5Note = "unverified: stream was seeked";
        break;
      case "done":
        t.framesDecoded = ev.framesDecoded;
        t.md5Match = ev.md5Match;
        t.md5Note = ev.md5Note;
        this.events.onLog(`${t.name}: decode reached end at ${ev.framesDecoded} frames; MD5 ${ev.md5Note}`);
        break;
      case "error":
        t.error = ev.message;
        this.events.onLog(`${t.name}: ${ev.message}`);
        break;
      case "log":
        this.events.onLog(`${t.name}: ${ev.message}`);
        break;
    }
    this.events.onTrack(t);
  }

  private onWorklet(out: Output, ev: WorkletEvent) {
    switch (ev.type) {
      case "position": {
        if (out !== this.current) break;
        const trackChanged = ev.id !== this.currentId;
        this.currentId = ev.id;
        this.playing = ev.playing;
        if (trackChanged) this.updateSaveWants();
        // Unwire once the worklet confirms the pause, so the audio stops on the same sample as before.
        if (!ev.playing && !this.wantPlaying) this.wire(out, false);
        this.events.onPosition(ev);
        break;
      }
      case "trackStart": {
        const t = this.tracks.get(ev.id);
        this.events.onLog(
          ev.atQuantumFrame >= 0
            ? `→ ${t?.name} started at frame ${ev.atQuantumFrame} of a 128-frame quantum (context frame ${ev.contextFrame}); gap = 0 samples`
            : `→ ${t?.name} started (skip)`,
        );
        void this.maybePrebuild();
        break;
      }
      case "trackEnd": {
        const t = this.tracks.get(ev.id);
        const expected = t?.info?.totalSamples ?? 0;
        this.events.onLog(
          ev.reason === "skip"
            ? `■ ${t?.name} skipped at ${ev.frames} frames`
            : `■ ${t?.name} ended after ${ev.frames} frames` + (expected ? ` (STREAMINFO says ${expected}; ${ev.frames === expected ? "exact" : "MISMATCH"})` : ""),
        );
        out.head++;
        break;
      }
      case "seekApplied": {
        // Generation 0 is a track's first audio after it was opened, not a seek, so there is no seek to time it from.
        const ms = ev.gen > 0 ? `, ${(performance.now() - this.seekStartedAt).toFixed(1)} ms` : "";
        const exact = ev.firstChunkPosition === ev.frame;
        this.events.onLog(`${this.tracks.get(ev.id)?.name}: seek gen ${ev.gen} landed: first chunk position ${ev.firstChunkPosition}, playhead ${ev.frame}, ${exact ? "exact" : "OFF BY " + (ev.firstChunkPosition - ev.frame)}${ms}`);
        break;
      }
      case "switched": {
        const from = this.tracks.get(ev.fromId)?.name, to = this.tracks.get(ev.toId)?.name;
        const ms = (performance.now() - this.switchStartedAt).toFixed(1);
        this.events.onLog(`⇄ ${from} → ${to} at sample ${ev.frame}${ev.instant ? " (instant, lockstep)" : " (version was behind; seeking it to the playhead)"}, ${ms} ms`);
        break;
      }
      case "looped": {
        const t = this.tracks.get(ev.id);
        this.events.onLog(`↺ ${t?.name} looped after ${ev.frames} frames`);
        break;
      }
      // Audible gaps, told apart by cause: audio not arriving in time, or the device not rendering in time.
      case "dry": {
        const t = this.tracks.get(ev.id);
        if (out !== this.current || !t?.info) break;
        this.events.onLog(`${t.name}: buffer ran dry at ${clock(ev.frame, t.info.sampleRate)}; silent ${ev.ms} ms until more audio arrived`);
        break;
      }
      case "late": {
        const t = this.tracks.get(ev.id);
        if (out !== this.current || !t?.info) break;
        this.events.onLog(`${t.name}: audio rendered ${ev.ms} ms late at ${clock(ev.frame, t.info.sampleRate)} (usually within ${ev.usualMs} ms) with ${(ev.queuedFrames / t.info.sampleRate).toFixed(1)} s buffered`);
        break;
      }
      case "playlistEnd":
        void this.onSegmentEnd(out);
        break;
      case "log":
        this.events.onLog(ev.message);
        break;
    }
  }
}
