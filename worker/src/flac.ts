// Streaming FLAC decoder: FLAC bytes in, interleaved little-endian integer PCM
// out, frame by frame, in constant memory. It exists so the Worker can hand out
// WAV files rebuilt from the stored FLAC instead of keeping the original bounce.
//
// Exactness is checked, not assumed: the PCM it emits is hashed and compared
// with the MD5 in STREAMINFO (which ingest verified against the source PCM).
// Callers must fail the download when the hashes differ.
//
// PCM bytes are what FLAC's MD5 covers: signed, little-endian, ceil(bps / 8)
// bytes per sample, channels interleaved. For 16/24/32-bit that is also the
// WAV data chunk; 8-bit WAV is unsigned, so wav.ts flips the sign after hashing.

export interface StreamInfo {
  minBlock: number; maxBlock: number; minFrame: number; maxFrame: number;
  sampleRate: number; channels: number; bitsPerSample: number; totalSamples: number; md5: string;
}

class Underflow extends Error {}

/** Bit reader over a byte window; throws Underflow at the end so the caller can wait for more bytes. */
class Bits {
  pos = 0; bit = 0; buf: Uint8Array; end: number;
  constructor(buf: Uint8Array, end: number) { this.buf = buf; this.end = end; }
  bits(n: number): number {
    let v = 0;
    while (n > 0) {
      if (this.pos >= this.end) throw new Underflow();
      const avail = 8 - this.bit, take = avail < n ? avail : n;
      v = v * (1 << take) + ((this.buf[this.pos]! >> (avail - take)) & ((1 << take) - 1));
      this.bit += take; n -= take;
      if (this.bit === 8) { this.bit = 0; this.pos++; }
    }
    return v;
  }
  signed(n: number): number {
    if (n === 0) return 0;
    const v = this.bits(n), half = 2 ** (n - 1);
    return v >= half ? v - 2 * half : v;
  }
  unary(): number {
    let q = 0;
    for (;;) {
      if (this.pos >= this.end) throw new Underflow();
      const b = (this.buf[this.pos]! << this.bit) & 0xff;
      if (b === 0) { q += 8 - this.bit; this.bit = 0; this.pos++; continue; }
      const lz = Math.clz32(b) - 24;
      q += lz; this.bit += lz + 1;
      if (this.bit >= 8) { this.bit -= 8; this.pos++; }
      return q;
    }
  }
  align() { if (this.bit) { this.bit = 0; this.pos++; } }
}

export function parseStreamInfo(b: Uint8Array): StreamInfo {
  const r = new Bits(b, b.length);
  const s = {
    minBlock: r.bits(16), maxBlock: r.bits(16), minFrame: r.bits(24), maxFrame: r.bits(24),
    sampleRate: r.bits(20), channels: r.bits(3) + 1, bitsPerSample: r.bits(5) + 1, totalSamples: r.bits(36), md5: "",
  };
  s.md5 = [...b.subarray(18, 34)].map((x) => x.toString(16).padStart(2, "0")).join("");
  return s;
}

const BLOCK = (code: number, r: Bits): number => {
  if (code === 1) return 192;
  if (code >= 2 && code <= 5) return 576 << (code - 2);
  if (code === 6) return r.bits(8) + 1;
  if (code === 7) return r.bits(16) + 1;
  if (code >= 8) return 256 << (code - 8);
  throw new Error("reserved block size");
};
const BPS = [0, 8, 12, 0, 16, 20, 24, 32];

function residual(r: Bits, out: Float64Array, block: number, order: number) {
  const method = r.bits(2);
  if (method > 1) throw new Error("reserved residual coding");
  const pbits = method === 0 ? 4 : 5, escape = method === 0 ? 15 : 31;
  const porder = r.bits(4), parts = 1 << porder;
  let i = order;
  for (let p = 0; p < parts; p++) {
    const n = (block >> porder) - (p === 0 ? order : 0);
    const k = r.bits(pbits);
    if (k === escape) {
      const raw = r.bits(5);
      for (let j = 0; j < n; j++) out[i++] = r.signed(raw);
    } else {
      for (let j = 0; j < n; j++) {
        const q = r.unary();
        const v = k ? q * (1 << k) + r.bits(k) : q;
        out[i++] = v % 2 ? -(v + 1) / 2 : v / 2;
      }
    }
  }
}

