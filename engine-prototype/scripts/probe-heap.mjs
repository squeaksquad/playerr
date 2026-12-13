// Shows the wasm heap after decoding a file with and without the leak plug.
import { readFileSync } from "node:fs";
import { FLACDecoder } from "@wasm-audio-decoders/flac";
import { FlacStreamer } from "../src/engine/flac-streamer.ts";
const file = process.argv[2] ?? "fixtures/long96.flac";
const bytes = readFileSync(file);
const heap = (d) => (d._decoder._common.wasm.HEAP?.byteLength ?? d._decoder._common.wasm.memory?.buffer.byteLength) / 1048576;
// raw library, streaming in 2 MB slices
const raw = new FLACDecoder(); await raw.ready;
for (let o = 0; o < bytes.length; o += 2 << 20) await raw.decode(new Uint8Array(bytes.subarray(o, o + (2 << 20))));
await raw.flush();
console.log(`raw decoder heap after ${(bytes.length / 1048576).toFixed(1)} MB of input: ${heap(raw).toFixed(1)} MB`);
// streamer with the plug
const src = { size: bytes.length, read: async (a, b) => new Uint8Array(bytes.subarray(a, b)) };
const st = await FlacStreamer.open(src);
let n = 0; for (let ch; (ch = await st.next());) n += ch.frames;
console.log(`plugged streamer heap after decoding ${n} frames: ${heap(st.decoder ?? st["decoder"]).toFixed(1)} MB`);
