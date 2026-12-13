// Windowed-sinc resampler for the worklet: used only when the device cannot
// run at the file's sample rate (iOS fixes the context at 44.1/48 kHz). 32
// taps, Kaiser window (β = 8), 256 phases, cutoff at the lower Nyquist. When
// the rates match this code is never touched and playback stays 1:1.

export const TAPS = 32;
export const HALF = TAPS / 2;
const PHASES = 256;

function besselI0(x: number): number {
  let sum = 1, term = 1;
  const y = (x * x) / 4;
  for (let k = 1; k < 50; k++) { term *= y / (k * k); sum += term; if (term < 1e-12 * sum) break; }
  return sum;
}

const tables = new Map<number, Float32Array>();

/** Kernel table for input/output ratio `ratio` (input frames per output frame): rows of TAPS coefficients per phase. */
export function kernelFor(ratio: number): Float32Array {
  const hit = tables.get(ratio);
  if (hit) return hit;
  const cutoff = Math.min(1, 1 / ratio); // fraction of the output Nyquist
  const beta = 8, i0b = besselI0(beta);
  const table = new Float32Array(PHASES * TAPS);
  for (let p = 0; p < PHASES; p++) {
    const frac = p / PHASES;
    let sum = 0;
    for (let k = 0; k < TAPS; k++) {
      const t = k - (HALF - 1) - frac; // distance from the output sample position
      const x = t / HALF;
      const w = Math.abs(x) >= 1 ? 0 : besselI0(beta * Math.sqrt(1 - x * x)) / i0b;
      const s = t === 0 ? 1 : Math.sin(Math.PI * cutoff * t) / (Math.PI * cutoff * t);
      const h = cutoff * s * w;
      table[p * TAPS + k] = h;
      sum += h;
    }
    for (let k = 0; k < TAPS; k++) table[p * TAPS + k] /= sum; // unity DC gain per phase
  }
  tables.set(ratio, table);
  return table;
}

/**
 * Per-version streaming state. `buf` holds input frames starting at absolute
 * input frame `base`; `pos` is the fractional read position relative to base.
 * The first HALF frames are history (zeros after a seek).
 */
export interface ResampleState {
  ratio: number;
  kernel: Float32Array;
  buf: Float32Array[]; // per channel
  len: number; // valid frames in buf
  base: number; // absolute input frame of buf[0]
  pos: number; // fractional position of the next output sample, relative to base
}

export const CAP = 16384;

export function createState(ratio: number, channels: number, startFrame: number): ResampleState {
  const buf = Array.from({ length: channels }, () => new Float32Array(CAP));
  return { ratio, kernel: kernelFor(ratio), buf, len: HALF, base: startFrame - HALF, pos: HALF };
}

/** Produce one output sample per channel at `st.pos`, then advance. Caller guarantees floor(pos)+HALF+1 <= len and pos >= HALF-1. */
export function renderSample(st: ResampleState, out: Float32Array[], outIndex: number) {
  const idx = Math.floor(st.pos);
  const frac = st.pos - idx;
  const row = Math.min(PHASES - 1, Math.floor(frac * PHASES)) * TAPS;
  const start = idx - (HALF - 1);
  const k = st.kernel;
  for (let c = 0; c < out.length; c++) {
    const b = st.buf[Math.min(c, st.buf.length - 1)]!;
    let acc = 0;
    for (let i = 0; i < TAPS; i++) acc += b[start + i]! * k[row + i]!;
    out[c]![outIndex] = acc;
  }
  st.pos += st.ratio;
}

/** Frames of input needed in the buffer to render `n` output samples from the current position. */
export function needed(st: ResampleState, n: number): number {
  return Math.floor(st.pos + (n - 1) * st.ratio) + HALF + 1;
}

/** Drop consumed history so the buffer never fills; returns how many input frames were dropped. */
export function trim(st: ResampleState): number {
  const drop = Math.floor(st.pos) - (HALF - 1);
  if (drop <= 0) return 0;
  for (const b of st.buf) b.copyWithin(0, drop, st.len);
  st.len -= drop;
  st.base += drop;
  st.pos -= drop;
  return drop;
}
