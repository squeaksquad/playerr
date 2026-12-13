// WAV downloads rebuilt from the stored FLAC (src/flac.ts), and the sweep that
// deletes original bounces once their FLAC has been shown to decode to the same
// PCM. The WAV carries the same samples as the bounce; what it doesn't carry is
// any extra chunk the bounce had (bext, iXML, markers), and AIFF bounces come
// back as WAV.
//
// Every WAV stream hashes the PCM as it goes and errors at the end if the MD5
// differs from STREAMINFO and from the MD5 ingest recorded, so a decoder fault
// fails the download instead of handing out wrong audio.

import type { VersionRow } from "./db.ts";
import { decodeFlac } from "./flac.ts";

/** Bit depths WAV holds natively (no padding of 12/20-bit samples), the only ones we rebuild. */
export const wavSupported = (v: Pick<VersionRow, "bit_depth" | "channels">) => [8, 16, 24, 32].includes(v.bit_depth) && v.channels >= 1 && v.channels <= 8;

const MASKS = [0, 0x4, 0x3, 0x7, 0x33, 0x37, 0x3f, 0x70f, 0x63f]; // FLAC channel order -> WAVE speaker mask
const extensible = (ch: number) => ch > 2;
const dataBytes = (v: Pick<VersionRow, "duration_samples" | "channels" | "bit_depth">) => v.duration_samples * v.channels * (v.bit_depth / 8);
const headerBytes = (ch: number) => (extensible(ch) ? 68 : 44);

/** Exact size of the WAV file for a version (header, data, pad byte). */
export function wavSize(v: Pick<VersionRow, "duration_samples" | "channels" | "bit_depth">): number {
  const d = dataBytes(v);
  return headerBytes(v.channels) + d + (d % 2);
}

export function wavHeader(v: Pick<VersionRow, "duration_samples" | "channels" | "bit_depth" | "sample_rate">): Uint8Array {
  const ch = v.channels, bits = v.bit_depth, d = dataBytes(v), ext = extensible(ch);
  const h = new Uint8Array(headerBytes(ch)), dv = new DataView(h.buffer);
  const tag = (o: number, s: string) => { for (let i = 0; i < 4; i++) h[o + i] = s.charCodeAt(i); };
  tag(0, "RIFF"); dv.setUint32(4, h.length - 8 + d + (d % 2), true); tag(8, "WAVE");
  tag(12, "fmt "); dv.setUint32(16, ext ? 40 : 16, true);
  dv.setUint16(20, ext ? 0xfffe : 1, true); dv.setUint16(22, ch, true);
  dv.setUint32(24, v.sample_rate, true); dv.setUint32(28, v.sample_rate * ch * (bits / 8), true);
  dv.setUint16(32, ch * (bits / 8), true); dv.setUint16(34, bits, true);
  if (ext) {
    dv.setUint16(36, 22, true); dv.setUint16(38, bits, true); dv.setUint32(40, MASKS[ch]!, true);
    // KSDATAFORMAT_SUBTYPE_PCM 00000001-0000-0010-8000-00aa00389b71
    h.set([1, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71], 44);
  }
  tag(h.length - 8, "data"); dv.setUint32(h.length - 4, d, true);
  return h;
}

/** Incremental MD5 over PCM, as a hex string (Workers' DigestStream). */
function md5Stream() {
  const ds = new crypto.DigestStream("MD5");
  const w = ds.getWriter();
  return {
    update: (b: Uint8Array) => w.write(b),
    hex: async () => { await w.close(); return [...new Uint8Array(await ds.digest)].map((x) => x.toString(16).padStart(2, "0")).join(""); },
  };
}

