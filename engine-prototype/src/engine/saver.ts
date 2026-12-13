// Saving audio on this device, run in the decoder worker (see audio-cache.ts
// for how it is stored). The engine says which link is open and what it
// reaches, which versions the listener is on (the playing track and the next,
// while saving while listening is on), and whether the listener keeps the
// whole link. One chunk downloads at a time, and saving for listening starts
// a few seconds after the track does, so it doesn't compete with playback
// for the connection. Links that haven't been listened to for TEMPORARY_DAYS
// lose their saved tracks whenever a link is opened.

import { audioCache, chunkBytes, chunkCount, CHUNK_BYTES, TEMPORARY_DAYS, type AudioCache, type SavedShare } from "./audio-cache.ts";
import type { SaveCommand, SaveStatus, SaveTarget } from "./messages.ts";
import { openRangeSource } from "./range-source.ts";

const DAY_MS = 86_400_000;

export class Saver {
  private post: (status: SaveStatus) => void;
  private log: (message: string) => void;
  private listenDelayMs: number;
  private cache: Promise<AudioCache | null> | null = null;
  private commands: Promise<void> = Promise.resolve();
  private shares = new Map<string, SavedShare>(); // records as last read or written
  private saved = new Map<string, Set<number>>(); // saved chunk indexes by version id
  private openKey: string | null = null;
  private opened: { path: string; manifest: unknown } | null = null; // the open link's path and manifest, stored while it's kept
  private targets = new Map<string, SaveTarget>(); // the open link's versions, with their URLs
  private wants: string[] = [];
  private running = false;
  private savingId: string | null = null;
  private failed = new Set<string>(); // versions that couldn't be downloaded; not retried until reload
  private full = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private statusTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(post: (status: SaveStatus) => void, log: (message: string) => void, { listenDelayMs = 5000 } = {}) {
    this.post = post;
    this.log = log;
    this.listenDelayMs = listenDelayMs; // how long a newly playing track buffers before saving starts
  }

  /** Commands run one at a time, in order. */
  handle(cmd: SaveCommand): Promise<void> {
    return (this.commands = this.commands.then(() => this.apply(cmd)).catch((err) => this.log(`saving: ${(err as Error).message}`)));
  }

  private async apply(cmd: SaveCommand) {
    const cache = await this.load();
    if (!cache) return;
    const now = Date.now();
    switch (cmd.type) {
      case "save-share": {
        await this.reload(cache);
        const prev = this.shares.get(cmd.key);
        const share: SavedShare = { key: cmd.key, kept: prev?.kept ?? false, lastListened: prev?.lastListened ?? 0, versions: cmd.versions.map(({ id, size }) => ({ id, size })) };
        this.openKey = cmd.key;
        this.opened = { path: cmd.path, manifest: cmd.manifest };
        if (share.kept) Object.assign(share, this.opened); // a kept album opens offline with what the link said last
        this.targets = new Map(cmd.versions.map((t) => [t.id, t]));
        this.shares.set(share.key, share);
        await this.persist(cache, share);
        for (const s of [...this.shares.values()]) {
          if (s.key !== share.key && !this.live(s, now)) { await cache.deleteShare(s.key); this.shares.delete(s.key); }
        }
        await this.prune(cache, (id) => this.usedBy(id, (s) => this.live(s, now)));
        if (share.kept) this.schedule(0);
        break;
      }
      case "save-forget": {
        this.full = false;
        await cache.deleteShare(cmd.key);
        await this.reload(cache);
        if (cmd.key === this.openKey) { this.openKey = null; this.opened = null; this.wants = []; this.targets.clear(); }
        await this.prune(cache, (id) => this.usedBy(id, (s) => this.live(s, now)));
        break;
      }
      case "save-want": {
        if (cmd.key !== this.openKey) break;
        const ids = cmd.versionIds.filter((id) => this.targets.has(id));
        const changed = ids.join() !== this.wants.join();
        this.wants = ids;
        const share = this.shares.get(cmd.key);
        if (ids.length && share && now - share.lastListened > 60_000) { share.lastListened = now; await this.persist(cache, share); }
        if (changed && ids.length) this.schedule(this.listenDelayMs);
        break;
      }
      case "save-keep": {
        const share = this.shares.get(cmd.key);
        if (!share) break;
        share.kept = cmd.keep;
        share.lastListened = now;
        if (cmd.keep && cmd.key === this.openKey && this.opened) Object.assign(share, this.opened);
        if (!cmd.keep) { delete share.path; delete share.manifest; }
        this.full = false; // the listener is asking again, or freeing space
        await this.persist(cache, share);
        if (cmd.keep) { this.schedule(0); break; }
        await this.reload(cache);
        // Stop keeping: delete this link's versions, except what is being listened to or another link still uses.
        const mine = new Set(share.versions.map((v) => v.id));
        await this.prune(cache, (id) => !mine.has(id) || this.wants.includes(id) || this.usedBy(id, (s) => s.key !== share.key && this.live(s, now)));
        break;
      }
      case "save-off": {
        this.wants = [];
        this.full = false;
        await this.reload(cache);
        await this.prune(cache, (id) => this.usedBy(id, (s) => s.kept));
        break;
      }
    }
    this.status();
  }

