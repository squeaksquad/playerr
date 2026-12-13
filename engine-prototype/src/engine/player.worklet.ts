// AudioWorklet processor: sample-accurate, gapless playback with version A/B.
//
// The playlist is a list of slots. A slot holds one or more versions of the
// same piece; exactly one is audible. All versions in the head slot are
// consumed in lockstep, so the inactive ones already sit at the playhead and
// a switch is a pointer change on the next sample. A version that fell
// behind (underrun, late load) is seeked to the playhead on switch.
//
// The worklet owns seek generations. Seeks and pulls travel to the decoder
// worker over one ordered MessagePort, so a pull can never outrun its seek.

import type { ChunkMessage, PortMessage, WorkletCommand, WorkletEvent } from "./messages.ts";
import { CAP, createState, needed, renderSample, trim, type ResampleState } from "./resampler.ts";

interface Track {
  id: number;
  channels: number;
  totalFrames: number;
  chunks: Float32Array[][]; // each entry: per-channel arrays of equal length
  readOffset: number; // frame offset into chunks[0]
  queuedFrames: number; // frames buffered and not yet consumed
  consumed: number; // absolute frame position within the track
  ended: boolean; // decoder reported end of stream
  pulling: boolean; // a pull request is outstanding
  gen: number; // current seek generation
  awaitingSeekChunk: boolean; // report the first chunk after a seek
  rate: number; // the file's sample rate
  rs: ResampleState | null; // set when the context runs at a different rate
}

interface Slot {
  versions: Track[];
  active: number; // index into versions
}

const HIGH_WATER_SECONDS = 8; // read-ahead per version; phones on cellular need the headroom
const POSITION_EVERY_QUANTA = 8;
// Render lateness is judged in windows against what is normal on this device
// (see checkClock): a render this much later than usual is reported.
const CLOCK_WINDOW_SECONDS = 2;
const LATE_MARGIN_MS = 15;

// True-peak estimate for the level meter: the three points between each pair
// of samples, from a 4x windowed-sinc interpolator (12 taps a phase, as in
// ITU-R BS.1770). It only measures; the output is never touched.
const TP_TAPS = 12;
const TP_PHASES: Float32Array[] = [1, 2, 3].map((p) => {
  const c = new Float32Array(TP_TAPS);
  let sum = 0;
  for (let j = 0; j < TP_TAPS; j++) {
    const t = j - 5 - p / 4; // distance from the interpolated point, in samples
    c[j] = (Math.sin(Math.PI * t) / (Math.PI * t)) * (0.5 + 0.5 * Math.cos((Math.PI * t) / 6));
    sum += c[j];
  }
  for (let j = 0; j < TP_TAPS; j++) c[j] /= sum;
  return c;
});

