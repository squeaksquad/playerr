// Audio saved on this device, in Cache Storage (which works in the page and in
// workers alike). Each version's FLAC is stored as 2 MB chunks, so a partly
// saved file is still useful and no single entry is large. Next to the chunks
// is one small record per share link: which versions it reaches, whether the
// listener chose to keep them, and when they last listened. Chunks belong to a
// version, not a link, so two links to the same version share them. Links are
// recorded by a hash of their token; only a link the listener keeps also stores
// its path and share manifest, so the album can open without a connection.

export const CHUNK_BYTES = 2 * 1024 * 1024;
/** Saved tracks that aren't kept are deleted once their link hasn't been listened to for this long. */
export const TEMPORARY_DAYS = 3;
const CACHE_NAME = "playerr-audio-v1";
// Keys are absolute URLs on a made-up origin, so they read the same in the page
// and in any worker (one started from a blob: URL can't resolve a relative URL).
const ROOT = "https://saved.playerr.invalid/v1";

export interface SavedVersion { id: string; size: number }
export interface SavedShare {
  key: string; kept: boolean; lastListened: number; versions: SavedVersion[];
  path?: string; manifest?: unknown; // while kept: where the album opens, and its share manifest
}

/** A share link's name for saved audio: a hash of its token. Null without crypto.subtle (an insecure origin). */
export async function shareKey(token: string): Promise<string | null> {
  try {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
    return [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

export const chunkCount = (size: number) => Math.ceil(size / CHUNK_BYTES);
export const chunkBytes = (size: number, index: number) => Math.min(CHUNK_BYTES, size - index * CHUNK_BYTES);
const chunkUrl = (id: string, index: number) => `${ROOT}/audio/${encodeURIComponent(id)}/${index}`;
const shareUrl = (key: string) => `${ROOT}/share/${key}`;
const artUrl = (albumId: string) => `${ROOT}/art/${encodeURIComponent(albumId)}`;

export class AudioCache {
  // The last chunks read: a decode reads its way through one chunk in several steps.
  private recent: { url: string; bytes: Uint8Array }[] = [];

  private cache: Cache;

  private constructor(cache: Cache) { this.cache = cache; }

  static async open(): Promise<AudioCache | null> {
    try { return typeof caches === "undefined" ? null : new AudioCache(await caches.open(CACHE_NAME)); } catch { return null; }
  }

  /** A saved chunk, or null if it isn't saved (or is damaged, which deletes it). */
  async readChunk(v: SavedVersion, index: number): Promise<Uint8Array | null> {
    const url = chunkUrl(v.id, index);
    const hit = this.recent.find((r) => r.url === url);
    if (hit) return hit.bytes;
    const res = await this.cache.match(url);
    if (!res) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length !== chunkBytes(v.size, index)) { await this.cache.delete(url); return null; }
    this.recent = [{ url, bytes }, ...this.recent.slice(0, 1)];
    return bytes;
  }

  async writeChunk(v: SavedVersion, index: number, bytes: Uint8Array) {
    await this.cache.put(chunkUrl(v.id, index), new Response(bytes as Uint8Array<ArrayBuffer>));
  }

  async deleteChunks(id: string, indexes: Iterable<number>) {
    this.recent = this.recent.filter((r) => !r.url.startsWith(`${ROOT}/audio/${encodeURIComponent(id)}/`));
    for (const i of indexes) await this.cache.delete(chunkUrl(id, i));
  }

  /** Saved chunk indexes, by version id. */
  async inventory(): Promise<Map<string, Set<number>>> {
    const saved = new Map<string, Set<number>>();
    for (const req of await this.cache.keys()) {
      const m = req.url.startsWith(`${ROOT}/audio/`) ? /\/audio\/([^/]+)\/(\d+)$/.exec(req.url) : null;
      if (!m) continue;
      const id = decodeURIComponent(m[1]!);
      if (!saved.has(id)) saved.set(id, new Set());
      saved.get(id)!.add(Number(m[2]));
    }
    return saved;
  }

  async shares(): Promise<SavedShare[]> {
    const out: SavedShare[] = [];
    for (const req of await this.cache.keys()) {
      if (!req.url.startsWith(`${ROOT}/share/`)) continue;
      const res = await this.cache.match(req);
      try { if (res) out.push(await res.json() as SavedShare); } catch { await this.cache.delete(req); }
    }
    return out;
  }

  async share(key: string): Promise<SavedShare | null> {
    try { return await (await this.cache.match(shareUrl(key)))?.json() as SavedShare ?? null; } catch { return null; }
  }

  async putShare(s: SavedShare) {
    await this.cache.put(shareUrl(s.key), new Response(JSON.stringify(s), { headers: { "content-type": "application/json" } }));
  }

  async deleteShare(key: string) { await this.cache.delete(shareUrl(key)); }

  // Album artwork, by album id, so a kept album shows it without a connection (Home, the player, the lock screen).
  async putArtwork(albumId: string, image: Blob) {
    await this.cache.put(artUrl(albumId), new Response(image, { headers: { "content-type": image.type || "image/jpeg" } }));
  }
  async artwork(albumId: string): Promise<Blob | null> {
    try { return (await (await this.cache.match(artUrl(albumId)))?.blob()) ?? null; } catch { return null; }
  }
  async artworkIds(): Promise<string[]> {
    return (await this.cache.keys()).flatMap((r) => r.url.startsWith(`${ROOT}/art/`) ? [decodeURIComponent(r.url.slice(`${ROOT}/art/`.length))] : []);
  }
  async deleteArtwork(albumId: string) { await this.cache.delete(artUrl(albumId)); }
}

let opened: Promise<AudioCache | null> | undefined;
/** This device's saved audio, or null where Cache Storage isn't available (an insecure origin, some private modes). */
export function audioCache(): Promise<AudioCache | null> {
  return (opened ??= AudioCache.open());
}
