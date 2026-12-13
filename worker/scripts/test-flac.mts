// Decode FLAC fixtures with src/flac.ts and check the PCM against the STREAMINFO MD5
// and against `flac -d` output. Usage: node scripts/test-flac.mts <file.flac>...
import { createHash } from "node:crypto";
import { readFileSync, mkdtempSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeFlac } from "../src/flac.ts";

let failed = 0;
for (const f of process.argv.slice(2)) {
  const bytes = readFileSync(f);
  const md5 = createHash("md5"); const parts: Uint8Array[] = []; let n = 0;
  const t0 = performance.now();
  const stream = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < bytes.length; i += 65536) c.enqueue(new Uint8Array(bytes.subarray(i, i + 65536))); c.close(); } });
  try {
    const info = await decodeFlac(stream, () => {}, (p) => { md5.update(p); parts.push(p); n += p.length; });
    const ms = performance.now() - t0;
    const got = md5.digest("hex");
    // Reference: flac -d --force-raw-format to signed little-endian raw.
    const dir = mkdtempSync(join(tmpdir(), "flac-"));
    const raw = join(dir, "out.raw");
    execFileSync("flac", ["-d", "-s", "--force-raw-format", "--endian=little", "--sign=signed", "-o", raw, f]);
    const ref = readFileSync(raw);
    const mine = Buffer.concat(parts);
    const same = ref.equals(mine);
    const ok = got === info.md5 && same;
    if (!ok) failed++;
    const secs = info.totalSamples / info.sampleRate;
    console.log(`${ok ? "ok  " : "FAIL"} ${f}  ${info.sampleRate} Hz ${info.bitsPerSample}-bit ${info.channels} ch  md5 ${got === info.md5 ? "match" : "MISMATCH"}  vs flac -d ${same ? "identical" : "DIFFERENT"}  ${ms.toFixed(0)} ms for ${secs.toFixed(1)} s (${(secs * 1000 / ms).toFixed(0)}x)`);
  } catch (e) { failed++; console.log(`FAIL ${f}  ${(e as Error).message}`); }
}
process.exit(failed ? 1 : 0);
