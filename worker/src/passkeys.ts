// Admin sign-in with passkeys (WebAuthn), done by the Worker itself so it
// works inside the installed app (no off-site redirect) and the master
// INGEST_TOKEN never has to live in a browser.
//
//  /auth/login/options, /auth/login/verify  public: sign in with a passkey
//  /auth/email/start, /auth/email/verify    public: a one-time code by email (a new device's way in)
//  /auth/logout                             public: end this browser's session
//  /auth/access                             behind Cloudflare Access: turns an
//                                           Access sign-in into a session (a way
//                                           in on a device with no passkey yet)
//  /api/passkeys...                         admin: add, list, remove passkeys
//
// Admins are email addresses (admin_users). Each passkey belongs to one and is
// created with it as the WebAuthn user name, so password managers list it
// under that address; sign-in needs no username (discoverable credentials).
// A successful sign-in creates a session (src/auth.ts) named by the email.
import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON, type AuthenticatorTransport,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { createMemberSession, createSession, endMemberSession, endSession, MEMBER_COOKIE, sessionCookie, verifyAccessJwt, type AdminVars } from "./auth.ts";

interface PasskeyRow { id: string; public_key: string; counter: number; transports: string | null; name: string; created_by: string; created_at: string; last_used_at: string | null; email: string | null }

const normEmail = (e: unknown) => (typeof e === "string" ? e.trim().toLowerCase() : "");
const looksLikeEmail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254;
async function isAdminEmail(db: D1Database, email: string): Promise<boolean> {
  return !!(await db.prepare("SELECT 1 FROM admin_users WHERE email = ?").bind(email).first());
}
/** A collaborator on some album (migration 0025): may sign in, but only to /projects. */
async function isCollaboratorEmail(db: D1Database, email: string): Promise<boolean> {
  return !!(await db.prepare("SELECT 1 FROM collaborators WHERE email = ? LIMIT 1").bind(email).first());
}
/** WebAuthn user handle for an email: 16 bytes of its SHA-256, so it's stable and not the address itself. */
async function userIdFor(email: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`playerr-admin:${email}`))).slice(0, 16);
}

const CHALLENGE_MS = 5 * 60 * 1000;
const isLocal = (u: string) => /^https?:\/\/localhost(:\d+)?$/.test(new URL(u).origin);

/** The relying party for this request: the page's origin and its hostname as rpID.
 *  Production accepts only PUBLIC_BASE_URL's origin; a local Worker (PUBLIC_BASE_URL on localhost; wrangler dev
 *  rewrites the request URL to the production route, so that can't tell) accepts localhost pages on any port. */
function relyingParty(c: { env: Env; req: { url: string; header(name: string): string | undefined } }): { origin: string; rpID: string } | null {
  const origin = c.req.header("origin");
  if (!origin) return null;
  const publicOrigin = new URL(c.env.PUBLIC_BASE_URL).origin;
  if (origin !== publicOrigin && !(isLocal(publicOrigin) && isLocal(origin))) return null;
  return { origin, rpID: new URL(origin).hostname };
}

async function saveChallenge(db: D1Database, challenge: string, kind: "register" | "login"): Promise<string> {
  const id = crypto.randomUUID();
  await db.batch([
    db.prepare("DELETE FROM webauthn_challenges WHERE expires_at < ?").bind(new Date().toISOString()),
    db.prepare("INSERT INTO webauthn_challenges (id, challenge, kind, expires_at) VALUES (?,?,?,?)").bind(id, challenge, kind, new Date(Date.now() + CHALLENGE_MS).toISOString()),
  ]);
  return id;
}
/** One use: the challenge is deleted whether or not the response verifies. */
async function takeChallenge(db: D1Database, id: unknown, kind: "register" | "login"): Promise<string | null> {
  if (typeof id !== "string") return null;
  const row = await db.prepare("DELETE FROM webauthn_challenges WHERE id = ? AND kind = ? RETURNING challenge, expires_at").bind(id, kind).first<{ challenge: string; expires_at: string }>();
  return row && row.expires_at > new Date().toISOString() ? row.challenge : null;
}

// ---- public: /auth ----------------------------------------------------------