class PlayerProcessor extends AudioWorkletProcessor {
  private slots: Slot[] = [];
  private source: MessagePort | null = null;
  private playing = false;
  private underruns = 0;
  private loopTrack = false;
  private quantaSincePosition = 0;
  private peakL = 0; // largest |sample| written to each output channel since the last position event (the level meter)
  private peakR = 0;
  private tpL = 0; // the same for the true peak: samples and the interpolated points between them
  private tpR = 0;
  private tpHist: Float32Array[] = []; // per channel: the last TP_TAPS - 1 samples of the previous quantum, then this one
  private highWater = HIGH_WATER_SECONDS * sampleRate;
  private dryFrom = -1; // context frame where the active version ran out of audio mid-play, or -1
  // Output clock check (see checkClock).
  private clockWall = -1; // Date.now() and currentFrame that lateness is measured from
  private clockFrame = 0;
  private clockWindowEnd = 0;
  private clockMinLate = Infinity; // most punctual render in this window
  private clockMaxBehind = 0; // latest render in this window, relative to the most punctual
  private clockHistory: number[] = []; // clockMaxBehind of the last three windows
  private clockLimit = Infinity; // nothing is reported until three windows have shown what is normal
  private lateWorst = 0; // worst render over the limit in this window, and where it was
  private lateId = 0;
  private lateFrame = 0;
  private lateQueued = 0;

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent<WorkletCommand>) => this.onCommand(e.data);
  }

  private emit(ev: WorkletEvent) {
    this.port.postMessage(ev);
  }

  private findTrack(id: number): { slot: Slot; index: number } | null {
    for (const slot of this.slots) {
      const index = slot.versions.findIndex((v) => v.id === id);
      if (index >= 0) return { slot, index };
    }
    return null;
  }

  private onCommand(cmd: WorkletCommand) {
    try { this.handleCommand(cmd); } catch (err) { this.emit({ type: "log", message: `worklet error in ${cmd.type}: ${(err as Error).stack ?? err}` }); }
  }

  private handleCommand(cmd: WorkletCommand) {
    switch (cmd.type) {
      case "source":
        this.source = cmd.port;
        this.source.onmessage = (e: MessageEvent<ChunkMessage>) => this.onChunk(e.data);
        break;
      case "add": {
        const track: Track = {
          id: cmd.id, channels: cmd.channels, totalFrames: cmd.totalFrames,
          chunks: [], readOffset: 0, queuedFrames: 0, consumed: 0, ended: false, pulling: false,
          gen: 0, awaitingSeekChunk: true, rate: cmd.rate, // no data yet: silence until the first chunk is latency, not a dropout
          rs: cmd.rate !== sampleRate ? createState(cmd.rate / sampleRate, cmd.channels, 0) : null,
        };
        const parent = cmd.versionOf !== undefined ? this.findTrack(cmd.versionOf) : null;
        if (parent) {
          parent.slot.versions.push(track);
          // Join at the slot's current position if it has already moved.
          const head = parent.slot.versions[parent.slot.active];
          if (head.consumed > 0) this.seekTrack(track, head.consumed);
        } else {
          this.slots.push({ versions: [track], active: 0 });
        }
        this.prime();
        break;
      }
      case "seek": {
        const slot = this.slots[0];
        if (!slot) break;
        for (const v of slot.versions) this.seekTrack(v, cmd.frame);
        this.prime();
        break;
      }
      case "switch":
        this.switchTo(cmd.id, -1);
        break;
      case "loop":
        this.loopTrack = cmd.track;
        break;
      case "play":
        this.playing = true;
        this.prime();
        break;
      case "pause":
        this.playing = false;
        this.dryFrom = -1;
        break;
      case "next":
        this.finishCurrent();
        break;
      case "goto":
        for (let n = 0; n < cmd.slots && this.slots.length > 1; n++) this.finishCurrent();
        break;
      case "clear":
        this.slots = [];
        this.playing = false;
        this.underruns = 0;
        this.dryFrom = -1;
        break;
    }
  }

  /** Flush a track and ask the decoder to resume exactly at `frame`. */
  private seekTrack(t: Track, frame: number) {
    t.chunks = [];
    t.readOffset = 0;
    t.queuedFrames = 0;
    t.consumed = frame;
    t.ended = false;
    t.pulling = false;
    t.gen++;
    t.awaitingSeekChunk = true;
    this.dryFrom = -1;
    if (t.rs) t.rs = createState(t.rate / sampleRate, t.channels, frame);
    const msg: PortMessage = { type: "seek", id: t.id, frame, gen: t.gen };
    this.source?.postMessage(msg);
  }

  /** Absolute playhead within a track, in the track's own frames. */
  private position(t: Track): number {
    return t.rs ? t.rs.base + Math.floor(t.rs.pos) : t.consumed;
  }

  /** Make version `id` audible at the current sample of its slot. */
  private switchTo(id: number, atQuantumFrame: number) {
    const found = this.findTrack(id);
    if (!found) return;
    const { slot, index } = found;
    const from = slot.versions[slot.active];
    const to = slot.versions[index];
    if (from === to) return;
    const frame = this.position(from);
    // In lockstep and holding data (or legitimately ended) → instant.
    const instant = to.consumed === frame && (to.queuedFrames > 0 || to.ended);
    if (!instant) this.seekTrack(to, frame);
    else if (to.rs) to.rs = createState(to.rate / sampleRate, to.channels, frame);
    slot.active = index;
    this.emit({ type: "switched", fromId: from.id, toId: to.id, frame, atQuantumFrame, instant });
    this.prime();
  }

  private onChunk(msg: ChunkMessage) {
    const found = this.findTrack(msg.id);
    if (!found) return;
    const t = found.slot.versions[found.index];
    if (msg.gen !== t.gen) return; // decoded before a seek; discard
    t.pulling = false;
    if (msg.type === "chunk") {
      if (t.awaitingSeekChunk) {
        t.awaitingSeekChunk = false;
        this.emit({ type: "seekApplied", id: t.id, gen: t.gen, frame: t.consumed, firstChunkPosition: msg.position });
      }
      t.chunks.push(msg.channels);
      t.queuedFrames += msg.frames;
    } else {
      t.ended = true;
    }
    this.prime();
  }

  /** Keep every version of the current and next slot filled to the high-water mark. */
  private prime() {
    if (!this.source) return;
    for (let i = 0; i < Math.min(2, this.slots.length); i++) {
      for (const t of this.slots[i].versions) {
        if (!t.ended && !t.pulling && t.queuedFrames < this.highWater) {
          t.pulling = true;
          const msg: PortMessage = { type: "pull", id: t.id, gen: t.gen };
          this.source.postMessage(msg);
        }
      }
    }
  }

  private finishCurrent() {
    this.dryFrom = -1;
    const slot = this.slots.shift();
    if (slot) { const t = slot.versions[slot.active]; this.emit({ type: "trackEnd", id: t.id, frames: t.consumed, reason: "skip" }); }
    if (this.slots.length === 0) {
      this.playing = false;
      this.emit({ type: "playlistEnd" });
    } else {
      const n = this.slots[0];
      this.emit({ type: "trackStart", id: n.versions[n.active].id, atQuantumFrame: -1, contextFrame: currentFrame });
      this.prime();
    }
  }

  /** Discard up to n frames from an inactive version so it stays in lockstep. */
  private advance(t: Track, n: number) {
    while (n > 0 && t.queuedFrames > 0) {
      const chunk = t.chunks[0];
      const avail = chunk[0].length - t.readOffset;
      const k = Math.min(avail, n);
      t.readOffset += k;
      t.queuedFrames -= k;
      t.consumed += k;
      n -= k;
      if (t.readOffset >= chunk[0].length) { t.chunks.shift(); t.readOffset = 0; }
    }
    // If n > 0 here the version has fallen behind; switchTo() will seek it.
  }

  /** Move frames from the chunk queue into the resampler buffer. */
  private pullInto(t: Track, rs: ResampleState) {
    while (rs.len < CAP && t.queuedFrames > 0) {
      const chunk = t.chunks[0];
      const n = Math.min(chunk[0].length - t.readOffset, CAP - rs.len);
      for (let c = 0; c < rs.buf.length; c++) rs.buf[c].set(chunk[Math.min(c, chunk.length - 1)].subarray(t.readOffset, t.readOffset + n), rs.len);
      rs.len += n;
      t.readOffset += n;
      t.queuedFrames -= n;
      t.consumed += n;
      if (t.readOffset >= chunk[0].length) { t.chunks.shift(); t.readOffset = 0; }
      if (rs.len >= needed(rs, 128)) break;
    }
  }

  /**
   * Render up to the end of the quantum through the resampler. Returns how
   * many output frames were written and why it stopped.
   */
  private renderResampled(slot: Slot, t: Track, out: Float32Array[], frame: number, quantum: number): { written: number; state: "ok" | "underrun" | "exhausted" } {
    const rs = t.rs!;
    const posBefore = rs.base + Math.floor(rs.pos);
    let written = 0;
    let state: "ok" | "underrun" | "exhausted" = "ok";
    while (frame + written < quantum) {
      if (rs.len < needed(rs, 1)) this.pullInto(t, rs);
      if (rs.len < needed(rs, 1)) {
        if (!t.ended) { state = "underrun"; break; }
        // Everything real has been rendered once the position passes the last frame.
        if (rs.base + Math.floor(rs.pos) >= t.consumed) { state = "exhausted"; break; }
        const need = needed(rs, 1);
        for (const b of rs.buf) b.fill(0, rs.len, need);
        rs.len = need;
      }
      renderSample(rs, out, frame + written);
      written++;
    }
    trim(rs);
    const delta = rs.base + Math.floor(rs.pos) - posBefore;
    if (delta > 0) for (const v of slot.versions) if (v !== t) this.advance(v, delta);
    return { written, state };
  }

  /** The active version has no audio for the rest of this quantum although it hasn't ended. */
  private ranDry(frame: number) {
    this.underruns++;
    if (this.dryFrom < 0) this.dryFrom = currentFrame + frame;
  }

  /** Audio is flowing again after running dry: report how long the playhead waited. */
  private resumed(t: Track, frame: number) {
    if (this.dryFrom < 0) return;
    const ms = ((currentFrame + frame - this.dryFrom) * 1000) / sampleRate;
    this.dryFrom = -1;
    this.emit({ type: "dry", id: t.id, frame: this.position(t), ms: Math.round(ms) });
  }

  /**
   * WebKit renders each block of output when the audio device (in another
   * process) asks for it, and plays silence for a block that isn't ready in
   * time, so a render that runs late is a gap however much audio is
   * buffered. How late renders normally run depends on the device and
   * browser: they come in bursts, and a context whose rate differs from the
   * device's skips a burst now and then (Chrome: 21 ms spread, 40 ms after a
   * skip). So each render's lateness against the most punctual one in its
   * window is compared with the middle of the last three windows' worst, and
   * a window with a render well past that is reported once, when it ends.
   */
  private checkClock() {
    const now = Date.now();
    const late = now - this.clockWall - ((currentFrame - this.clockFrame) * 1000) / sampleRate;
    // First render, or rendering had stopped (a suspended context): start over.
    if (this.clockWall < 0 || late - this.clockMinLate > 1000) { this.resetClock(now); return; }
    if (late < this.clockMinLate) this.clockMinLate = late;
    const behind = late - this.clockMinLate;
    if (behind > this.clockMaxBehind) this.clockMaxBehind = behind;
    if (behind > this.clockLimit && behind > this.lateWorst && this.playing) {
      const slot = this.slots[0];
      const t = slot ? slot.versions[slot.active] : null;
      if (t && !t.awaitingSeekChunk) { this.lateWorst = behind; this.lateId = t.id; this.lateFrame = this.position(t); this.lateQueued = t.queuedFrames; }
    }
    if (currentFrame < this.clockWindowEnd) return;
    if (this.lateWorst > 0) this.emit({ type: "late", id: this.lateId, frame: this.lateFrame, ms: Math.round(this.lateWorst), usualMs: Math.round(this.clockLimit - LATE_MARGIN_MS), queuedFrames: this.lateQueued });
    this.clockHistory.push(this.clockMaxBehind);
    if (this.clockHistory.length > 3) this.clockHistory.shift();
    if (this.clockHistory.length === 3) this.clockLimit = [...this.clockHistory].sort((a, b) => a - b)[1] + LATE_MARGIN_MS;
    this.nextClockWindow();
  }

  private resetClock(now: number) {
    this.clockWall = now;
    this.clockFrame = currentFrame;
    this.clockHistory = [];
    this.clockLimit = Infinity;
    this.nextClockWindow();
  }

  private nextClockWindow() {
    this.clockWindowEnd = currentFrame + CLOCK_WINDOW_SECONDS * sampleRate;
    this.clockMinLate = Infinity;
    this.clockMaxBehind = 0;
    this.lateWorst = 0;
  }

  /** Largest interpolated value between the samples of this quantum (see TP_PHASES). */
  private interPeak(c: number, x: Float32Array): number {
    const keep = TP_TAPS - 1, n = x.length;
    let h = this.tpHist[c];
    if (!h || h.length !== keep + n) h = this.tpHist[c] = new Float32Array(keep + n);
    else h.copyWithin(0, n, n + keep);
    h.set(x, keep);
    let max = 0;
    for (const taps of TP_PHASES) {
      for (let i = 0; i < n; i++) {
        let v = 0;
        for (let j = 0; j < TP_TAPS; j++) v += h[i + j] * taps[j];
        if (v < 0) v = -v;
        if (v > max) max = v;
      }
    }
    return max;
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    try { return this.render(outputs); } catch (err) {
      this.emit({ type: "log", message: `worklet error in process: ${(err as Error).stack ?? err}` });
      for (const ch of outputs[0]) ch.fill(0);
      return true;
    }
  }

  private render(outputs: Float32Array[][]): boolean {
    const out = outputs[0];
    const nOut = out.length;
    const quantum = out[0].length;
    for (let c = 0; c < nOut; c++) out[c].fill(0);
    this.checkClock();

    if (this.playing) {
      let frame = 0;
      while (frame < quantum) {
        const slot = this.slots[0];
        if (!slot) { this.playing = false; this.emit({ type: "playlistEnd" }); break; }
        const t = slot.versions[slot.active];

        if (t.rs) {
          const r = this.renderResampled(slot, t, out, frame, quantum);
          if (r.written > 0) this.resumed(t, frame);
          frame += r.written;
          if (r.state === "underrun") { if (!t.awaitingSeekChunk) this.ranDry(frame); break; }
          if (r.state === "ok") continue;
          // exhausted: fall through to the same end handling as the 1:1 path
        }

        if (t.queuedFrames === 0 || (t.rs && t.ended)) {
          if (t.ended) {
            if (this.loopTrack) {
              // Restart every version of this slot from sample 0. The decoder
              // round trip leaves a short silence; a gapless loop would need a
              // second decode position, which is a later refinement.
              this.emit({ type: "looped", id: t.id, frames: t.consumed });
              for (const v of slot.versions) this.seekTrack(v, 0);
              this.prime();
              break;
            }
            // Active version exhausted: roll into the next slot inside this same quantum.
            this.emit({ type: "trackEnd", id: t.id, frames: t.consumed, reason: "end" });
            this.slots.shift();
            this.dryFrom = -1;
            const n = this.slots[0];
            if (n) { this.emit({ type: "trackStart", id: n.versions[n.active].id, atQuantumFrame: frame, contextFrame: currentFrame + frame }); continue; }
            this.playing = false;
            this.emit({ type: "playlistEnd" });
            break;
          }
          // No data yet. Silence for the rest of the quantum. Right after a
          // seek this is expected latency, not an underrun.
          if (!t.awaitingSeekChunk) this.ranDry(frame);
          break;
        }

        if (t.rs) break; // resampled path already rendered this quantum
        this.resumed(t, frame);
        const chunk = t.chunks[0];
        const avail = chunk[0].length - t.readOffset;
        const n = Math.min(avail, quantum - frame);
        for (let c = 0; c < nOut; c++) {
          const src = chunk[Math.min(c, chunk.length - 1)];
          out[c].set(src.subarray(t.readOffset, t.readOffset + n), frame);
        }
        t.readOffset += n;
        t.queuedFrames -= n;
        t.consumed += n;
        frame += n;
        if (t.readOffset >= chunk[0].length) {
          t.chunks.shift();
          t.readOffset = 0;
        }
        for (const v of slot.versions) if (v !== t) this.advance(v, n);
      }
      this.prime();
      // Read-only: the meter looks at what was written, it never changes it.
      const l = out[0], r = out[nOut - 1];
      let pl = this.peakL, pr = this.peakR;
      for (let i = 0; i < quantum; i++) {
        const a = l[i] < 0 ? -l[i] : l[i]; if (a > pl) pl = a;
        const b = r[i] < 0 ? -r[i] : r[i]; if (b > pr) pr = b;
      }
      this.peakL = pl; this.peakR = pr;
      this.tpL = Math.max(this.tpL, pl, this.interPeak(0, l));
      this.tpR = Math.max(this.tpR, pr, this.interPeak(1, r));
    }

    if (++this.quantaSincePosition >= POSITION_EVERY_QUANTA) {
      this.quantaSincePosition = 0;
      const slot = this.slots[0];
      const t = slot ? slot.versions[slot.active] : null;
      this.emit({
        type: "position", id: t ? t.id : null, frame: t ? this.position(t) : 0,
        queuedFrames: t ? t.queuedFrames : 0, underruns: this.underruns, playing: this.playing,
        peak: [this.peakL, this.peakR], truePeak: [this.tpL, this.tpR],
      });
      this.peakL = this.peakR = this.tpL = this.tpR = 0;
    }
    return true;
  }
}

registerProcessor("playerr-processor", PlayerProcessor);