function subframe(r: Bits, out: Float64Array, block: number, bps: number) {
  if (r.bits(1)) throw new Error("bad subframe padding");
  const type = r.bits(6);
  let wasted = 0;
  if (r.bits(1)) wasted = r.unary() + 1;
  const b = bps - wasted;
  if (type === 0) { const v = r.signed(b); for (let i = 0; i < block; i++) out[i] = v; }
  else if (type === 1) { for (let i = 0; i < block; i++) out[i] = r.signed(b); }
  else if (type >= 8 && type <= 12) {
    const order = type - 8;
    for (let i = 0; i < order; i++) out[i] = r.signed(b);
    residual(r, out, block, order);
    // Residuals sit in out[order..]; add the fixed predictor in place.
    if (order === 1) for (let i = 1; i < block; i++) out[i]! += out[i - 1]!;
    else if (order === 2) for (let i = 2; i < block; i++) out[i]! += 2 * out[i - 1]! - out[i - 2]!;
    else if (order === 3) for (let i = 3; i < block; i++) out[i]! += 3 * out[i - 1]! - 3 * out[i - 2]! + out[i - 3]!;
    else if (order === 4) for (let i = 4; i < block; i++) out[i]! += 4 * out[i - 1]! - 6 * out[i - 2]! + 4 * out[i - 3]! - out[i - 4]!;
  } else if (type >= 32) {
    const order = type - 31;
    for (let i = 0; i < order; i++) out[i] = r.signed(b);
    const precision = r.bits(4) + 1;
    if (precision === 16) throw new Error("invalid LPC precision");
    const shift = r.signed(5);
    if (shift < 0) throw new Error("negative LPC shift");
    const coefs = new Float64Array(order);
    for (let i = 0; i < order; i++) coefs[i] = r.signed(precision);
    residual(r, out, block, order);
    const div = 2 ** shift;
    for (let i = order; i < block; i++) {
      let sum = 0;
      for (let j = 0; j < order; j++) sum += coefs[j]! * out[i - 1 - j]!;
      out[i]! += Math.floor(sum / div);
    }
  } else throw new Error("reserved subframe type");
  if (wasted) { const m = 2 ** wasted; for (let i = 0; i < block; i++) out[i]! *= m; }
}

/** Decode one frame at r.pos into chans; returns the block size. Throws Underflow if the frame isn't all there. */
function frame(r: Bits, info: StreamInfo, chans: Float64Array[]): number {
  const sync = r.bits(15);
  if (sync !== 0x7ffc) throw new Error("lost frame sync");
  r.bits(1); // blocking strategy
  const bcode = r.bits(4), rcode = r.bits(4), assign = r.bits(4), scode = r.bits(3);
  r.bits(1);
  // Frame/sample number, UTF-8 style: skip it.
  const first = r.bits(8);
  let extra = 0;
  if (first >= 0xfe) extra = 6; else if (first >= 0xfc) extra = 5; else if (first >= 0xf8) extra = 4;
  else if (first >= 0xf0) extra = 3; else if (first >= 0xe0) extra = 2; else if (first >= 0xc0) extra = 1;
  for (let i = 0; i < extra; i++) r.bits(8);
  const block = BLOCK(bcode, r);
  if (rcode === 12) r.bits(8); else if (rcode === 13 || rcode === 14) r.bits(16);
  r.bits(8); // CRC-8
  const bps = scode === 0 ? info.bitsPerSample : BPS[scode]!;
  if (!bps) throw new Error("reserved sample size");
  const nch = assign < 8 ? assign + 1 : 2;
  if (nch !== info.channels) throw new Error("channel count changed mid-stream");
  for (let c = 0; c < nch; c++) {
    if (chans[c]!.length < block) chans[c] = new Float64Array(block);
    const sideHere = (assign === 8 && c === 1) || (assign === 9 && c === 0) || (assign === 10 && c === 1);
    subframe(r, chans[c]!, block, bps + (sideHere ? 1 : 0));
  }
  const a = chans[0]!, b = chans[1]!;
  if (assign === 8) for (let i = 0; i < block; i++) b[i] = a[i]! - b[i]!;           // left, side
  else if (assign === 9) for (let i = 0; i < block; i++) a[i] = a[i]! + b[i]!;      // side, right
  else if (assign === 10) for (let i = 0; i < block; i++) {                          // mid, side
    const side = b[i]!, mid = a[i]! * 2 + (side % 2 ? 1 : 0);
    a[i] = (mid + side) / 2; b[i] = (mid - side) / 2;
  }
  r.align();
  r.bits(16); // CRC-16
  return block;
}

