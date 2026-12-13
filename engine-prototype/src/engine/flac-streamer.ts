// Pull-based FLAC streamer over libFLAC (WASM). Yields canonical float32 PCM
// (int / 2^(bits-1)) one chunk at a time and supports sample-exact seeking
// through the seek table.

import { FLACDecoder } from "@wasm-audio-decoders/flac";
import { findSeekPoint, readLayout, type ByteSource, type FlacLayout } from "./flac-layout.ts";

export interface PcmChunk {
  channels: Float32Array[];
  frames: number;
  /** Absolute sample index of the first frame in this chunk. */
  position: number;
}

export interface SeekResult {
  target: number;
  point: { sample: number; byteOffset: number } | null; // null = restarted from the beginning
  skipped: number; // samples discarded to land exactly on target
}

// Bytes per Range request: fewer, larger requests suit rate limits and
// cellular latency. A source that can stream is decoded as its bytes arrive,
// at least MIN_DECODE_BYTES at a time, so the first audio after an open or a
// seek doesn't wait for a whole request (seconds on a locked phone), and a
// seek doesn't wait for the rest of one.
const SLICE_BYTES = 2 * 1024 * 1024;
const MIN_DECODE_BYTES = 64 * 1024;

/**
 * @wasm-audio-decoders/flac mallocs a wasm buffer for every frame's input and
 * never frees it until reset(): a whole track's bytes accumulate on the wasm
 * heap, and with several decoders alive iOS runs out ("out of bounds memory
 * access"). Free those per-call buffers right after each decode. Re-applied
 * after every reset(), which replaces the decoder's internals.
 */
export function plugInputLeak(decoder: FLACDecoder): boolean {
  type Common = { allocateTypedArray: (len: number, T: unknown, setPointer?: boolean) => { ptr: number }; wasm: { free(p: number): void } };
  const inner = (decoder as unknown as { _decoder?: { _decode?: (d: Uint8Array) => unknown; _common?: Common; __plugged?: Common } })._decoder;
  if (!inner?._decode || !inner._common) return false;
  if (inner.__plugged === inner._common) return true; // already patched this instance
  const common = inner._common;
  const alloc = common.allocateTypedArray.bind(common);
  let untracked: number[] = [];
  common.allocateTypedArray = (len, T, setPointer = true) => {
    const r = alloc(len, T, setPointer);
    if (!setPointer) untracked.push(r.ptr);
    return r;
  };
  if (!inner.__plugged) {
    const decode = inner._decode;
    inner._decode = (data: Uint8Array) => {
      untracked = [];
      try { return decode(data); } finally { for (const p of untracked) inner._common!.wasm.free(p); untracked = []; }
    };
  }
  inner.__plugged = common;
  return true;
}

export class FlacStreamer {
  readonly layout: FlacLayout;
  private src: ByteSource;
  private decoder: FLACDecoder;
  private offset = 0; // next byte to hand to the decoder
  private body: AsyncGenerator<Uint8Array, void, undefined> | null = null; // Range request streaming from `offset`
  private skip = 0; // samples to drop before emitting
  private position = 0; // absolute sample index of the next emitted frame
  private finished = false;
  private scale: number;
  private decoderScale: number;
  /** False once the stream has been seeked; a full-file MD5 is then impossible from this pass. */
  sequential = true;

  private constructor(src: ByteSource, layout: FlacLayout, decoder: FLACDecoder) {
    this.src = src;
    this.layout = layout;
    this.decoder = decoder;
    this.scale = 2 ** (layout.info.bitDepth - 1);
    this.decoderScale = this.scale - 1; // what @wasm-audio-decoders/flac divides by
  }

  static async open(src: ByteSource): Promise<FlacStreamer> {
    const layout = await readLayout(src);
    const decoder = new FLACDecoder();
    await decoder.ready;
    plugInputLeak(decoder);
    return new FlacStreamer(src, layout, decoder);
  }

  get done() { return this.finished; }
  get samplePosition() { return this.position; }

  free() {
    void this.body?.return(undefined);
    this.body = null;
    this.decoder.free();
  }

