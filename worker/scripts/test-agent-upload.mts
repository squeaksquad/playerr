// The MCP create_album / create_upload / finalize_upload / list_uploads flow,
// end to end in Node against local D1 and R2 (wrangler's getPlatformProxy,
// in a throwaway directory). The ingest container is a fake that records what
// it was sent; the presigned PUT is simulated by writing the object to R2.
//
//   node scripts/test-agent-upload.mts
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getPlatformProxy } from "wrangler";
import { mcpHandler } from "../src/mcp.ts";
import { api } from "../src/api.ts";
import { AGENT_UPLOAD_MAX_BYTES, sweepAgentUploads } from "../src/ingest.ts";
import { presignUrl } from "../src/presign.ts";
import { internalAdminRequest } from "../src/auth.ts";

let failed = 0, passed = 0;
function check(name: string, ok: unknown, detail?: unknown) {
  if (ok) { passed++; console.log(`ok   ${name}`); }
  else { failed++; console.log(`FAIL ${name}${detail === undefined ? "" : `\n     ${JSON.stringify(detail)}`}`); }
}

// ---- SigV4 against AWS's published presigned-URL example ----
{
  const url = await presignUrl({
    method: "GET", endpoint: "https://examplebucket.s3.amazonaws.com", bucket: "", key: "test.txt",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    region: "us-east-1", expiresSeconds: 86400, date: new Date("2013-05-24T00:00:00Z"),
  });
  check("presign matches the AWS SigV4 example", url.endsWith("X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"), url);
}

// ---- a local D1 + R2 with every migration applied ----
const dir = mkdtempSync(join(tmpdir(), "playerr-agent-upload-"));
const config = join(dir, "wrangler.jsonc");
writeFileSync(config, JSON.stringify({
  name: "playerr-test", compatibility_date: "2025-09-01",
  d1_databases: [{ binding: "DB", database_name: "playerr", database_id: "00000000-0000-0000-0000-000000000000", migrations_dir: resolve("migrations") }],
  r2_buckets: [{ binding: "AUDIO", bucket_name: "playerr-audio" }],
}));
execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "playerr", "--local", "--config", config, "--persist-to", join(dir, "state")], { stdio: "ignore", env: { ...process.env, CI: "1" } });
const proxy = await getPlatformProxy<Env>({ configPath: config, persist: { path: join(dir, "state", "v3") } });

// The ingest container: accepts every job and remembers it.
const dispatched: any[] = [];
const INGEST = { idFromName: () => ({}), get: () => ({ fetch: async (_u: string, init: RequestInit) => { dispatched.push(JSON.parse(String(init.body))); return new Response(null, { status: 202 }); } }) };
// R2 as the bindings give it, except head() can claim an object is huge (no 500 MB fixture).
const huge = new Set<string>();
const AUDIO = new Proxy(proxy.env.AUDIO, {
  get(target, prop) {
    if (prop === "head") return async (key: string) => { const h = await target.head(key); return h && huge.has(key) ? { ...h, size: AGENT_UPLOAD_MAX_BYTES + 1 } : h; };
    const v = (target as any)[prop]; return typeof v === "function" ? v.bind(target) : v;
  },
});
const env = {
  ...proxy.env, AUDIO, INGEST, INGEST_TOKEN: "test-ingest-token", PUBLIC_BASE_URL: "http://localhost", INTERNAL_API_BASE: "http://localhost",
  R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", R2_BUCKET_NAME: "playerr-audio", R2_ACCESS_KEY_ID: "test-access-key", R2_SECRET_ACCESS_KEY: "test-secret-key",
} as unknown as Env;
const waits: Promise<unknown>[] = [];
const execCtx = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException() {}, props: {} };

