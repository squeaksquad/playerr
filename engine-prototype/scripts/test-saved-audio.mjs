// Saving audio on the device, in Node with Cache Storage and the audio route
// faked: what gets downloaded while listening, playback from saved chunks
// (whole or partial) matching a network decode, keeping and removing a link,
// expiry of links nobody listened to, links that stop working, switching
// saving off, and a full disk. Run: node scripts/test-saved-audio.mjs
import { readFileSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";

const say = (m) => writeSync(1, m + "\n");
let failures = 0;
const check = (name, ok, extra = "") => { say(`${ok ? "PASS" : "FAIL"} ${name}${extra ? ` (${extra})` : ""}`); if (!ok) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Cache Storage, in memory ----
const store = new Map();
let putFailure = null;
const url = (req) => new URL(typeof req === "string" ? req : req.url, "https://playerr.test").href;
const memCache = {
  async match(req) { const e = store.get(url(req)); return e ? new Response(e.slice()) : undefined; },
  async put(req, res) { if (putFailure) throw putFailure; store.set(url(req), new Uint8Array(await res.arrayBuffer())); },
  async delete(req) { return store.delete(url(req)); },
  async keys() { return [...store.keys()].map((u) => new Request(u)); },
};
globalThis.caches = { open: async () => memCache };

const { CHUNK_BYTES, chunkCount, audioCache } = await import("../src/engine/audio-cache.ts");
const { Saver } = await import("../src/engine/saver.ts");
const { openByteSource } = await import("../src/engine/sources.ts");
const { FlacStreamer } = await import("../src/engine/flac-streamer.ts");

// ---- the audio route: every version serves the fixture ----
const bytes = readFileSync("fixtures/long96.flac");
const size = bytes.length; // 2 chunks
const requests = []; // [versionId, start, end]
let networkDown = false;
globalThis.fetch = async (u, init = {}) => {
  if (networkDown) throw new TypeError("network down");
  const id = String(u).split("/").pop();
  const m = /bytes=(\d+)-(\d+)/.exec(init.headers?.range ?? "");
  if (!m) return new Response(null, { status: 200, headers: { "content-length": String(size) } });
  const start = Number(m[1]), end = Number(m[2]) + 1;
  requests.push([id, start, end]);
  return new Response(bytes.subarray(start, end), { status: 206, headers: { "content-length": String(end - start), "content-range": `bytes ${start}-${end - 1}/${size}` } });
};

const target = (id) => ({ id, size, url: `https://playerr.test/s/token/audio/${id}`, headers: {} });
const chunksOf = (id) => [...store.keys()].filter((k) => k.includes(`/audio/${id}/`)).length;
const shareRecord = (key) => { const b = store.get(`https://saved.playerr.invalid/v1/share/${key}`); return b && JSON.parse(new TextDecoder().decode(b)); };
const opened = (key, ids, title = "Album") => ({ type: "save-share", key, path: `/s/${key}-token`, manifest: { album: { title } }, versions: ids.map(target) });
const statuses = [];
const saver = new Saver((s) => statuses.push(s), (m) => say(`  log: ${m}`), { listenDelayMs: 0 });
// The latest status once the saver has stopped downloading and gone quiet for 300 ms.
const settle = async () => {
  let seen = -1;
  for (let i = 0; i < 100; i++) {
    await sleep(300);
    if (!saver["running"] && statuses.length === seen) break;
    seen = statuses.length;
  }
  return statuses.at(-1);
};
const hash = (chunks) => { const h = createHash("sha256"); for (let c = 0; c < 2; c++) for (const ch of chunks) h.update(Buffer.from(ch.channels[c].buffer, ch.channels[c].byteOffset, ch.channels[c].byteLength)); return h.digest("hex").slice(0, 16); };
const decode = async (source) => { const st = await FlacStreamer.open(await openByteSource(source)); const out = []; for (let c; (c = await st.next());) out.push(c); st.free(); return out; };
const reference = hash(await decode({ kind: "file", file: new File([bytes], "long96.flac") }));

// 1. While listening, the wanted versions are saved chunk by chunk, and nothing else.
{
  await saver.handle(opened("K", ["A", "B", "C"]));
  const first = await settle();
  await saver.handle({ type: "save-want", key: "K", versionIds: ["A"] });
  const s = await settle();
  check("status before saving counts the whole link", first?.totalBytes === 3 * size && first.savedBytes === 0 && !first.kept, JSON.stringify(first));
  check("listening saves the playing version, and only it", chunksOf("A") === chunkCount(size) && chunksOf("B") === 0 && chunksOf("C") === 0 && s.savedBytes === size, `A ${chunksOf("A")}, B ${chunksOf("B")}, C ${chunksOf("C")}, saved ${s.savedBytes}`);
  check("saving A took one request per chunk", requests.filter(([id]) => id === "A").length === chunkCount(size), JSON.stringify(requests));
  check("a link that isn't kept stores no path or manifest", !("path" in shareRecord("K")) && !("manifest" in shareRecord("K")), JSON.stringify(shareRecord("K")));
}

// 2. A saved version plays with no network at all, bit-identical.
{
  networkDown = true;
  const before = requests.length;
  let got;
  try { got = hash(await decode({ kind: "url", url: target("A").url, saved: { id: "A", size } })); } catch (e) { got = e.message; }
  networkDown = false;
  check("a saved version decodes offline, identical to the file", got === reference && requests.length === before, `hash ${got}`);
}

// 3. A partly saved version reads its saved chunk, then the network for the rest.
{
  const cache = await audioCache();
  await cache.writeChunk({ id: "P", size }, 0, bytes.subarray(0, CHUNK_BYTES));
  const before = requests.length;
  const got = hash(await decode({ kind: "url", url: target("P").url, saved: { id: "P", size } }));
  const net = requests.slice(before);
  check("a partly saved version decodes identically, fetching only what isn't saved", got === reference && net.length > 0 && net.every(([id, start]) => id === "P" && start >= CHUNK_BYTES), JSON.stringify(net));
}

// 4. Keeping a link saves every version; no longer keeping it deletes all but what's being listened to.
{
  await saver.handle({ type: "save-keep", key: "K", keep: true });
  const kept = await settle();
  check("keeping a link saves every version", kept.kept && kept.savedBytes === 3 * size && ["A", "B", "C"].every((id) => chunksOf(id) === chunkCount(size)), JSON.stringify(kept));
  check("a kept link stores its path and manifest, to open offline", shareRecord("K").path === "/s/K-token" && shareRecord("K").manifest?.album?.title === "Album", JSON.stringify(shareRecord("K")));
  await saver.handle(opened("K", ["A", "B", "C"], "Album (renamed)"));
  check("opening a kept link again refreshes its manifest", shareRecord("K").manifest?.album?.title === "Album (renamed)", JSON.stringify(shareRecord("K")?.manifest));
  await saver.handle({ type: "save-want", key: "K", versionIds: ["B"] });
  await saver.handle({ type: "save-keep", key: "K", keep: false });
  const after = await settle();
  check("removing a kept link deletes its versions except the one playing", !after.kept && chunksOf("A") === 0 && chunksOf("B") === chunkCount(size) && chunksOf("C") === 0, `A ${chunksOf("A")}, B ${chunksOf("B")}, C ${chunksOf("C")}`);
  check("a link no longer kept drops its path and manifest", !("path" in shareRecord("K")) && !("manifest" in shareRecord("K")), JSON.stringify(shareRecord("K")));
}

// 5. Opening a link deletes what was saved for links nobody listened to in 3 days, unless they're kept.
{
  const cache = await audioCache();
  const day = 86_400_000;
  for (const id of ["E", "F"]) for (let i = 0; i < chunkCount(size); i++) await cache.writeChunk({ id, size }, i, bytes.subarray(i * CHUNK_BYTES, Math.min(size, (i + 1) * CHUNK_BYTES)));
  await cache.putShare({ key: "OLD", kept: false, lastListened: Date.now() - 4 * day, versions: [{ id: "E", size }] });
  await cache.putShare({ key: "KEPT", kept: true, lastListened: Date.now() - 40 * day, versions: [{ id: "F", size }] });
  await saver.handle(opened("NEW", ["G"]));
  check("an old temporary link loses its saved tracks and its record", chunksOf("E") === 0 && !shareRecord("OLD"), `E ${chunksOf("E")}`);
  check("a kept link keeps them however old", chunksOf("F") === chunkCount(size) && !!shareRecord("KEPT"), `F ${chunksOf("F")}`);
  check("a link listened to today keeps what it saved", chunksOf("B") === chunkCount(size), `B ${chunksOf("B")}`);
}

// 6. A link that stops working takes its saved tracks with it, except those another live link uses.
{
  const cache = await audioCache();
  await cache.putShare({ key: "OTHER", kept: false, lastListened: Date.now(), versions: [{ id: "B", size }] });
  await saver.handle(opened("K", ["A", "B", "C"]));
  await saver.handle({ type: "save-want", key: "K", versionIds: ["C"] });
  await settle();
  await saver.handle({ type: "save-forget", key: "K" });
  check("a dead link's saved tracks are deleted", chunksOf("C") === 0 && !shareRecord("K"), `C ${chunksOf("C")}`);
  check("a track another live link uses stays", chunksOf("B") === chunkCount(size), `B ${chunksOf("B")}`);
}

// 7. Switching saving off deletes every temporary save on the device, and nothing kept.
{
  await saver.handle({ type: "save-off" });
  check("switching saving off deletes temporary saves and keeps kept ones", chunksOf("B") === 0 && chunksOf("P") === 0 && chunksOf("F") === chunkCount(size), `B ${chunksOf("B")}, P ${chunksOf("P")}, F ${chunksOf("F")}`);
}

// 8. A disk that fills up stops saving and says so; asking to keep again tries again.
{
  await saver.handle(opened("FULL", ["H"]));
  putFailure = new DOMException("quota", "QuotaExceededError");
  await saver.handle({ type: "save-want", key: "FULL", versionIds: ["H"] });
  const s = await settle();
  check("a full disk stops saving and is reported", s.key === "FULL" && s.full && chunksOf("H") === 0 && !s.saving, JSON.stringify(s));
  putFailure = null;
  await saver.handle({ type: "save-keep", key: "FULL", keep: true });
  const again = await settle();
  check("with space again, keeping saves", !again.full && again.kept && chunksOf("H") === chunkCount(size), JSON.stringify(again));
}

say(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