/** Decode the version's FLAC, hashing the PCM; resolves with the MD5 checks. Used by the sweep. */
export async function verifyFlac(env: Env, v: VersionRow): Promise<string | null> {
  const obj = await env.AUDIO.get(v.flac_key);
  if (!obj) return "FLAC object missing";
  const md5 = md5Stream();
  try {
    const info = await decodeFlac(obj.body, () => {}, (pcm) => md5.update(pcm));
    const got = await md5.hex();
    if (got !== info.md5) return `decoded PCM MD5 ${got} differs from STREAMINFO ${info.md5}`;
    if (got !== v.pcm_md5.toLowerCase()) return `decoded PCM MD5 ${got} differs from the ingest record ${v.pcm_md5}`;
    if (info.totalSamples !== v.duration_samples || info.channels !== v.channels || info.bitsPerSample !== v.bit_depth || info.sampleRate !== v.sample_rate) return "STREAMINFO differs from the version record";
    return null;
  } catch (e) { return (e as Error).message; }
}

/**
 * The version as a WAV byte stream of exactly wavSize(v) bytes. Pass the
 * request's waitUntil so decoding continues while the body streams.
 */
export function wavStream(env: Env, v: VersionRow, waitUntil: (p: Promise<unknown>) => void): ReadableStream<Uint8Array> {
  const { readable, writable } = new FixedLengthStream(wavSize(v));
  const w = writable.getWriter();
  waitUntil((async () => {
    try {
      const obj = await env.AUDIO.get(v.flac_key);
      if (!obj) throw new Error("FLAC object missing");
      const md5 = md5Stream();
      await w.write(wavHeader(v));
      const info = await decodeFlac(obj.body, (i) => {
        if (i.totalSamples !== v.duration_samples || i.channels !== v.channels || i.bitsPerSample !== v.bit_depth) throw new Error("STREAMINFO differs from the version record");
      }, async (pcm) => {
        await md5.update(pcm);
        // 8-bit WAV is unsigned; FLAC's (and its MD5's) PCM is signed. Copy, so the hash input stays as it was.
        await w.write(v.bit_depth === 8 ? pcm.map((b) => b ^ 0x80) : pcm);
      });
      const got = await md5.hex();
      if (got !== info.md5 || got !== v.pcm_md5.toLowerCase()) throw new Error(`decoded PCM MD5 ${got} doesn't match ${info.md5}`);
      if (dataBytes(v) % 2) await w.write(new Uint8Array(1));
      await w.close();
    } catch (e) {
      console.error(JSON.stringify({ level: "error", where: "wav", version: v.id, message: (e as Error).message }));
      await w.abort(e).catch(() => {});
    }
  })());
  return readable;
}

/**
 * Cron: delete original bounces whose FLAC decodes to the recorded PCM. The
 * version then points original_key at its FLAC, so delete-version logic and
 * downloads keep working. Failures are recorded and not retried.
 */
export async function dropOriginals(env: Env, budgetMs = 60_000): Promise<{ dropped: number; failed: number }> {
  const started = Date.now();
  let dropped = 0, failed = 0;
  while (Date.now() - started < budgetMs) {
    const v = await env.DB.prepare(
      "SELECT * FROM versions WHERE original_key <> flac_key AND original_check IS NULL AND bit_depth IN (8, 16, 24, 32) AND channels BETWEEN 1 AND 8 ORDER BY created_at LIMIT 1",
    ).first<VersionRow>();
    if (!v) break;
    const problem = await verifyFlac(env, v);
    if (problem) {
      await env.DB.prepare("UPDATE versions SET original_check = ? WHERE id = ?").bind(problem.slice(0, 500), v.id).run();
      console.error(JSON.stringify({ level: "error", where: "dropOriginals", version: v.id, message: problem }));
      failed++;
      continue;
    }
    const old = v.original_key;
    await env.DB.prepare("UPDATE versions SET original_key = flac_key, original_check = 'dropped' WHERE id = ? AND original_key = ?").bind(v.id, old).run();
    const still = await env.DB.prepare("SELECT 1 FROM versions WHERE original_key = ?1 OR flac_key = ?1 LIMIT 1").bind(old).first();
    if (!still) await env.AUDIO.delete(old);
    console.log(JSON.stringify({ level: "info", where: "dropOriginals", version: v.id, deleted: !still }));
    dropped++;
  }
  return { dropped, failed };
}
