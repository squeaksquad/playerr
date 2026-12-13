// Drives the decoder worker in Node with injected decoder failures and close
// races: a decoder that throws must resume sample-exactly, and a close that
// arrives mid-decode or mid-open must never free a decoder that is in use.
// Run: node scripts/test-decoder-worker.mjs
import { readFileSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
const say = (m) => writeSync(1, m + "\n"); // synchronous, so output survives a hang
const events = [];
globalThis.self = { postMessage: (e) => events.push(e) };
const { FlacStreamer } = await import("../src/engine/flac-streamer.ts");
await import("../src/engine/decoder.worker.ts");
const send = (m) => self.onmessage({ data: m });
const bytes = readFileSync("fixtures/long96.flac");
const file = new File([bytes], "long96.flac");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Channel by channel, so the hash covers the samples and not where the chunks happen to split.
const hashChunks = (chunks) => { const h = createHash("sha256"); for (let i = 0; i < (chunks[0]?.channels.length ?? 0); i++) for (const c of chunks) { const ch = c.channels[i]; h.update(Buffer.from(ch.buffer, ch.byteOffset, ch.byteLength)); } return h.digest("hex").slice(0, 16); };

// Reference: clean sequential decode straight from the streamer.
async function reference(fromSample = 0) {
  const st = await FlacStreamer.open({ size: bytes.length, read: async (a, b) => new Uint8Array(bytes.subarray(a, b)) });
  if (fromSample) await st.seek(fromSample);
  const chunks = []; for (let c; (c = await st.next());) chunks.push(c);
  st.free();
  return chunks;
}

let portSeq = 1, idSeq = 1;
/** Open a track on a fresh port and pull chunks until the end (or `limit`), like the worklet does. */
async function session({ seekTo = null, limit = Infinity, onChunk = () => {} } = {}) {
  const portId = portSeq++, id = idSeq++;
  const { port1, port2 } = new MessageChannel();
  const chunks = []; let ended = false, gen = 0;
  port2.onmessage = (e) => { const m = e.data; if (m.gen !== gen) return; if (m.type === "chunk") { chunks.push(m); onChunk(chunks.length, { port2, id }); if (chunks.length < limit) port2.postMessage({ type: "pull", id, gen }); } else ended = true; };
  send({ type: "attach", portId, port: port1 });
  if (seekTo !== null) { gen = 1; port2.postMessage({ type: "seek", id, frame: seekTo, gen }); }
  port2.postMessage({ type: "pull", id, gen });
  await send({ type: "open", id, source: { kind: "file", file }, portId });
  for (let t = 0; t < 400 && !ended && chunks.length < limit; t++) await sleep(10);
  return { id, portId, chunks, ended, port2 };
}
const contiguous = (chunks, start) => chunks.every((c, i) => c.position === (i ? chunks[i - 1].position + chunks[i - 1].frames : start));
let failures = 0;
const check = (name, ok, extra = "") => { say(`${ok ? "PASS" : "FAIL"} ${name}${extra ? ` (${extra})` : ""}`); if (!ok) failures++; };

const ref = await reference();
const refHash = hashChunks(ref);

// 1. Clean run through the worker matches the reference.
{ const r = await session(); check("clean decode matches reference", r.ended && hashChunks(r.chunks) === refHash && contiguous(r.chunks, 0), `${r.chunks.length} chunks`); }

// 2. next() throws once mid-stream: rebuilt, resumed, output identical.
{
  const orig = FlacStreamer.prototype.next; let calls = 0;
  FlacStreamer.prototype.next = function () { if (++calls === 2) { FlacStreamer.prototype.next = orig; return Promise.reject(new Error("Out of bounds memory access")); } return orig.call(this); };
  const before = events.length;
  const r = await session();
  FlacStreamer.prototype.next = orig;
  const logs = events.slice(before).filter((e) => e.type === "log" || e.type === "error");
  check("decode failure is rebuilt and output is sample-identical", r.ended && contiguous(r.chunks, 0) && hashChunks(r.chunks) === refHash && logs.some((e) => e.type === "log") && !logs.some((e) => e.type === "error"), logs.map((e) => e.message).join(" | "));
}

// 3. seek() throws once: rebuilt, the seek still lands exactly.
{
  const target = 1_234_567;
  const refSeek = await reference(target);
  const orig = FlacStreamer.prototype.seek; let calls = 0;
  FlacStreamer.prototype.seek = function (s) { if (++calls === 1) return Promise.reject(new Error("Out of bounds memory access")); return orig.call(this, s); };
  const r = await session({ seekTo: target });
  FlacStreamer.prototype.seek = orig;
  check("seek failure is rebuilt and lands on the target", r.ended && r.chunks[0]?.position === target && contiguous(r.chunks, target) && hashChunks(r.chunks) === hashChunks(refSeek), `first chunk at ${r.chunks[0]?.position}`);
}

// 4. A decoder that keeps failing is reported after the rebuild limit, not looped forever.
{
  const orig = FlacStreamer.prototype.next;
  FlacStreamer.prototype.next = () => Promise.reject(new Error("Out of bounds memory access"));
  const before = events.length;
  const r = await session({ limit: 1 });
  await sleep(300);
  FlacStreamer.prototype.next = orig;
  const errs = events.slice(before).filter((e) => e.type === "error"), logs = events.slice(before).filter((e) => e.type === "log");
  check("persistent failure stops after the rebuild limit", errs.length === 1 && logs.length === 3, `${logs.length} rebuilds, ${errs.length} error`);
}

// 5. close while a decode is in flight: free waits for the decode to finish.
{
  const origNext = FlacStreamer.prototype.next, origFree = FlacStreamer.prototype.free;
  let inFlight = false, freedWhileBusy = false, frees = 0;
  FlacStreamer.prototype.next = async function () { inFlight = true; await sleep(80); const c = await origNext.call(this); inFlight = false; return c; };
  FlacStreamer.prototype.free = function () { frees++; if (inFlight) freedWhileBusy = true; return origFree.call(this); };
  const portId = portSeq++, id = idSeq++;
  const { port1, port2 } = new MessageChannel();
  send({ type: "attach", portId, port: port1 });
  await send({ type: "open", id, source: { kind: "file", file }, portId });
  port2.postMessage({ type: "pull", id, gen: 0 });
  await sleep(20); // decode now in flight
  await send({ type: "close", id });
  await sleep(200);
  FlacStreamer.prototype.next = origNext; FlacStreamer.prototype.free = origFree;
  check("close during a decode frees once, after the decode", frees === 1 && !freedWhileBusy, `frees=${frees}, freedWhileBusy=${freedWhileBusy}`);
  port2.close();
}

// 6. close while the open is still in flight: the late decoder is freed and no session remains.
{
  const origOpen = FlacStreamer.open, origFree = FlacStreamer.prototype.free;
  let frees = 0;
  FlacStreamer.open = async (src) => { await sleep(60); return origOpen(src); };
  FlacStreamer.prototype.free = function () { frees++; return origFree.call(this); };
  const portId = portSeq++, id = idSeq++;
  const { port1, port2 } = new MessageChannel();
  const got = []; port2.onmessage = (e) => got.push(e.data);
  send({ type: "attach", portId, port: port1 });
  const opening = send({ type: "open", id, source: { kind: "file", file }, portId });
  await sleep(10);
  await send({ type: "close", id });
  await opening;
  port2.postMessage({ type: "pull", id, gen: 0 });
  await sleep(150);
  FlacStreamer.open = origOpen; FlacStreamer.prototype.free = origFree;
  check("close during open frees the late decoder and serves nothing", frees === 1 && got.length === 0, `frees=${frees}, messages=${got.length}`);
  port2.close();
}

say(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
