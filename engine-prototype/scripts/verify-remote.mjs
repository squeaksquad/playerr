// Streams a shared track from a running Playerr Worker through the real
// decoder over HTTP Range requests, verifies the PCM MD5 against
// STREAMINFO, then seeks and checks the post-seek PCM against a local
// sequential decode. Run: node scripts/verify-remote.mjs <share-url> [versionId]
import SparkMD5 from "spark-md5";
import { FlacStreamer } from "../src/engine/flac-streamer.ts";
import { openRangeSource } from "../src/engine/range-source.ts";

const shareUrl = process.argv[2];
if (!shareUrl) { console.error("usage: node scripts/verify-remote.mjs <share-url> [versionId]"); process.exit(2); }
const manifest = await (await fetch(`${shareUrl}/manifest`)).json();
if (manifest.error) { console.error("share:", manifest.error); process.exit(1); }
const versionId = process.argv[3] ?? manifest.tracks[0].versions.at(-1).id;
const audioUrl = `${shareUrl}/audio/${versionId}`;
let requests = 0, bytes = 0;
const countingFetch = async (url, init) => { requests++; const r = await fetch(url, init); if (init?.headers?.range) bytes += Number(r.headers.get("content-length") ?? 0); return r; };

const src = await openRangeSource(audioUrl, {}, countingFetch);
console.log(`${audioUrl}\n  object size ${src.size} bytes`);
const st = await FlacStreamer.open(src);
const { info, seekTable } = st.layout;
console.log(`  ${info.sampleRate} Hz / ${info.bitDepth}-bit / ${info.channels} ch, ${info.totalSamples} frames, ${seekTable.length} seek points, STREAMINFO md5 ${info.md5}`);

// Sequential full decode over Range requests + MD5.
const md5 = new SparkMD5.ArrayBuffer();
const local = []; // keep chunks to compare after seeks
let frames = 0;
for (let ch; (ch = await st.next());) { md5.append(st.interleaveInts(ch).buffer); local.push(ch); frames += ch.frames; }
const computed = md5.end();
const ok = computed === info.md5 && frames === info.totalSamples;
console.log(`  streamed ${frames} frames in ${requests} requests (${(bytes / 1024).toFixed(0)} KiB of ranges); MD5 ${ok ? "VERIFIED" : "MISMATCH " + computed}`);

// Seek checks against the sequential decode.
const sampleAt = (frame, c) => { let base = 0; for (const ch of local) { if (frame < base + ch.frames) return ch.channels[c][frame - base]; base += ch.frames; } return NaN; };
let fails = 0;
for (const target of [0, 12345, Math.floor(info.totalSamples / 2), info.totalSamples - 1]) {
  const before = requests;
  await st.seek(target);
  const ch = await st.next();
  let bad = -1;
  for (let f = 0; f < Math.min(ch.frames, 4096) && bad < 0; f++) for (let c = 0; c < info.channels; c++) if (ch.channels[c][f] !== sampleAt(target + f, c)) { bad = f; break; }
  const good = ch.position === target && bad < 0;
  if (!good) fails++;
  console.log(`  seek ${String(target).padStart(8)}: ${good ? "OK " : "BAD"} position ${ch.position}, ${requests - before} range requests`);
}
console.log(ok && !fails ? "remote streaming verified" : "REMOTE STREAMING FAILED");
process.exit(ok && !fails ? 0 : 1);
