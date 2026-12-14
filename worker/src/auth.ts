import type { MiddlewareHandler } from "hono";

// Admin routes accept any of:
//  1. `Authorization: Bearer <INGEST_TOKEN>` (the CLI, and local dev),
//  2. an admin session cookie, made by a passkey sign-in or the Access
//     hand-off (src/passkeys.ts), or
//  3. a Cloudflare Access identity: the `cf-access-jwt-assertion` header that
//     Access adds after the user signs in, verified against the team's
//     public keys. Set ACCESS_TEAM_DOMAIN (e.g. "example.cloudflareaccess.com")
//     and ACCESS_AUD (the Access application's audience tag) to enable it.

const enc = new TextEncoder();

function timingSafe(a: string, b: string): boolean {
  const x = enc.encode(a), y = enc.encode(b);
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
}

// JWKS cache. Module-level is fine: it is not request-scoped state, just a cache
// keyed by team domain, and Access rotates keys slowly.
const jwksCache = new Map<string, { keys: Map<string, CryptoKey>; fetchedAt: number }>();
const JWKS_TTL_MS = 60 * 60 * 1000;

async function accessKeys(teamDomain: string, force = false): Promise<Map<string, CryptoKey>> {
  const hit = jwksCache.get(teamDomain);
  if (hit && !force && Date.now() - hit.fetchedAt < JWKS_TTL_MS) return hit.keys;
  const r = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!r.ok) throw new Error(`Access certs fetch failed: ${r.status}`);
  const body = await r.json() as { keys: (JsonWebKey & { kid: string })[] };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys) {
    keys.set(jwk.kid, await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
  }
  jwksCache.set(teamDomain, { keys, fetchedAt: Date.now() });
  return keys;
}

function b64urlToBytes(s: string): Uint8Array {
  return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
}

/** Verify an Access JWT; returns the user's email on success, null otherwise. */
export async function verifyAccessJwt(token: string, teamDomain: string, aud: string): Promise<string | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, sig] = parts as [string, string, string];
  let header: { alg?: string; kid?: string }, payload: { aud?: string | string[]; exp?: number; iss?: string; email?: string };
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlToBytes(h)));
    payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(p)));
  } catch { return null; }
  if (header.alg !== "RS256" || !header.kid) return null;
  let key = (await accessKeys(teamDomain)).get(header.kid);
  if (!key) key = (await accessKeys(teamDomain, true)).get(header.kid);
  if (!key) return null;
  const ok = await crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, key, b64urlToBytes(sig), enc.encode(`${h}.${p}`));
  if (!ok) return null;
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(aud)) return null;
  if (!payload.exp || payload.exp * 1000 < Date.now()) return null;
  if (payload.iss !== `https://${teamDomain}`) return null;
  return payload.email ?? "access-user";
}

// ---- admin sessions ----------------------------------------------------------
// The cookie holds 32 random bytes; D1 holds their SHA-256. Sessions last 30
// days from the last use (extended at most once a day), so the installed app
// stays signed in while it is used.

export const SESSION_COOKIE = "playerr_admin";
const SESSION_DAYS = 30;