/** Interleave a block into little-endian signed PCM bytes. */
function interleave(chans: Float64Array[], nch: number, block: number, bytes: number): Uint8Array {
  const out = new Uint8Array(block * nch * bytes);
  let o = 0;
  for (let i = 0; i < block; i++) {
    for (let c = 0; c < nch; c++) {
      // Samples fit in 32 bits, so two's complement via ToUint32 gives the bytes directly.
      let v = chans[c]![i]! >>> 0;
      for (let k = 0; k < bytes; k++) { out[o++] = v & 255; v >>>= 8; }
    }
  }
  return out;
}

/**
 * Decode a FLAC byte stream. Calls onInfo once with STREAMINFO, then onPcm with
 * each frame's PCM bytes in order. Resolves when the stream ends.
 */
export async function decodeFlac(
  input: ReadableStream<Uint8Array>,
  onInfo: (info: StreamInfo) => void | Promise<void>,
  onPcm: (pcm: Uint8Array) => void | Promise<void>,
): Promise<StreamInfo> {
  const reader = input.getReader();
  let buf = new Uint8Array(1 << 20), start = 0, end = 0, done = false;
  const more = async (): Promise<boolean> => {
    if (done) return false;
    const { value, done: d } = await reader.read();
    if (d) { done = true; return false; }
    if (end + value.length > buf.length) {
      const live = end - start;
      if (live + value.length <= buf.length) buf.copyWithin(0, start, end);
      else { const next = new Uint8Array(Math.max(buf.length * 2, live + value.length)); next.set(buf.subarray(start, end)); buf = next; }
      start = 0; end = live;
    }
    buf.set(value, end); end += value.length;
    return true;
  };
  const need = async (n: number) => { while (end - start < n) if (!(await more())) throw new Error("FLAC stream ended early"); };

  await need(4);
  if (buf[start] !== 0x66 || buf[start + 1] !== 0x4c || buf[start + 2] !== 0x61 || buf[start + 3] !== 0x43) throw new Error("not a FLAC stream");
  start += 4;
  let info: StreamInfo | null = null;
  for (let last = false; !last;) {
    await need(4);
    const h = buf[start]!; last = (h & 0x80) !== 0;
    const len = (buf[start + 1]! << 16) | (buf[start + 2]! << 8) | buf[start + 3]!;
    await need(4 + len);
    if ((h & 0x7f) === 0) info = parseStreamInfo(buf.slice(start + 4, start + 4 + len));
    start += 4 + len;
  }
  if (!info) throw new Error("no STREAMINFO");
  if (info.channels > 8) throw new Error("too many channels");
  await onInfo(info);
  const bytes = Math.ceil(info.bitsPerSample / 8);
  const chans = Array.from({ length: info.channels }, () => new Float64Array(info!.maxBlock || 4096));
  // Decode a frame once enough is buffered for the largest frame (or the stream has ended);
  // if a frame still runs past the buffer, read more and retry it from its start.
  const want = (info.maxFrame || 1 << 18) + 64;
  let decoded = 0;
  for (;;) {
    while (!done && end - start < want) await more();
    if (start >= end) break;
    const r = new Bits(buf, end);
    r.pos = start;
    let block: number;
    try { block = frame(r, info, chans); }
    catch (e) {
      if (e instanceof Underflow) { if (!(await more())) throw new Error("FLAC stream ended mid-frame"); continue; }
      throw e;
    }
    start = r.pos;
    if (info.totalSamples && decoded + block > info.totalSamples) block = info.totalSamples - decoded;
    decoded += block;
    await onPcm(interleave(chans, info.channels, block, bytes));
  }
  if (info.totalSamples && decoded !== info.totalSamples) throw new Error(`decoded ${decoded} of ${info.totalSamples} samples`);
  return info;
}
