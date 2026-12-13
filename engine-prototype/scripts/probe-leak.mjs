// Feeds one file through a single decoder N times and reports process RSS growth,
// with and without the input-buffer leak plug. Run: node scripts/probe-leak.mjs <file> [passes]
import { readFileSync } from "node:fs";
import { FLACDecoder } from "@wasm-audio-decoders/flac";
import { plugInputLeak } from "../src/engine/flac-streamer.ts";
const bytes = readFileSync(process.argv[2]); const passes = Number(process.argv[3] ?? 20);
async function run(plug) {
  const d = new FLACDecoder(); await d.ready; if (plug) plugInputLeak(d);
  global.gc?.(); const before = process.memoryUsage().rss;
  for (let p = 0; p < passes; p++) { for (let o = 0; o < bytes.length; o += 2 << 20) await d.decode(new Uint8Array(bytes.subarray(o, o + (2 << 20)))); await d.flush(); }
  global.gc?.(); const after = process.memoryUsage().rss;
  d.free();
  return ((after - before) / 1048576).toFixed(0);
}
console.log(`input ${(bytes.length * passes / 1048576).toFixed(0)} MB total over ${passes} passes`);
console.log(`without plug: RSS grew ${await run(false)} MB`);
console.log(`with plug:    RSS grew ${await run(true)} MB`);
