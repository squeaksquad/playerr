// Where a track's bytes come from. Structured-cloneable so it can be posted
// to the decoder worker as-is.

import { audioCache, CHUNK_BYTES, type AudioCache, type SavedVersion } from "./audio-cache.ts";
import type { ByteSource } from "./flac-layout.ts";
import { openRangeSource } from "./range-source.ts";

export type TrackSource =
  | { kind: "file"; file: File }
  // `saved`: the version the URL serves, so its bytes can come from audio saved on this device.
  | { kind: "url"; url: string; headers?: Record<string, string>; saved?: SavedVersion };

export async function openByteSource(src: TrackSource): Promise<ByteSource> {
  if (src.kind === "file") {
    const file = src.file;
    return { size: file.size, read: async (a, b) => new Uint8Array(await file.slice(a, b).arrayBuffer()) };
  }
  const saved = src.saved;
  const cache = saved ? await audioCache() : null;
  if (!saved || !cache) return openRangeSource(src.url, src.headers ?? {});
  return savedFirst(cache, saved, () => openRangeSource(src.url, src.headers ?? {}, fetch, saved.size));
}

/**
 * A version's bytes from the chunks saved on this device, and from the
 * network for anything not saved. The network source is only opened when
 * it's needed, so a fully saved version plays without a single request.
 */
export function savedFirst(cache: AudioCache, v: SavedVersion, network: () => Promise<ByteSource>): ByteSource {
  let remote: Promise<ByteSource> | undefined;
  const net = () => (remote ??= network());
  // The saved bytes from `start` up to `end`, as far as they go without a gap.
  async function* savedRun(start: number, end: number) {
    for (let pos = start; pos < end;) {
      const index = Math.floor(pos / CHUNK_BYTES);
      const chunk = await cache.readChunk(v, index);
      if (!chunk) return;
      const from = pos - index * CHUNK_BYTES, to = Math.min(chunk.length, end - index * CHUNK_BYTES);
      yield chunk.subarray(from, to);
      pos += to - from;
    }
  }
  return {
    size: v.size,
    async read(start, end) {
      const parts: Uint8Array[] = [];
      let n = 0;
      for await (const part of savedRun(start, end)) { parts.push(part); n += part.length; }
      if (n < end - start) return (await net()).read(start, end);
      if (parts.length === 1) return parts[0]!;
      const bytes = new Uint8Array(n);
      let p = 0;
      for (const part of parts) { bytes.set(part, p); p += part.length; }
      return bytes;
    },
    async *stream(start, end) {
      let pos = start;
      for await (const part of savedRun(start, end)) { yield part; pos += part.length; }
      if (pos >= end) return;
      const source = await net();
      if (source.stream) yield* source.stream(pos, end);
      else yield await source.read(pos, end);
    },
  };
}
