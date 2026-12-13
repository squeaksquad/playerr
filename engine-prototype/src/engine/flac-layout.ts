// FLAC container layout: STREAMINFO, SEEKTABLE and where the frames begin.
// Pure and environment-agnostic so the same code runs in the worker and in
// Node for verification.

import { parseStreamInfo } from "./streaminfo.ts";
import type { StreamInfo } from "./messages.ts";

export interface ByteSource {
  size: number;
  read(start: number, end: number): Promise<Uint8Array>;
  /** Optional: the bytes of [start, end) in pieces, as they arrive. */
  stream?(start: number, end: number): AsyncGenerator<Uint8Array, void, undefined>;
}

export interface SeekPoint {
  sample: number; // first sample of the target frame
  offset: number; // byte offset of that frame, relative to firstFrameOffset
  frames: number; // samples in the target frame
}

export interface FlacLayout {
  info: StreamInfo;
  seekTable: SeekPoint[];
  firstFrameOffset: number;
}

const BLOCK_STREAMINFO = 0;
const BLOCK_SEEKTABLE = 3;
const PLACEHOLDER = 0xffffffffffffffffn;

export async function readLayout(src: ByteSource): Promise<FlacLayout> {
  let buf = await src.read(0, Math.min(src.size, 64 * 1024));
  const ensure = async (end: number) => {
    if (end > buf.length) buf = await src.read(0, Math.min(src.size, Math.max(end, buf.length * 2)));
    if (end > buf.length) throw new Error("Truncated FLAC metadata");
  };
  const info = parseStreamInfo(buf);
  const seekTable: SeekPoint[] = [];
  let o = 4;
  for (;;) {
    await ensure(o + 4);
    const isLast = (buf[o] & 0x80) !== 0;
    const type = buf[o] & 0x7f;
    const len = (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3];
    const body = o + 4;
    if (type === BLOCK_SEEKTABLE) {
      await ensure(body + len);
      const dv = new DataView(buf.buffer, buf.byteOffset + body, len);
      for (let p = 0; p + 18 <= len; p += 18) {
        const sample = dv.getBigUint64(p);
        if (sample === PLACEHOLDER) continue;
        seekTable.push({ sample: Number(sample), offset: Number(dv.getBigUint64(p + 8)), frames: dv.getUint16(p + 16) });
      }
    } else if (type !== BLOCK_STREAMINFO && len > 1 << 24) {
      throw new Error("Implausible metadata block length");
    }
    o = body + len;
    if (isLast) break;
  }
  seekTable.sort((a, b) => a.sample - b.sample);
  return { info, seekTable, firstFrameOffset: o };
}

/** Largest seek point at or before `sample`, or null if none. */
export function findSeekPoint(table: SeekPoint[], sample: number): SeekPoint | null {
  let lo = 0, hi = table.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (table[mid].sample <= sample) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return best >= 0 ? table[best] : null;
}
