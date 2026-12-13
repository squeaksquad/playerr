// Drives the HTTP Range source against a fake server: the decoder must start
// on the first bytes of a request instead of waiting for all of it, a response
// that breaks part-way must resume where it stopped, a seek must stop the
// download in flight, and the PCM must match a whole-read decode throughout.
// Run: node scripts/test-range-source.mjs
import { readFileSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { FlacStreamer } from "../src/engine/flac-streamer.ts";
import { openRangeSource } from "../src/engine/range-source.ts";

const say = (m) => writeSync(1, m + "\n");
const bytes = readFileSync("fixtures/long96.flac");
let failures = 0;
const check = (name, ok, extra = "") => { say(`${ok ? "PASS" : "FAIL"} ${name}${extra ? ` (${extra})` : ""}`); if (!ok) failures++; };
// Channel by channel, so the hash covers the samples and not where the chunks happen to split.
const hashChunks = (chunks) => { const h = createHash("sha256"); for (let i = 0; i < (chunks[0]?.channels.length ?? 0); i++) for (const c of chunks) { const ch = c.channels[i]; h.update(Buffer.from(ch.buffer, ch.byteOffset, ch.byteLength)); } return h.digest("hex").slice(0, 16); };
const drain = async (st) => { const chunks = []; for (let c; (c = await st.next());) chunks.push(c); return chunks; };

/** Whole-read decode from `fromSample` to the end: the reference. */
async function reference(fromSample = 0) {
  const st = await FlacStreamer.open({ size: bytes.length, read: async (a, b) => new Uint8Array(bytes.subarray(a, b)) });
  if (fromSample) await st.seek(fromSample);
  const chunks = await drain(st);
  st.free();
  return chunks;
}

/**
 * Fake audio route for the fixture. Bodies arrive 16 KB at a time, only as
 * fast as they are read. `fate(n)` shapes Range request n (0 is the layout
 * read): { breakAfter } drops the connection after that many bytes,
 * { status, headers } answers with an error.
 */
function server(fate = () => ({})) {
  const log = { ranges: [], sent: [], cancels: 0 };
  const fetchImpl = async (_url, init = {}) => {
    if (init.method === "HEAD") return new Response(null, { status: 200, headers: { "content-length": String(bytes.length) } });
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(init.headers.range);
    const start = Number(a), end = Number(b) + 1;
    const n = log.ranges.push([start, end]) - 1;
    log.sent[n] = 0;
    const f = fate(n);
    if (f.status) return new Response("error", { status: f.status, headers: f.headers ?? {} });
    const stop = f.breakAfter !== undefined ? start + f.breakAfter : end;
    let pos = start;
    const body = new ReadableStream({
      pull(ctrl) {
        if (pos >= stop) { if (stop < end) ctrl.error(new Error("connection reset")); else ctrl.close(); return; }
        const next = Math.min(pos + 16 * 1024, stop);
        ctrl.enqueue(new Uint8Array(bytes.subarray(pos, next)));
        log.sent[n] += next - pos;
        pos = next;
      },
      cancel() { log.cancels++; },
    }, { highWaterMark: 0 });
    return new Response(body, { status: 206, headers: { "content-length": String(end - start), "content-range": `bytes ${start}-${end - 1}/${bytes.length}` } });
  };
  return { fetchImpl, log };
}

const ref = await reference();
const refHash = hashChunks(ref);

// 1. The first audio comes from the first bytes of a request; the whole decode matches.
{
  const { fetchImpl, log } = server();
  const st = await FlacStreamer.open(await openRangeSource("http://fake/audio", {}, fetchImpl));
  const first = await st.next();
  const sentForFirst = log.sent[1];
  const chunks = [first, ...(await drain(st))];
  st.free();
  check("streamed decode matches a whole-read decode", hashChunks(chunks) === refHash && chunks.reduce((n, c) => n + c.frames, 0) === st.layout.info.totalSamples, `${chunks.length} chunks, ${log.ranges.length} requests`);
  check("first audio needs only the start of a request", sentForFirst < 128 * 1024, `${(sentForFirst / 1024).toFixed(0)} KB of a ${((log.ranges[1][1] - log.ranges[1][0]) / 1024).toFixed(0)} KB request`);
}

// 2. A connection that drops part-way is resumed from the byte where it stopped.
{
  const { fetchImpl, log } = server((n) => (n === 1 ? { breakAfter: 300_000 } : {}));
  const st = await FlacStreamer.open(await openRangeSource("http://fake/audio", {}, fetchImpl));
  const chunks = await drain(st);
  st.free();
  const resumedAt = log.ranges[2]?.[0] - log.ranges[1][0];
  check("dropped connection resumes where it stopped", hashChunks(chunks) === refHash && resumedAt === 300_000, `second request starts ${resumedAt} bytes in`);
}

// 3. A seek stops the request in flight and lands exactly.
{
  const target = 1_234_567;
  const refSeek = await reference(target);
  const { fetchImpl, log } = server();
  const st = await FlacStreamer.open(await openRangeSource("http://fake/audio", {}, fetchImpl));
  await st.next(); // a 2 MB request is now part-way through
  const cancelsBefore = log.cancels;
  await st.seek(target);
  const chunks = await drain(st);
  st.free();
  check("seek cancels the download in flight", log.cancels === cancelsBefore + 1 && log.sent[1] < 256 * 1024, `request 1 stopped after ${(log.sent[1] / 1024).toFixed(0)} KB`);
  check("seek from a stream lands exactly", chunks[0]?.position === target && hashChunks(chunks) === hashChunks(refSeek), `first chunk at ${chunks[0]?.position}`);
}

// 4. Rate limiting is retried after Retry-After; a 404 is not retried.
{
  const { fetchImpl, log } = server((n) => (n === 1 ? { status: 429, headers: { "retry-after": "1" } } : {}));
  const st = await FlacStreamer.open(await openRangeSource("http://fake/audio", {}, fetchImpl));
  const t0 = performance.now();
  const first = await st.next();
  const waited = performance.now() - t0;
  st.free();
  check("429 is retried after Retry-After", first?.position === 0 && waited >= 950 && log.ranges[2]?.[0] === log.ranges[1][0], `${waited.toFixed(0)} ms`);
}
{
  const { fetchImpl, log } = server((n) => (n >= 1 ? { status: 404 } : {}));
  const st = await FlacStreamer.open(await openRangeSource("http://fake/audio", {}, fetchImpl));
  const err = await st.next().then(() => null, (e) => e);
  st.free();
  check("404 fails without retrying", /404/.test(err?.message ?? "") && log.ranges.length === 2, err?.message);
}

say(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
