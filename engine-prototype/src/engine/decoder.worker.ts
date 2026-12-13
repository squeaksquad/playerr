/// <reference lib="webworker" />
// Decoder worker: one FlacStreamer per track. The worklet pulls; we decode one
// chunk per pull and push PCM straight to the worklet over a MessagePort. The
// main thread only sees metadata, seek confirmations and the MD5 verdict.

import SparkMD5 from "spark-md5";
import { FlacStreamer } from "./flac-streamer.ts";
import { openByteSource, type TrackSource } from "./sources.ts";
import type { ChunkMessage, PortMessage, WorkerCommand, WorkerEvent } from "./messages.ts";
import { Saver } from "./saver.ts";

interface Session {
  id: number;
  port: MessagePort;
  source: TrackSource; // kept to rebuild the decoder after a failure
  streamer: FlacStreamer;
  md5: SparkMD5.ArrayBuffer;
  gen: number; // current seek generation
  busy: boolean;
  pullRequested: boolean; // the worklet wants one chunk at the current generation
  pendingSeek: { frame: number; gen: number } | null;
  ended: boolean;
  closed: boolean; // closed while a decode or seek was running: freed when it finishes
  rebuilds: number; // decoder rebuilds since the last chunk that decoded cleanly
}

// A decoder that throws is rebuilt and resumed at the same sample this many
// times in a row before the track is reported as failed. Safari has trapped
// inside the wasm decoder ("out of bounds memory access") after scrubbing.
const MAX_REBUILDS = 3;

const sessions = new Map<number, Session>();
const post = (e: WorkerEvent) => (self as unknown as Worker).postMessage(e);
const saver = new Saver(post, (message) => post({ type: "log", id: -1, message }));

// One port per output. The worklet on that port multiplexes by track id.
const ports = new Map<number, MessagePort>();
// Pulls and seeks that arrive before a session finishes opening (WASM init is
// async), keyed by port and track so a late message from a torn-down output
// can't reach the same track opened again on a new one.
const earlyKey = (portId: number, id: number) => `${portId}:${id}`;
const earlyPulls = new Set<string>();
const earlySeeks = new Map<string, Extract<PortMessage, { type: "seek" }>>();
// Bumped on every close, so an open that finishes after its track was closed frees its decoder.
const closes = new Map<number, number>();

function attachPort(portId: number, port: MessagePort) {
  ports.set(portId, port);
  port.onmessage = (e: MessageEvent<PortMessage>) => {
    const m = e.data;
    const s = sessions.get(m.id);
    if (!s || s.port !== port) {
      if (m.type === "pull") earlyPulls.add(earlyKey(portId, m.id)); else earlySeeks.set(earlyKey(portId, m.id), m);
      return;
    }
    if (m.type === "seek") {
      s.pendingSeek = { frame: m.frame, gen: m.gen };
    } else {
      if (m.gen < s.gen) return; // stale pull from before a seek
      s.pullRequested = true;
    }
    void onPull(s);
  };
}

self.onmessage = async (ev: MessageEvent<WorkerCommand>) => {
  const msg = ev.data;
  try {
    if (msg.type === "save-share" || msg.type === "save-forget" || msg.type === "save-want" || msg.type === "save-keep" || msg.type === "save-off") {
      void saver.handle(msg);
    } else if (msg.type === "attach") {
      attachPort(msg.portId, msg.port);
    } else if (msg.type === "detach") {
      ports.get(msg.portId)?.close();
      ports.delete(msg.portId);
      for (const key of [...earlyPulls]) if (key.startsWith(`${msg.portId}:`)) earlyPulls.delete(key);
      for (const key of [...earlySeeks.keys()]) if (key.startsWith(`${msg.portId}:`)) earlySeeks.delete(key);
    } else if (msg.type === "open") {
      const port = ports.get(msg.portId);
      if (!port) throw new Error(`decoder worker has no port ${msg.portId}`);
      const closesAtOpen = closes.get(msg.id) ?? 0;
      const streamer = await FlacStreamer.open(await openByteSource(msg.source));
      if ((closes.get(msg.id) ?? 0) !== closesAtOpen) { streamer.free(); return; } // closed while opening
      const s: Session = { id: msg.id, port, source: msg.source, streamer, md5: new SparkMD5.ArrayBuffer(), gen: 0, busy: false, pullRequested: false, pendingSeek: null, ended: false, closed: false, rebuilds: 0 };
      sessions.set(msg.id, s);
      post({ type: "info", id: msg.id, info: streamer.layout.info, seekPoints: streamer.layout.seekTable.length });
      const key = earlyKey(msg.portId, msg.id);
      const early = earlySeeks.get(key);
      if (early) { earlySeeks.delete(key); s.pendingSeek = { frame: early.frame, gen: early.gen }; }
      if (earlyPulls.delete(key)) s.pullRequested = true;
      if (s.pullRequested || early) void onPull(s);
    } else if (msg.type === "close") {
      closes.set(msg.id, (closes.get(msg.id) ?? 0) + 1);
      const s = sessions.get(msg.id);
      if (s) {
        sessions.delete(msg.id);
        s.closed = true;
        // Freeing a decoder that a seek or decode is still using corrupts the wasm heap; onPull frees it when done.
        if (!s.busy) s.streamer.free();
      }
    }
  } catch (err) {
    post({ type: "error", id: "id" in msg ? msg.id : -1, message: (err as Error).message });
  }
};