/** One MCP tools/call (or tools/list) as an agent holding a grant with these scopes. */
let rpcId = 0;
async function mcp(method: string, params: unknown, scope = ["playerr:read", "playerr:comment", "playerr:manage"]) {
  const req = new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const ctx = { ...execCtx, props: { admin: "test@example.com", client: "test agent" }, auth: { scope, clientId: "test" } };
  const res = await mcpHandler.fetch(req, env, ctx as any);
  const body = await res.json() as any;
  if (body.error) throw new Error(JSON.stringify(body.error));
  return body.result;
}
async function tool(name: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; data: any; text: string }> {
  const r = await mcp("tools/call", { name, arguments: args });
  const text = r.content?.[0]?.text ?? "";
  let data: any = null; try { data = JSON.parse(text); } catch { /* an error message */ }
  return { ok: !r.isError, data, text };
}
/** The admin API directly, standing in for the ingest container (as an in-process admin: Node has no crypto.subtle.timingSafeEqual for the token check). */
async function adminApi(method: string, path: string, body?: unknown) {
  const res = await api.fetch(internalAdminRequest(new Request(`http://localhost${path}`, {
    method, headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), "ingest-token", "token"), env, execCtx as any);
  return { status: res.status, data: await res.json().catch(() => null) as any };
}
const job = (id: string) => env.DB.prepare("SELECT * FROM ingest_jobs WHERE id = ?").bind(id).first<any>();

try {
  // ---- tools are listed only with the manage scope ----
  const readOnly = (await mcp("tools/list", {}, ["playerr:read"])).tools.map((t: any) => t.name);
  const all = (await mcp("tools/list", {})).tools.map((t: any) => t.name);
  check("create_album/create_upload/finalize_upload need playerr:manage", !readOnly.includes("create_album") && !readOnly.includes("create_upload") && !readOnly.includes("finalize_upload") && readOnly.includes("list_uploads"), readOnly);
  check("create_album/create_upload/finalize_upload listed with playerr:manage", ["create_album", "create_upload", "finalize_upload"].every((n) => all.includes(n)), all);

  // ---- create_album ----
  const a = await tool("create_album", { title: "Agent Test Album", artist: "Test Artist" });
  check("create_album returns id, slug, title, artist", a.ok && a.data.id && a.data.slug === "agent-test-album" && a.data.title === "Agent Test Album" && a.data.artist === "Test Artist" && Object.keys(a.data).length === 4, a);
  const again = await tool("create_album", { title: "Agent Test Album", artist: "Test Artist" });
  check("create_album with the same title and artist returns the same album (as the web UI)", again.data?.id === a.data.id, again);
  const s = await tool("create_album", { title: "Agent Single", single: true });
  const sRow = await env.DB.prepare("SELECT single, single_auto, slug FROM albums WHERE id = ?").bind(s.data.id).first<any>();
  check("create_album single: true sets the album a single, not automatic", sRow?.single === 1 && sRow?.single_auto === 0 && s.data.artist === null, sRow);
  const auto = await env.DB.prepare("SELECT single_auto FROM albums WHERE id = ?").bind(a.data.id).first<any>();
  check("create_album without single leaves it automatic", auto?.single_auto === 1, auto);
  const blank = await tool("create_album", { title: "  " });
  check("create_album refuses a blank title", !blank.ok, blank);

  // ---- create_upload: validation ----
  const bad = await tool("create_upload", { album: a.data.slug, filename: "notes.txt" });
  check("create_upload refuses a non-audio extension", !bad.ok && /\.wav/.test(bad.text), bad.text);
  const slash = await tool("create_upload", { album: a.data.slug, filename: "../x.wav" });
  check("create_upload refuses a filename with a slash", !slash.ok, slash.text);
  const longLabel = await tool("create_upload", { album: a.data.slug, filename: "x.wav", label: "x".repeat(61) });
  check("create_upload refuses a label over 60 characters", !longLabel.ok, longLabel.text);
  const noAlbum = await tool("create_upload", { album: "no-such-album", filename: "x.wav" });
  check("create_upload refuses an unknown album", !noAlbum.ok, noAlbum.text);
  const otherTrack = await adminApi("POST", `/albums/${s.data.id}/tracks`, { title: "Elsewhere" });
  const wrongTrack = await tool("create_upload", { album: a.data.id, filename: "x.wav", track_id: otherTrack.data.id });
  check("create_upload refuses a track_id from another album", !wrongTrack.ok && /another album/.test(wrongTrack.text), wrongTrack.text);

  // ---- create_upload: the URL and the row ----
  const before = Date.now();
  const up = await tool("create_upload", { album: a.data.slug, filename: "01 - Song One.wav", rough: true, label: "vocal up" });
  check("create_upload returns upload_id, put_url, expires_at, max_bytes, required_headers",
    up.ok && up.data.upload_id && up.data.put_url && up.data.expires_at && up.data.max_bytes === 500 * 1024 * 1024 && up.data.required_headers?.["content-type"] === "audio/wav", up);
  const u = new URL(up.data.put_url);
  const row = await job(up.data.upload_id);
  check("put_url is R2's S3 endpoint for this bucket and the row's uploads/<uuid>/<filename> key",
    u.host === "0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com" && decodeURIComponent(u.pathname) === `/playerr-audio/${row.key}` && /^uploads\/[0-9a-f-]{36}\/01 - Song One\.wav$/.test(row.key), { url: up.data.put_url, key: row.key });
  check("put_url is signed for PUT with content-type and host, for one hour",
    u.searchParams.get("X-Amz-Expires") === "3600" && u.searchParams.get("X-Amz-SignedHeaders") === "content-type;host" && /^[0-9a-f]{64}$/.test(u.searchParams.get("X-Amz-Signature") ?? "")
    && u.searchParams.get("X-Amz-Credential")?.startsWith("test-access-key/") && u.searchParams.get("X-Amz-Credential")?.endsWith("/auto/s3/aws4_request"), Object.fromEntries(u.searchParams));
  const signedAgain = await presignUrl({
    method: "PUT", endpoint: `https://${u.host}`, bucket: "playerr-audio", key: row.key, accessKeyId: "test-access-key", secretAccessKey: "test-secret-key", region: "auto",
    expiresSeconds: 3600, headers: { "content-type": "audio/wav" }, date: new Date(u.searchParams.get("X-Amz-Date")!.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z")),
  });
  const asGet = await presignUrl({
    method: "GET", endpoint: `https://${u.host}`, bucket: "playerr-audio", key: row.key, accessKeyId: "test-access-key", secretAccessKey: "test-secret-key", region: "auto",
    expiresSeconds: 3600, headers: { "content-type": "audio/wav" }, date: new Date(u.searchParams.get("X-Amz-Date")!.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z")),
  });
  check("the signature covers the method (a GET signs differently)", signedAgain === up.data.put_url && asGet !== up.data.put_url);
  const exp = Date.parse(up.data.expires_at);
  check("expires_at is about an hour away", exp - before >= 3599_000 && exp - Date.now() <= 3600_000, up.data.expires_at);
  check("the row is awaiting_file with rough and label set", row.status === "awaiting_file" && row.rough === 1 && row.label === "vocal up" && row.expires_at === up.data.expires_at && row.target_track_id === null, row);
  const listed = await tool("list_uploads", { album: a.data.slug });
  check("list_uploads shows it awaiting_file", listed.data?.some((j: any) => j.id === up.data.upload_id && j.status === "awaiting_file"), listed.data);
  check("nothing dispatched before the file lands", dispatched.length === 0, dispatched);

  // ---- finalize ----
  const early = await tool("finalize_upload", { upload_id: up.data.upload_id });
  check("finalize_upload before the PUT says the file hasn't arrived", !early.ok && /hasn't arrived/.test(early.text), early.text);
  const retryEarly = await adminApi("POST", `/ingest/${up.data.upload_id}/retry`);
  check("retry refuses an upload still awaiting its file", retryEarly.status === 409, retryEarly);

  await env.AUDIO.put(row.key, new Uint8Array(1024), { httpMetadata: { contentType: "audio/wav" } }); // the agent's PUT
  const polled = await tool("list_uploads", { album: a.data.id });
  const pj = polled.data?.find((j: any) => j.id === up.data.upload_id);
  check("list_uploads starts an upload whose file landed (queued)", pj?.status === "queued", pj);
  check("it was dispatched to the container once, like a browser upload", dispatched.length === 1 && dispatched[0].job_id === up.data.upload_id && dispatched[0].key === row.key && dispatched[0].album_id === a.data.id && dispatched[0].label === "vocal up" && dispatched[0].target_track_id === null, dispatched);
  const twice = await Promise.all([tool("finalize_upload", { upload_id: up.data.upload_id }), tool("finalize_upload", { upload_id: up.data.upload_id })]);
  await sweepAgentUploads(env);
  check("finalizing again (tool twice at once, then the cron) dispatches nothing more", twice.every((t) => t.ok && t.data.status === "queued") && dispatched.length === 1, { twice, dispatched: dispatched.length });

  // ---- the container's side, as server.py does it: track, objects, version, done ----
  const track = await adminApi("POST", `/albums/${a.data.id}/tracks`, { title: "Song One", position: 1 });
  const fakeSha = "a".repeat(64);
  await env.AUDIO.put(`audio/${fakeSha}.flac`, "flac"); await env.AUDIO.put(`originals/${fakeSha}.wav`, "wav");
  const vIn = { flac_key: `audio/${fakeSha}.flac`, flac_bytes: 4, original_key: `originals/${fakeSha}.wav`, original_filename: "01 - Song One.wav", original_bytes: 3, original_sha256: fakeSha, sample_rate: 48000, bit_depth: 24, channels: 2, duration_samples: 48000, pcm_md5: "0".repeat(32) };
  const v = await adminApi("POST", `/tracks/${track.data.id}/versions`, vIn);
  await adminApi("PATCH", `/ingest/${up.data.upload_id}`, { status: "running", message: "analyzing" });
  await adminApi("PATCH", `/ingest/${up.data.upload_id}`, { status: "done", message: "Song One → v1", track_id: track.data.id, version_id: v.data.id });
  const done = (await tool("list_uploads", { album: a.data.id })).data.find((j: any) => j.id === up.data.upload_id);
  const vRow = await env.DB.prepare("SELECT rough, label FROM versions WHERE id = ?").bind(v.data.id).first<any>();
  check("the finished upload shows done in list_uploads with its track and version", done?.status === "done" && done.track_id === track.data.id && done.version_id === v.data.id, done);
  check("its version is marked rough", vRow?.rough === 1, vRow);

  // ---- track_id: a new version of an existing track ----
  const up2 = await tool("create_upload", { album: a.data.id, filename: "anything.mp3", track_id: track.data.id });
  const row2 = await job(up2.data.upload_id);
  check("create_upload with track_id records the target; mp3 is signed as audio/mpeg", up2.ok && row2.target_track_id === track.data.id && up2.data.required_headers["content-type"] === "audio/mpeg" && row2.rough === 0, { up2, row2 });
  await env.AUDIO.put(row2.key, new Uint8Array(16));
  const f2 = await tool("finalize_upload", { upload_id: up2.data.upload_id });
  check("finalize_upload starts it and the container is told the target track", f2.ok && f2.data.status === "queued" && dispatched.at(-1)?.target_track_id === track.data.id, { f2, last: dispatched.at(-1) });
  const otherRate = await adminApi("POST", `/tracks/${track.data.id}/versions`, { ...vIn, original_sha256: "b".repeat(64), sample_rate: 44100 });
  check("a version at another sample rate is refused (409)", otherRate.status === 409, otherRate);

  // ---- expiry ----
  const up3 = await tool("create_upload", { album: a.data.id, filename: "never.flac" });
  await sweepAgentUploads(env, Date.now() + 30 * 60 * 1000);
  check("an awaiting upload is left alone before it expires", (await job(up3.data.upload_id)).status === "awaiting_file");
  await sweepAgentUploads(env, Date.now() + 60 * 60 * 1000 + 5 * 60 * 1000);
  check("…and through the grace period after", (await job(up3.data.upload_id)).status === "awaiting_file");
  await sweepAgentUploads(env, Date.now() + 2 * 60 * 60 * 1000);
  const expired = await job(up3.data.upload_id);
  check("the cron marks an upload whose URL expired with no file error", expired.status === "error" && /expired/.test(expired.message), expired);
  const late = await tool("finalize_upload", { upload_id: up3.data.upload_id });
  check("finalize_upload on an expired upload reports the error and dispatches nothing", late.ok && late.data.status === "error" && dispatched.every((d) => d.job_id !== up3.data.upload_id), late);

  // ---- a file over the cap is deleted, not processed ----
  const up4 = await tool("create_upload", { album: a.data.id, filename: "big.aiff" });
  const row4 = await job(up4.data.upload_id);
  await env.AUDIO.put(row4.key, new Uint8Array(8)); huge.add(row4.key);
  await sweepAgentUploads(env);
  const big = await job(up4.data.upload_id);
  check("a file over max_bytes is marked error and removed from R2", big.status === "error" && /limit/.test(big.message) && !(await proxy.env.AUDIO.head(row4.key)) && up4.data.required_headers["content-type"] === "audio/aiff", big);

  // ---- not configured ----
  const saved = (env as any).R2_SECRET_ACCESS_KEY; delete (env as any).R2_SECRET_ACCESS_KEY;
  const off = await tool("create_upload", { album: a.data.id, filename: "x.wav" });
  (env as any).R2_SECRET_ACCESS_KEY = saved;
  check("without the R2 token create_upload says uploads by URL aren't set up", !off.ok && /aren't set up/.test(off.text), off.text);

  // ---- the audit log has every call, with no URL in it ----
  await Promise.all(waits);
  const audit = await env.DB.prepare("SELECT tool, args FROM mcp_calls WHERE tool IN ('create_album','create_upload','finalize_upload')").all<any>();
  check("tool calls are audited in mcp_calls without signed URLs", audit.results.length > 0 && audit.results.every((r) => !/X-Amz-Signature/.test(r.args)), audit.results.length);
} finally {
  await proxy.dispose();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
