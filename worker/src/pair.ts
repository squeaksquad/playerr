// QR handoff. A computer (usually not signed in) asks for a pairing code and
// shows it as a QR code; a phone that already has a share open scans it and
// posts the share URL; the computer polls and opens the player. Codes live
// ten minutes, are claimed once, and carry nothing but a share URL on this
// origin.
import { Hono } from "hono";
import { now } from "./db.ts";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
function newCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("");
}
const TTL_MS = 10 * 60 * 1000;

export const pair = new Hono<{ Bindings: Env }>();

pair.use("*", async (c, next) => {
  const ip = c.req.header("cf-connecting-ip") ?? "local";
  const { success } = await c.env.SHARE_RL.limit({ key: `pair:${ip}` });
  if (!success) return c.json({ error: "too many requests" }, 429);
  await next();
});

pair.post("/", async (c) => {
  const code = newCode();
  const created = now(), expires = new Date(Date.now() + TTL_MS).toISOString();
  await c.env.DB.prepare("INSERT INTO pairings (code, url, created_at, expires_at, claimed_at) VALUES (?, NULL, ?, ?, NULL)").bind(code, created, expires).run();
  // Opportunistic cleanup of old codes.
  c.executionCtx.waitUntil(c.env.DB.prepare("DELETE FROM pairings WHERE expires_at < ?").bind(new Date(Date.now() - TTL_MS).toISOString()).run());
  return c.json({ code, expires_at: expires }, 201);
});

/** The phone side: attach a share URL to a code. */
pair.post("/:code", async (c) => {
  const code = c.req.param("code").toUpperCase();
  const body = await c.req.json<{ url?: string }>().catch(() => ({} as { url?: string }));
  const origin = new URL(c.req.url).origin;
  const m = body.url && /^\/s\/([A-Za-z0-9_-]{20,24})\/?$/.exec(new URL(body.url, origin).pathname);
  if (!m || new URL(body.url!, origin).origin !== origin) return c.json({ error: "url must be a share link on this site" }, 400);
  const row = await c.env.DB.prepare("SELECT * FROM pairings WHERE code = ?").bind(code).first<{ code: string; url: string | null; expires_at: string; claimed_at: string | null }>();
  if (!row || row.expires_at < now()) return c.json({ error: "that code has expired; show a fresh one on the other screen" }, 404);
  if (row.url) return c.json({ error: "that code was already used" }, 409);
  await c.env.DB.prepare("UPDATE pairings SET url = ? WHERE code = ?").bind(`${origin}/s/${m[1]}`, code).run();
  return c.json({ ok: true });
});

/** The computer side: poll until a URL arrives; it is handed over once. */
pair.get("/:code", async (c) => {
  const code = c.req.param("code").toUpperCase();
  const row = await c.env.DB.prepare("SELECT * FROM pairings WHERE code = ?").bind(code).first<{ code: string; url: string | null; expires_at: string; claimed_at: string | null }>();
  if (!row || row.expires_at < now()) return c.json({ status: "expired" }, 404);
  if (!row.url) return c.json({ status: "waiting", expires_at: row.expires_at });
  if (row.claimed_at) return c.json({ status: "expired" }, 404);
  await c.env.DB.prepare("UPDATE pairings SET claimed_at = ? WHERE code = ?").bind(now(), code).run();
  return c.json({ status: "ready", url: row.url });
});