export const auth = new Hono<{ Bindings: Env }>();

// Dev only: the app runs on another localhost port and needs the cookie back.
auth.use("*", cors({
  origin: (o) => (/^https?:\/\/localhost(:\d+)?$/.test(o ?? "") ? o : ""),
  allowHeaders: ["content-type"], allowMethods: ["GET", "POST", "OPTIONS"], credentials: true,
}));

auth.use("*", async (c, next) => {
  const ip = c.req.header("cf-connecting-ip") ?? "local";
  const { success } = await c.env.SHARE_RL.limit({ key: `auth:${ip}` });
  if (!success) return c.json({ error: "too many requests" }, 429, { "retry-after": "5" });
  await next();
});

auth.post("/login/options", async (c) => {
  const rp = relyingParty(c);
  if (!rp) return c.json({ error: "sign-in must come from this site's own page" }, 400);
  const options = await generateAuthenticationOptions({ rpID: rp.rpID, userVerification: "preferred", allowCredentials: [] });
  return c.json({ challengeId: await saveChallenge(c.env.DB, options.challenge, "login"), options });
});

auth.post("/login/verify", async (c) => {
  const rp = relyingParty(c);
  if (!rp) return c.json({ error: "sign-in must come from this site's own page" }, 400);
  const body = await c.req.json<{ challengeId?: string; response?: AuthenticationResponseJSON }>().catch(() => ({} as { challengeId?: string; response?: AuthenticationResponseJSON }));
  const challenge = await takeChallenge(c.env.DB, body.challengeId, "login");
  if (!challenge || !body.response?.id) return c.json({ error: "sign-in expired; try again" }, 400);
  const pk = await c.env.DB.prepare("SELECT * FROM admin_passkeys WHERE id = ?").bind(body.response.id).first<PasskeyRow>();
  if (!pk) return c.json({ error: "this passkey isn't registered here (it may have been removed)" }, 401);
  let verified = false, newCounter = pk.counter;
  try {
    const r = await verifyAuthenticationResponse({
      response: body.response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: false,
      credential: { id: pk.id, publicKey: isoBase64URL.toBuffer(pk.public_key), counter: pk.counter, transports: pk.transports ? JSON.parse(pk.transports) as AuthenticatorTransport[] : undefined },
    });
    verified = r.verified; newCounter = r.authenticationInfo.newCounter;
  } catch { verified = false; }
  if (!verified) return c.json({ error: "passkey check failed" }, 401);
  await c.env.DB.prepare("UPDATE admin_passkeys SET counter = ?, last_used_at = ? WHERE id = ?").bind(newCounter, new Date().toISOString(), pk.id).run();
  const admin = pk.email ?? `passkey:${pk.name}`;
  c.header("set-cookie", await createSession(c.env.DB, c.env.PUBLIC_BASE_URL, admin, pk.id, "passkey"));
  return c.json({ admin });
});

auth.post("/logout", async (c) => {
  await endSession(c.env.DB, c.req.header("cookie"));
  await endMemberSession(c.env.DB, c.req.header("cookie"));
  c.header("set-cookie", sessionCookie(c.env.PUBLIC_BASE_URL, "", 0));
  c.header("set-cookie", sessionCookie(c.env.PUBLIC_BASE_URL, "", 0, MEMBER_COOKIE), { append: true });
  return c.json({ ok: true });
});

/** Behind a Cloudflare Access application covering /auth/access: the Access JWT becomes an admin session. */
auth.get("/access", async (c) => {
  const env = c.env as Env & { ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string };
  const jwt = c.req.header("cf-access-jwt-assertion");
  const who = jwt && env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD ? await verifyAccessJwt(jwt, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD) : null;
  if (!who) return c.text("Cloudflare Access did not vouch for this request. /auth/access must be covered by the Access application.", 401);
  const email = normEmail(who);
  if (looksLikeEmail(email)) await c.env.DB.prepare("INSERT OR IGNORE INTO admin_users (email, created_at) VALUES (?, ?)").bind(email, new Date().toISOString()).run();
  c.header("set-cookie", await createSession(c.env.DB, c.env.PUBLIC_BASE_URL, looksLikeEmail(email) ? email : who, null, "access"));
  return c.redirect("/admin?passkey=offer", 302);
});