  private load(): Promise<AudioCache | null> {
    return (this.cache ??= audioCache().then(async (cache) => {
      if (cache) await this.reload(cache);
      return cache;
    }));
  }

  /** Re-read records and saved chunks, which another tab of the site may have changed. */
  private async reload(cache: AudioCache) {
    this.shares = new Map((await cache.shares()).map((s) => [s.key, s]));
    this.saved = await cache.inventory();
  }

  /** Write a link's record. A full disk stops saving rather than failing the command. */
  private async persist(cache: AudioCache, share: SavedShare) {
    try { await cache.putShare(share); } catch (err) {
      if ((err as { name?: string }).name !== "QuotaExceededError") throw err;
      this.full = true;
    }
  }

  private live(s: SavedShare, now: number) { return s.kept || now - s.lastListened < TEMPORARY_DAYS * DAY_MS; }

  private usedBy(id: string, test: (s: SavedShare) => boolean) {
    for (const s of this.shares.values()) if (test(s) && s.versions.some((v) => v.id === id)) return true;
    return false;
  }

  /** Delete every saved version that `keep` says not to keep. */
  private async prune(cache: AudioCache, keep: (id: string) => boolean) {
    for (const [id, chunks] of this.saved) {
      if (!chunks.size || keep(id)) continue;
      await cache.deleteChunks(id, [...chunks]);
      this.saved.delete(id);
    }
  }

  private schedule(delay: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), delay);
  }

  private savedChunks(id: string) {
    let set = this.saved.get(id);
    if (!set) this.saved.set(id, (set = new Set()));
    return set;
  }

  /** Whether a version of the open link should be saved: the listener is on it, or keeps the link. */
  private wanted(id: string) {
    if (this.wants.includes(id)) return true;
    const share = this.openKey ? this.shares.get(this.openKey) : undefined;
    return !!share?.kept && share.versions.some((v) => v.id === id);
  }

  /** The next version to download: what the listener is on first, then the rest of a kept link. */
  private next(): SaveTarget | undefined {
    const share = this.openKey ? this.shares.get(this.openKey) : undefined;
    const ids = [...this.wants, ...(share?.kept ? share.versions.map((v) => v.id) : [])];
    for (const id of ids) {
      const t = this.targets.get(id);
      if (t && !this.failed.has(id) && this.savedChunks(id).size < chunkCount(t.size)) return t;
    }
    return undefined;
  }

  private async run() {
    const cache = await this.load();
    if (!cache || this.running) return;
    this.running = true;
    try {
      for (let t = this.next(); t && !this.full; t = this.next()) {
        this.savingId = t.id;
        this.status();
        const source = await openRangeSource(t.url, t.headers, fetch, t.size);
        for (let i = 0; i < chunkCount(t.size) && this.wanted(t.id) && !this.full; i++) {
          if (this.savedChunks(t.id).has(i)) continue;
          try {
            const start = i * CHUNK_BYTES;
            await cache.writeChunk(t, i, await source.read(start, start + chunkBytes(t.size, i)));
            this.savedChunks(t.id).add(i);
          } catch (err) {
            if ((err as { name?: string }).name === "QuotaExceededError") this.full = true;
            else { this.failed.add(t.id); this.log(`couldn't save version ${t.id}: ${(err as Error).message}`); }
            break;
          }
          this.status();
        }
      }
    } finally {
      this.running = false;
      this.savingId = null;
      this.status();
    }
  }

  /** What the open link has saved, sent at most every 200 ms. */
  private status() {
    if (this.statusTimer) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = undefined;
      const share = this.openKey ? this.shares.get(this.openKey) : undefined;
      if (!share) return;
      let savedBytes = 0, totalBytes = 0;
      for (const v of share.versions) {
        totalBytes += v.size;
        for (const i of this.saved.get(v.id) ?? []) if (i < chunkCount(v.size)) savedBytes += chunkBytes(v.size, i);
      }
      const saving = this.savingId !== null && share.versions.some((v) => v.id === this.savingId);
      this.post({ type: "save-status", key: share.key, kept: share.kept, savedBytes, totalBytes, saving, full: this.full });
    }, 200);
  }
}