async function onPull(s: Session) {
  if (s.busy || s.closed) return; // the finally block re-enters when work remains
  s.busy = true;
  try {
    for (;;) {
      try {
        if (!(await step(s))) return;
      } catch (err) {
        if (s.closed) return;
        if (s.rebuilds >= MAX_REBUILDS) { post({ type: "error", id: s.id, message: (err as Error).message }); return; }
        try { await rebuild(s, err as Error); } catch (rebuildErr) { post({ type: "error", id: s.id, message: (rebuildErr as Error).message }); return; }
      }
    }
  } finally {
    s.busy = false;
    if (s.closed) { try { s.streamer.free(); } catch { /* a decoder that failed may trap again */ } }
    else if (s.pendingSeek || s.pullRequested) void onPull(s);
  }
}

/** One seek or one decoded chunk. Returns false when there is nothing left to do for now. */
async function step(s: Session): Promise<boolean> {
  if (s.closed) return false;
  if (s.pendingSeek) {
    const target = s.pendingSeek;
    const r = await s.streamer.seek(target.frame);
    if (s.pendingSeek === target) s.pendingSeek = null; // a newer seek that arrived meanwhile stays pending
    s.gen = target.gen;
    s.ended = false;
    post({ type: "seeked", id: s.id, gen: target.gen, target: r.target, pointSample: r.point?.sample ?? null, byteOffset: r.point?.byteOffset ?? null, skipped: r.skipped, sequential: s.streamer.sequential });
    return true; // a pull for the new generation may already be waiting
  }
  if (s.ended) { s.pullRequested = false; return false; } // nothing left to serve until a seek
  if (!s.pullRequested) return false;
  s.pullRequested = false;
  const chunk = await s.streamer.next();
  if (s.closed) return false;
  if (s.pendingSeek) return true; // a seek arrived mid-decode; discard this chunk
  if (chunk) {
    s.rebuilds = 0;
    if (s.streamer.sequential) s.md5.append(s.streamer.interleaveInts(chunk).buffer as ArrayBuffer);
    const msg: ChunkMessage = { type: "chunk", id: s.id, gen: s.gen, channels: chunk.channels, frames: chunk.frames, position: chunk.position };
    s.port.postMessage(msg, chunk.channels.map((c) => c.buffer as ArrayBuffer));
    post({ type: "progress", id: s.id, framesDecoded: chunk.position + chunk.frames });
  } else {
    s.ended = true;
    s.port.postMessage({ type: "end", id: s.id, gen: s.gen } satisfies ChunkMessage);
    const known = s.streamer.layout.info.md5;
    if (!s.streamer.sequential) {
      post({ type: "done", id: s.id, framesDecoded: s.streamer.samplePosition, md5Computed: null, md5Match: null, md5Note: "unverified: stream was seeked" });
    } else if (/^0+$/.test(known)) {
      post({ type: "done", id: s.id, framesDecoded: s.streamer.samplePosition, md5Computed: s.md5.end(), md5Match: null, md5Note: "no MD5 in file" });
    } else {
      const computed = s.md5.end();
      post({ type: "done", id: s.id, framesDecoded: s.streamer.samplePosition, md5Computed: computed, md5Match: computed === known, md5Note: computed === known ? "verified" : `mismatch: ${computed}` });
    }
  }
  return false;
}

/**
 * Replace a decoder that threw with a fresh one and resume on the sample the
 * worklet expects next: the pending seek's target, or the next unsent frame.
 * The generation is unchanged, so the worklet takes the chunks as if nothing
 * happened.
 */
async function rebuild(s: Session, err: Error) {
  s.rebuilds++;
  // A failed seek leaves its target pending; a failed decode used up the worklet's one outstanding pull.
  const failedDecode = !s.pendingSeek;
  const resume = s.pendingSeek ?? { frame: s.streamer.samplePosition, gen: s.gen };
  const fresh = await FlacStreamer.open(await openByteSource(s.source));
  const broken = s.streamer;
  s.streamer = fresh;
  try { broken.free(); } catch { /* the broken instance may trap again */ }
  if (!s.pendingSeek) s.pendingSeek = resume;
  if (failedDecode) s.pullRequested = true;
  post({ type: "log", id: s.id, message: `decoder failed (${err.message}); rebuilt it and resumed at sample ${resume.frame}` });
}