// ---- sign in a new device from a signed-in one ----------------------------------
// The new device (often the installed iPhone app, which has no passkey yet and
// can't follow the Access redirect) asks for a code and shows it; an admin
// approves it at /admin/approve/<code> or by typing it; the new device, polling
// with a secret only it holds, then gets a session and offers to add a passkey.

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
const DEVICE_CODE_MS = 10 * 60 * 1000;
const sha256 = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const normCode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

auth.post("/device", async (c) => {
  const body = await c.req.json<{ device?: string }>().catch(() => ({} as { device?: string }));
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const code = [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
  const poll = isoBase64URL.fromBuffer(crypto.getRandomValues(new Uint8Array(32)));
  const at = new Date();
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM admin_device_codes WHERE expires_at < ?").bind(new Date(at.getTime() - DEVICE_CODE_MS).toISOString()),
    c.env.DB.prepare("INSERT INTO admin_device_codes (code, poll_hash, device, created_at, expires_at) VALUES (?,?,?,?,?)")
      .bind(code, await sha256(poll), (body.device ?? "").slice(0, 40) || "A device", at.toISOString(), new Date(at.getTime() + DEVICE_CODE_MS).toISOString()),
  ]);
  return c.json({ code, poll, expires_at: new Date(at.getTime() + DEVICE_CODE_MS).toISOString() }, 201);
});

/** The new device polls; once approved it receives the session cookie, once. */
auth.post("/device/:code", async (c) => {
  const code = normCode(c.req.param("code"));
  const body = await c.req.json<{ poll?: string }>().catch(() => ({} as { poll?: string }));
  const row = await c.env.DB.prepare("SELECT * FROM admin_device_codes WHERE code = ?").bind(code).first<{ poll_hash: string; device: string; approved_by: string | null; expires_at: string; claimed_at: string | null }>();
  if (!row || row.claimed_at || row.expires_at < new Date().toISOString() || !body.poll || (await sha256(body.poll)) !== row.poll_hash) return c.json({ status: "expired" }, 404);
  if (!row.approved_by) return c.json({ status: "waiting" });
  const claimed = await c.env.DB.prepare("UPDATE admin_device_codes SET claimed_at = ? WHERE code = ? AND claimed_at IS NULL").bind(new Date().toISOString(), code).run();
  if (!claimed.meta.changes) return c.json({ status: "expired" }, 404);
  c.header("set-cookie", await createSession(c.env.DB, c.env.PUBLIC_BASE_URL, row.approved_by!, null, "device"));
  return c.json({ status: "ready" });
});

// ---- a one-time code by email ---------------------------------------------------
// Six digits to an admin address, ten minutes, five tries, at most one email a
// minute per address. Unknown addresses get the same answer and no email.
// A collaborator's address (not an admin's) gets a code too, and signs in as a
// collaborator: a separate session that only opens /m and /projects.

const EMAIL_CODE_MS = 10 * 60 * 1000;
const codeHash = (env: Env, email: string, code: string) => sha256(`${email}:${code}:${env.SHARE_SECRET}`);