  /** Decode until at least one frame is available. Returns null at end of stream. */
  async next(): Promise<PcmChunk | null> {
    while (!this.finished) {
      let out;
      if (this.offset >= this.src.size) {
        out = await this.decoder.flush();
        this.finished = true;
      } else {
        out = await this.decoder.decode(await this.readSome());
      }
      if (out.errors.length) throw new Error(out.errors.map((e) => e.message).join("; "));
      let n = out.samplesDecoded;
      if (n === 0) continue;
      let start = 0;
      if (this.skip > 0) {
        const drop = Math.min(this.skip, n);
        this.skip -= drop;
        start = drop;
        n -= drop;
        if (n === 0) continue;
      }
      const channels = out.channelData.map((c) => this.canonicalize(c.slice(start, start + n)));
      const chunk = { channels, frames: n, position: this.position };
      this.position += n;
      return chunk;
    }
    return null;
  }

  /**
   * The next bytes for the decoder: a whole slice, or from a streaming source
   * what has arrived so far (at least MIN_DECODE_BYTES, or the rest of the
   * current request).
   */
  private async readSome(): Promise<Uint8Array> {
    if (!this.src.stream) {
      const end = Math.min(this.offset + SLICE_BYTES, this.src.size);
      const bytes = await this.src.read(this.offset, end);
      this.offset = end;
      return bytes;
    }
    const pieces: Uint8Array[] = [];
    let n = 0;
    while (n < MIN_DECODE_BYTES) {
      this.body ??= this.src.stream(this.offset, Math.min(this.offset + SLICE_BYTES, this.src.size));
      const r = await this.body.next();
      if (r.done) { this.body = null; if (n > 0) break; else continue; } // request finished: hand over what we have, or start the next one
      pieces.push(r.value);
      n += r.value.length;
    }
    this.offset += n;
    if (pieces.length === 1) return pieces[0];
    const bytes = new Uint8Array(n);
    let p = 0;
    for (const piece of pieces) { bytes.set(piece, p); p += piece.length; }
    return bytes;
  }

  /** Reposition so the next chunk begins exactly at `sample`. */
  async seek(sample: number): Promise<SeekResult> {
    const { info, seekTable, firstFrameOffset } = this.layout;
    if (info.totalSamples && sample >= info.totalSamples) sample = info.totalSamples;
    if (sample < 0) sample = 0;
    const point = findSeekPoint(seekTable, sample);
    void this.body?.return(undefined); // the rest of the request in flight is not wanted any more
    this.body = null;
    await this.decoder.reset();
    plugInputLeak(this.decoder);
    this.sequential = false;
    this.finished = false;
    if (point) {
      // Re-feed the metadata so the fresh decoder sees STREAMINFO, then resume
      // at a frame boundary. The seek point's offset is relative to the first frame.
      const header = await this.src.read(0, firstFrameOffset);
      const primed = await this.decoder.decode(header);
      if (primed.samplesDecoded !== 0) throw new Error("Unexpected audio in FLAC header");
      this.offset = firstFrameOffset + point.offset;
      this.skip = sample - point.sample;
      this.position = sample;
      return { target: sample, point: { sample: point.sample, byteOffset: this.offset }, skipped: this.skip };
    }
    // No usable seek point: restart and discard up to the target. Correct, but slow on long files.
    this.offset = 0;
    this.skip = sample;
    this.position = sample;
    return { target: sample, point: null, skipped: sample };
  }

  /** Exact integer samples as libFLAC would hash them: interleaved little-endian. */
  interleaveInts(chunk: PcmChunk): Uint8Array {
    const bps = Math.ceil(this.layout.info.bitDepth / 8);
    const nch = chunk.channels.length;
    const buf = new Uint8Array(chunk.frames * nch * bps);
    let p = 0;
    for (let i = 0; i < chunk.frames; i++) {
      for (let c = 0; c < nch; c++) {
        const v = Math.round(chunk.channels[c][i] * this.scale);
        buf[p++] = v & 0xff;
        if (bps > 1) buf[p++] = (v >> 8) & 0xff;
        if (bps > 2) buf[p++] = (v >> 16) & 0xff;
        if (bps > 3) buf[p++] = (v >> 24) & 0xff;
      }
    }
    return buf;
  }

  /** Undo the decoder's (2^(bps-1) - 1) scaling and emit int / 2^(bps-1), exact in float32 up to 24-bit. */
  private canonicalize(a: Float32Array): Float32Array {
    const max = this.scale - 1, min = -this.scale;
    for (let i = 0; i < a.length; i++) {
      let v = Math.round(a[i] * this.decoderScale);
      if (v > max) v = max; else if (v < min) v = min;
      a[i] = v / this.scale;
    }
    return a;
  }
}
