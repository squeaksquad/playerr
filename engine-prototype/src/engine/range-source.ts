// ByteSource over HTTP Range requests. This is what the real app hands the
// streamer: a share's audio URL. Size comes from a HEAD (or a 0-0 probe when
// HEAD is unavailable) unless the caller already knows it. Optional headers
// carry the share unlock proof.

import type { ByteSource } from "./flac-layout.ts";

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const offline = () => typeof navigator !== "undefined" && navigator.onLine === false;

export async function openRangeSource(url: string, headers: Record<string, string> = {}, fetchImpl: typeof fetch = fetch, knownSize?: number): Promise<ByteSource> {
  let size: number;
  const head = knownSize ? null : await fetchImpl(url, { method: "HEAD", headers });
  if (knownSize) {
    size = knownSize;
  } else if (head?.ok && head.headers.get("content-length")) {
    size = Number(head.headers.get("content-length"));
  } else {
    const probe = await fetchImpl(url, { headers: { ...headers, range: "bytes=0-0" } });
    const cr = probe.headers.get("content-range");
    if (probe.status !== 206 || !cr) throw new Error(`cannot determine size of ${url} (${probe.status})`);
    size = Number(cr.split("/")[1]);
    await probe.arrayBuffer();
  }
  if (!Number.isFinite(size) || size <= 0) throw new Error(`bad size for ${url}`);
  return {
    size,
    async read(start, end) {
      if (start >= end) return new Uint8Array(0);
      // Transient failures (rate limits, flaky links, edge hiccups) are retried
      // with backoff; the worklet has seconds of read-ahead to absorb it.
      let lastErr = "";
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          const r = await fetchImpl(url, { headers: { ...headers, range: `bytes=${start}-${end - 1}` } });
          if (r.status === 206) {
            const buf = new Uint8Array(await r.arrayBuffer());
            if (buf.length !== end - start) throw new Error(`short range read: wanted ${end - start}, got ${buf.length}`);
            return buf;
          }
          lastErr = `range request failed: ${r.status}`;
          if (r.status !== 429 && r.status < 500) break; // 4xx other than 429 will not get better
          const retryAfter = Number(r.headers.get("retry-after"));
          await new Promise((res) => setTimeout(res, (retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt)));
        } catch (e) {
          lastErr = (e as Error).message;
          if (offline()) break; // no connection: waiting won't bring the bytes
          await new Promise((res) => setTimeout(res, 500 * 2 ** attempt));
        }
      }
      throw new Error(`${lastErr} (${url})`);
    },
    // Like read(), but hands the bytes over as they arrive, so decoding can
    // start on the first few kilobytes and a seek can drop the rest. A request
    // that breaks part-way is resumed from the byte where it stopped.
    async *stream(start, end) {
      let pos = start, lastErr = "";
      for (let attempt = 0; attempt < 6; attempt++) {
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        try {
          const r = await fetchImpl(url, { headers: { ...headers, range: `bytes=${pos}-${end - 1}` } });
          if (r.status === 206 && r.body) {
            reader = r.body.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value.length > end - pos) throw new Error(`long range read: wanted ${end - pos} more bytes, got ${value.length}`);
              pos += value.length;
              attempt = 0; // progress: a later failure gets a fresh set of retries
              yield value;
            }
            if (pos === end) return;
            lastErr = `short range read: ${end - pos} bytes missing`;
          } else {
            lastErr = `range request failed: ${r.status}`;
            void r.body?.cancel();
            if (r.status !== 429 && r.status < 500) break; // 4xx other than 429 will not get better
            const retryAfter = Number(r.headers.get("retry-after"));
            if (retryAfter > 0) { await sleep(retryAfter * 1000); continue; }
          }
        } catch (e) {
          lastErr = (e as Error).message;
          if (offline()) break;
        } finally {
          // Also runs when the streamer stops early (a seek or a close), which stops the download.
          void reader?.cancel().catch(() => {});
        }
        await sleep(500 * 2 ** attempt);
      }
      throw new Error(`${lastErr} (${url})`);
    },
  };
}