auth.post("/email/start", async (c) => {
  const body = await c.req.json<{ email?: string }>().catch(() => ({} as { email?: string }));
  const email = normEmail(body.email);
  if (!looksLikeEmail(email)) return c.json({ error: "enter an email address" }, 400);
  const sent = { ok: true, message: "If that address can sign in here, a code is on its way." };
  if (!(await isAdminEmail(c.env.DB, email)) && !(await isCollaboratorEmail(c.env.DB, email))) return c.json(sent);
  const prev = await c.env.DB.prepare("SELECT sent_at FROM admin_email_codes WHERE email = ?").bind(email).first<{ sent_at: string }>();
  if (prev && Date.now() - Date.parse(prev.sent_at) < 60_000) return c.json(sent);
  const mailer = (c.env as Env & { EMAIL?: SendEmail }).EMAIL;
  const from = (c.env as Env & { EMAIL_FROM?: string }).EMAIL_FROM;
  if (!mailer || !from) return c.json({ error: "email sign-in isn't set up on this server yet" }, 503);
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000).padStart(6, "0");
  const at = new Date();
  await c.env.DB.prepare("INSERT OR REPLACE INTO admin_email_codes (email, code_hash, attempts, sent_at, expires_at) VALUES (?,?,0,?,?)")
    .bind(email, await codeHash(c.env, email, code), at.toISOString(), new Date(at.getTime() + EMAIL_CODE_MS).toISOString()).run();
  const host = new URL(c.env.PUBLIC_BASE_URL).host;
  try {
    await mailer.send({
      from: { email: from, name: "Playerr" }, to: email,
      subject: `${code} is your Playerr sign-in code`,
      text: `Your Playerr sign-in code is ${code}\n\nEnter it on ${host} within 10 minutes. If you didn't ask for it, ignore this email; nobody can sign in without the code.\n`,
      html: `<p>Your Playerr sign-in code is</p><p style="font-size:28px;font-weight:600;letter-spacing:4px;font-family:system-ui,sans-serif">${code}</p><p>Enter it on ${host} within 10 minutes. If you didn't ask for it, ignore this email; nobody can sign in without the code.</p>`,
    });
  } catch (e) {
    console.error(JSON.stringify({ level: "error", where: "email/start", message: (e as Error).message }));
    await c.env.DB.prepare("DELETE FROM admin_email_codes WHERE email = ?").bind(email).run();
    return c.json({ error: "couldn't send the email; try again shortly" }, 502);
  }
  return c.json(sent);
});

auth.post("/email/verify", async (c) => {
  const body = await c.req.json<{ email?: string; code?: string }>().catch(() => ({} as { email?: string; code?: string }));
  const email = normEmail(body.email);
  const code = String(body.code ?? "").replace(/\D/g, "");
  const row = await c.env.DB.prepare("SELECT code_hash, attempts, expires_at FROM admin_email_codes WHERE email = ?").bind(email).first<{ code_hash: string; attempts: number; expires_at: string }>();
  if (!row || row.expires_at < new Date().toISOString() || row.attempts >= 5) return c.json({ error: "that code has expired; ask for a new one" }, 400);
  if (code.length !== 6 || (await codeHash(c.env, email, code)) !== row.code_hash) {
    await c.env.DB.prepare("UPDATE admin_email_codes SET attempts = attempts + 1 WHERE email = ?").bind(email).run();
    return c.json({ error: row.attempts >= 4 ? "too many wrong codes; ask for a new one" : "that code isn't right" }, 401);
  }
  await c.env.DB.prepare("DELETE FROM admin_email_codes WHERE email = ?").bind(email).run();
  if (!(await isAdminEmail(c.env.DB, email))) {
    if (!(await isCollaboratorEmail(c.env.DB, email))) return c.json({ error: "this address can't sign in here" }, 403);
    c.header("set-cookie", await createMemberSession(c.env.DB, c.env.PUBLIC_BASE_URL, email));
    return c.json({ member: email });
  }
  c.header("set-cookie", await createSession(c.env.DB, c.env.PUBLIC_BASE_URL, email, null, "email"));
  return c.json({ admin: email });
});

/** The email a new passkey belongs to: the signed-in admin's, or the only admin's (token / old sessions). */
async function registrationEmail(db: D1Database, admin: string): Promise<string | null> {
  const e = normEmail(admin);
  if (looksLikeEmail(e) && (await isAdminEmail(db, e))) return e;
  const all = (await db.prepare("SELECT email FROM admin_users LIMIT 2").all<{ email: string }>()).results;
  return all.length === 1 ? all[0]!.email : null;
}

// ---- admin: /api/passkeys (mounted behind requireAdmin) ---------------------

export const passkeys = new Hono<{ Bindings: Env; Variables: AdminVars }>();

passkeys.get("/", async (c) => {
  const rows = (await c.env.DB.prepare("SELECT id, name, email, created_by, created_at, last_used_at FROM admin_passkeys ORDER BY created_at").all()).results;
  return c.json(rows);
});

