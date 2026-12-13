// Seeks to random and edge-case sample positions and checks that the PCM the
// streamer yields after each seek is identical to ffmpeg's sequential decode
// at that exact sample. Run: node scripts/verify-seek.mjs fixtures/long96.flac
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { FlacStreamer } from "../src/engine/flac-streamer.ts";

const file = process.argv[2] ?? "fixtures/long96.flac";
const bytes = readFileSync(file);
const src = { size: bytes.length, read: async (a, b) => new Uint8Array(bytes.subarray(a, b)) };
const st = await FlacStreamer.open(src);
const { info, seekTable } = st.layout;
const bps = info.bitDepth, nb = bps / 8, nch = info.channels;
const ref = execSync(`ffmpeg -loglevel error -i "${file}" -f s${bps}le -`, { maxBuffer: 1 << 30 });
const refInt = (frame, ch) => {
  const p = (frame * nch + ch) * nb;
  let v = 0; for (let b = nb - 1; b >= 0; b--) v = (v << 8) | ref[p + b];
  const s = 1 << (bps - 1); return v >= s ? v - 2 * s : v;
};
console.log(`${file}: ${info.sampleRate} Hz / ${bps}-bit / ${nch} ch, ${info.totalSamples} frames, ${seekTable.length} seek points`);

const scale = 2 ** (bps - 1);
const targets = [0, 1, 127, 128, 4095, 4096, ...seekTable.slice(1, 4).map((p) => p.sample), ...seekTable.slice(1, 4).map((p) => p.sample - 1), info.totalSamples - 1000, info.totalSamples - 1];
for (let i = 0; i < 12; i++) targets.push(Math.floor(Math.random() * info.totalSamples));

let fail = 0;
for (const target of targets) {
  const t0 = performance.now();
  const r = await st.seek(target);
  const chunk = await st.next();
  const ms = (performance.now() - t0).toFixed(1);
  if (!chunk) { console.log(`  seek ${target}: no audio after seek`); fail++; continue; }
  let bad = -1;
  const n = Math.min(chunk.frames, 8192);
  for (let f = 0; f < n && bad < 0; f++) for (let c = 0; c < nch; c++) {
    if (Math.round(chunk.channels[c][f] * scale) !== refInt(target + f, c)) { bad = f; break; }
  }
  const ok = chunk.position === target && bad < 0;
  if (!ok) fail++;
  console.log(`  seek ${String(target).padStart(9)}: ${ok ? "OK " : "BAD"} via ${r.point ? "point@" + r.point.sample : "restart"} skip ${r.skipped}, chunk.position ${chunk.position}, ${n} frames compared${bad >= 0 ? ", first mismatch at +" + bad : ""}, ${ms} ms`);
}
console.log(fail ? `FAILED: ${fail} of ${targets.length}` : `all ${targets.length} seeks exact`);
process.exit(fail ? 1 : 0);
