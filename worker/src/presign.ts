// AWS Signature V4 query-string presigning (the S3 API R2 also speaks), for
// the one place a client writes to R2 without going through the Worker: an
// agent's create_upload (src/mcp.ts), whose file can be bigger than a Worker
// request body may be. The URL is good for one method on one key, with the
// signed headers exactly as given, until it expires. It carries no credential:
// the secret key only signs.

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (s: string) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
async function hmac(key: ArrayBuffer | Uint8Array, msg: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(msg));
}
/** RFC 3986 encoding as SigV4 wants it: everything but unreserved characters. */
const uri = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface PresignInput {
  method: string;
  /** e.g. https://<account>.r2.cloudflarestorage.com */
  endpoint: string;
  /** Path-style: the bucket, then the key (each segment encoded here). An empty bucket: virtual-hosted style. */
  bucket: string; key: string;
  accessKeyId: string; secretAccessKey: string;
  region: string; service?: string;
  expiresSeconds: number;
  /** Headers the request must carry exactly (lower-case names); host is added. */
  headers?: Record<string, string>;
  date?: Date;
}

export async function presignUrl(p: PresignInput): Promise<string> {
  const url = new URL(p.endpoint);
  const service = p.service ?? "s3";
  const stamp = (p.date ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, ""); // 20130524T000000Z
  const day = stamp.slice(0, 8);
  const scope = `${day}/${p.region}/${service}/aws4_request`;
  const headers: Record<string, string> = { host: url.host, ...p.headers };
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.trim()]));
  const path = `/${[...(p.bucket ? [p.bucket] : []), ...p.key.split("/")].map(uri).join("/")}`;
  const query: [string, string][] = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${p.accessKeyId}/${scope}`],
    ["X-Amz-Date", stamp],
    ["X-Amz-Expires", String(p.expiresSeconds)],
    ["X-Amz-SignedHeaders", names.join(";")],
  ];
  const qs = query.map(([k, v]) => `${uri(k)}=${uri(v)}`).sort().join("&");
  const canonical = [p.method, path, qs, names.map((n) => `${n}:${lower[n]}\n`).join(""), names.join(";"), "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, await sha256(canonical)].join("\n");
  let key: ArrayBuffer = await hmac(enc.encode(`AWS4${p.secretAccessKey}`), day);
  for (const part of [p.region, service, "aws4_request"]) key = await hmac(key, part);
  const signature = hex(await hmac(key, toSign));
  return `${url.origin}${path}?${qs}&X-Amz-Signature=${signature}`;
}