passkeys.post("/register/options", async (c) => {
  const rp = relyingParty(c);
  if (!rp) return c.json({ error: "add passkeys from this site's own page" }, 400);
  const email = await registrationEmail(c.env.DB, c.get("admin"));
  if (!email) return c.json({ error: "sign in with your email first, so the passkey can be made for it" }, 409);
  const existing = (await c.env.DB.prepare("SELECT id, transports FROM admin_passkeys").all<{ id: string; transports: string | null }>()).results;
  const options = await generateRegistrationOptions({
    rpName: "Playerr", rpID: rp.rpID, userName: email, userDisplayName: email, userID: await userIdFor(email), attestationType: "none",
    excludeCredentials: existing.map((p) => ({ id: p.id, transports: p.transports ? JSON.parse(p.transports) as AuthenticatorTransport[] : undefined })),
    authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
  });
  return c.json({ challengeId: await saveChallenge(c.env.DB, options.challenge, "register"), options });
});

passkeys.post("/register/verify", async (c) => {
  const rp = relyingParty(c);
  if (!rp) return c.json({ error: "add passkeys from this site's own page" }, 400);
  const body = await c.req.json<{ challengeId?: string; response?: RegistrationResponseJSON; name?: string }>().catch(() => ({} as { challengeId?: string; response?: RegistrationResponseJSON; name?: string }));
  const challenge = await takeChallenge(c.env.DB, body.challengeId, "register");
  if (!challenge || !body.response) return c.json({ error: "this took too long; try again" }, 400);
  let info;
  try {
    const r = await verifyRegistrationResponse({ response: body.response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: false });
    if (!r.verified) return c.json({ error: "passkey check failed" }, 400);
    info = r.registrationInfo;
  } catch (e) { return c.json({ error: `passkey check failed: ${(e as Error).message}` }, 400); }
  const name = (body.name ?? "").trim().slice(0, 60) || "Passkey";
  const email = await registrationEmail(c.env.DB, c.get("admin"));
  if (!email) return c.json({ error: "sign in with your email first, so the passkey can be made for it" }, 409);
  const cred = info.credential;
  await c.env.DB.prepare("INSERT INTO admin_passkeys (id, public_key, counter, transports, name, created_by, created_at, email) VALUES (?,?,?,?,?,?,?,?)")
    .bind(cred.id, isoBase64URL.fromBuffer(cred.publicKey), cred.counter, cred.transports ? JSON.stringify(cred.transports) : null, name, c.get("admin"), new Date().toISOString(), email).run();
  // Adding a passkey proves this device holds it: sign this browser in with it,
  // so it can drop the ingest token (or an Access-only session).
  c.header("set-cookie", await createSession(c.env.DB, c.env.PUBLIC_BASE_URL, email, cred.id, "passkey"));
  return c.json({ id: cred.id, name }, 201);
});

/** What a device code is asking for, for the approval screen. */
passkeys.get("/device/:code", async (c) => {
  const row = await c.env.DB.prepare("SELECT device, approved_by, expires_at, claimed_at FROM admin_device_codes WHERE code = ?").bind(normCode(c.req.param("code"))).first<{ device: string; approved_by: string | null; expires_at: string; claimed_at: string | null }>();
  if (!row || row.claimed_at || row.expires_at < new Date().toISOString()) return c.json({ error: "that code has expired or was already used; get a new one on the other device" }, 404);
  return c.json({ device: row.device, approved: !!row.approved_by });
});

passkeys.post("/device/:code/approve", async (c) => {
  const r = await c.env.DB.prepare("UPDATE admin_device_codes SET approved_by = ? WHERE code = ? AND approved_by IS NULL AND claimed_at IS NULL AND expires_at > ?")
    .bind(c.get("admin"), normCode(c.req.param("code")), new Date().toISOString()).run();
  if (!r.meta.changes) return c.json({ error: "that code has expired or was already used; get a new one on the other device" }, 404);
  return c.json({ ok: true });
});

/** Remove a passkey; sessions it signed in end with it. */
passkeys.delete("/:id", async (c) => {
  const id = c.req.param("id");
  const r = await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM admin_passkeys WHERE id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM admin_sessions WHERE passkey_id = ?").bind(id),
  ]);
  if (!r[0]!.meta.changes) return c.json({ error: "not found" }, 404);
  return c.json({ ok: true });
});