async function sha256HexOf(s: string): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randomB64url(n: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function readCookie(header: string | undefined, name: string): string | null {
  return new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(header ?? "")?.[1] ?? null;
}
/** `base` is PUBLIC_BASE_URL: Secure unless it is plain-http localhost (wrangler dev reports the production URL on requests). */
export function sessionCookie(base: string, value: string, maxAgeSeconds: number, name = SESSION_COOKIE): string {
  const secure = new URL(base).protocol === "https:" ? "; Secure" : "";
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure}`;
}

/** Create a session and return the Set-Cookie value for it. */
export type SessionVia = "passkey" | "email" | "access" | "device";
export async function createSession(db: D1Database, url: string, admin: string, passkeyId: string | null, via: SessionVia): Promise<string> {
  const value = randomB64url(32);
  const at = new Date();
  const expires = new Date(at.getTime() + SESSION_DAYS * 864e5);
  await db.prepare("INSERT INTO admin_sessions (id_hash, admin, passkey_id, created_at, expires_at, last_seen_at, via) VALUES (?,?,?,?,?,?,?)")
    .bind(await sha256HexOf(value), admin, passkeyId, at.toISOString(), expires.toISOString(), at.toISOString(), via).run();
  return sessionCookie(url, value, SESSION_DAYS * 86400);
}

export async function endSession(db: D1Database, cookieHeader: string | undefined): Promise<void> {
  const value = readCookie(cookieHeader, SESSION_COOKIE);
  if (value) await db.prepare("DELETE FROM admin_sessions WHERE id_hash = ?").bind(await sha256HexOf(value)).run();
}

/** The session's admin, or null. Extends a session used a day or more after its last extension (returns the new cookie). */
async function checkSession(db: D1Database, url: string, cookieHeader: string | undefined): Promise<{ admin: string; via: string; refresh: string | null } | null> {
  const value = readCookie(cookieHeader, SESSION_COOKIE);
  if (!value) return null;
  const hash = await sha256HexOf(value);
  const row = await db.prepare("SELECT admin, via, passkey_id, expires_at, last_seen_at FROM admin_sessions WHERE id_hash = ?").bind(hash).first<{ admin: string; via: string | null; passkey_id: string | null; expires_at: string; last_seen_at: string }>();
  const now = Date.now();
  if (!row || Date.parse(row.expires_at) < now) return null;
  const via = row.via ?? (row.passkey_id ? "passkey" : "session");
  // Sessions made before passkeys had an email are "passkey:<name>"; use the passkey's email now that it has one.
  if (!row.admin.includes("@") && row.passkey_id) {
    const pk = await db.prepare("SELECT email FROM admin_passkeys WHERE id = ?").bind(row.passkey_id).first<{ email: string | null }>();
    if (pk?.email) { row.admin = pk.email; await db.prepare("UPDATE admin_sessions SET admin = ? WHERE id_hash = ?").bind(pk.email, hash).run(); }
  }
  if (now - Date.parse(row.last_seen_at) < 864e5) return { admin: row.admin, via, refresh: null };
  const expires = new Date(now + SESSION_DAYS * 864e5).toISOString();
  await db.prepare("UPDATE admin_sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?").bind(new Date(now).toISOString(), expires, hash).run();
  return { admin: row.admin, via, refresh: sessionCookie(url, value, SESSION_DAYS * 86400) };
}

// ---- collaborator sessions -------------------------------------------------------
// A collaborator (an album's collaborators row, not an admin) signs in by email
// code too, but gets a different cookie backed by a different table, so the
// admin checks above can never accept it. It only opens /m (src/members.ts).

export const MEMBER_COOKIE = "playerr_member";

export async function createMemberSession(db: D1Database, url: string, email: string): Promise<string> {
  const value = randomB64url(32);
  const at = new Date();
  await db.prepare("INSERT INTO member_sessions (id_hash, email, created_at, expires_at, last_seen_at) VALUES (?,?,?,?,?)")
    .bind(await sha256HexOf(value), email, at.toISOString(), new Date(at.getTime() + SESSION_DAYS * 864e5).toISOString(), at.toISOString()).run();
  return sessionCookie(url, value, SESSION_DAYS * 86400, MEMBER_COOKIE);
}

export async function endMemberSession(db: D1Database, cookieHeader: string | undefined): Promise<void> {
  const value = readCookie(cookieHeader, MEMBER_COOKIE);
  if (value) await db.prepare("DELETE FROM member_sessions WHERE id_hash = ?").bind(await sha256HexOf(value)).run();
}

/** The signed-in collaborator's email, or null; extended like admin sessions (returns the new cookie). */
export async function checkMemberSession(db: D1Database, url: string, cookieHeader: string | undefined): Promise<{ email: string; refresh: string | null } | null> {
  const value = readCookie(cookieHeader, MEMBER_COOKIE);
  if (!value) return null;
  const hash = await sha256HexOf(value);
  const row = await db.prepare("SELECT email, expires_at, last_seen_at FROM member_sessions WHERE id_hash = ?").bind(hash).first<{ email: string; expires_at: string; last_seen_at: string }>();
  const now = Date.now();
  if (!row || Date.parse(row.expires_at) < now) return null;
  if (now - Date.parse(row.last_seen_at) < 864e5) return { email: row.email, refresh: null };
  await db.prepare("UPDATE member_sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?").bind(new Date(now).toISOString(), new Date(now + SESSION_DAYS * 864e5).toISOString(), hash).run();
  return { email: row.email, refresh: sessionCookie(url, value, SESSION_DAYS * 86400, MEMBER_COOKIE) };
}

/**
 * Requests the MCP endpoint (src/mcp.ts) builds and hands straight to the
 * admin API in the same isolate, with the admin they act for. A WeakMap
 * keyed by the Request object, so nothing that arrives over the network can
 * claim an entry: no header or token is involved.
 */
const internalRequests = new WeakMap<Request, { admin: string; via: string }>();
export function internalAdminRequest(req: Request, admin: string, via: string): Request {
  internalRequests.set(req, { admin, via });
  return req;
}

/** The admin signed in on this browser (session cookie or Access), or null. Used by the OAuth consent page. */
export async function browserAdmin(env: Env, cookieHeader: string | undefined): Promise<string | null> {
  const session = await checkSession(env.DB, env.PUBLIC_BASE_URL, cookieHeader);
  if (session) return session.admin;
  const jwt = /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(cookieHeader ?? "")?.[1];
  const e = env as Env & { ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string };
  if (jwt && e.ACCESS_TEAM_DOMAIN && e.ACCESS_AUD) return verifyAccessJwt(jwt, e.ACCESS_TEAM_DOMAIN, e.ACCESS_AUD);
  return null;
}

export type AdminVars = { admin: string; via: string };
export const requireAdmin: MiddlewareHandler<{ Bindings: Env; Variables: AdminVars }> = async (c, next) => {
  const internal = internalRequests.get(c.req.raw);
  if (internal) { c.set("admin", internal.admin); c.set("via", internal.via); return next(); }
  const header = c.req.header("authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (presented) {
    const expected = c.env.INGEST_TOKEN;
    if (!expected) return c.json({ error: "server has no INGEST_TOKEN configured" }, 500);
    if (!timingSafe(presented, expected)) return c.json({ error: "unauthorized" }, 401);
    c.set("admin", "ingest-token"); c.set("via", "token");
    return next();
  }
  const session = await checkSession(c.env.DB, c.env.PUBLIC_BASE_URL, c.req.header("cookie"));
  if (session) {
    c.set("admin", session.admin); c.set("via", session.via);
    await next();
    if (session.refresh) c.res.headers.append("set-cookie", session.refresh);
    return;
  }
  // Access adds the header only on paths the application covers (/admin*).
  // The admin page's own calls go to /api/*, where the same JWT arrives as
  // the CF_Authorization cookie set at login.
  const cookieJwt = /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(c.req.header("cookie") ?? "")?.[1];
  const jwt = c.req.header("cf-access-jwt-assertion") ?? cookieJwt;
  const env = c.env as Env & { ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string };
  if (jwt && env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) {
    const who = await verifyAccessJwt(jwt, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD);
    if (who) { c.set("admin", who); c.set("via", "access"); return next(); }
  }
  return c.json({ error: "unauthorized" }, 401);
};

/** @deprecated name kept for the existing import; same middleware. */
export const requireIngestToken = requireAdmin;
