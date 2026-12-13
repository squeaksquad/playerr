import type { StreamInfo } from "./messages";

/** Parse the FLAC STREAMINFO block from the first bytes of a file. */
export function parseStreamInfo(bytes: Uint8Array): StreamInfo {
  if (bytes.length < 42) throw new Error("File too short to be FLAC");
  if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== "fLaC") {
    throw new Error("Not a native FLAC stream (missing fLaC marker)");
  }
  let o = 4;
  // Walk metadata blocks until STREAMINFO (type 0). It is required to be first.
  const header = bytes[o];
  const type = header & 0x7f;
  const len = (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3];
  if (type !== 0 || len !== 34) throw new Error("First metadata block is not STREAMINFO");
  o += 4;
  const b = bytes.subarray(o, o + 34);
  const minBlockSize = (b[0] << 8) | b[1];
  const maxBlockSize = (b[2] << 8) | b[3];
  const sampleRate = (b[10] << 12) | (b[11] << 4) | (b[12] >> 4);
  const channels = ((b[12] >> 1) & 0x07) + 1;
  const bitDepth = (((b[12] & 0x01) << 4) | (b[13] >> 4)) + 1;
  // 36-bit total samples: low nibble of b[13] then b[14..17]
  const totalSamples =
    (b[13] & 0x0f) * 2 ** 32 + (((b[14] << 24) >>> 0) + (b[15] << 16) + (b[16] << 8) + b[17]);
  let md5 = "";
  for (let i = 18; i < 34; i++) md5 += b[i].toString(16).padStart(2, "0");
  return { sampleRate, channels, bitDepth, totalSamples, md5, minBlockSize, maxBlockSize };
}
