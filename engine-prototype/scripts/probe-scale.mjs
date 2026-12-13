import { FLACDecoder } from "@wasm-audio-decoders/flac";
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
const f = process.argv[2], bps = +process.argv[3];
const d = new FLACDecoder(); await d.ready;
const out = await d.decodeFile(new Uint8Array(readFileSync(f)));
const raw = execSync(`ffmpeg -loglevel error -i ${f} -f s${bps}le -`, { maxBuffer: 1 << 28 });
const bytes = bps / 8;
const readInt = (i) => { let v = 0; for (let b = bytes - 1; b >= 0; b--) v = (v << 8) | raw[i * bytes + b]; const s = 1 << (bps - 1); return v >= s ? v - 2 * s : v; };
let maxErrA = 0, maxErrB = 0;
const n = out.samplesDecoded, ch = out.channelData.length;
for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) {
  const t = readInt(i * ch + c), fl = out.channelData[c][i];
  maxErrA = Math.max(maxErrA, Math.abs(fl * 2 ** (bps - 1) - t));
  maxErrB = Math.max(maxErrB, Math.abs(fl * (2 ** (bps - 1) - 1) - t));
}
console.log({ file: f, samples: n, bitDepth: out.bitDepth, first: [readInt(0), out.channelData[0][0], out.channelData[0][0] * 2 ** (bps - 1)], maxErr_pow2: maxErrA, maxErr_pow2minus1: maxErrB });
