import { Hono } from "hono";
import { api } from "./api.ts";
import { publicShare, shareCard } from "./shares.ts";
import { pair } from "./pair.ts";
import { auth } from "./passkeys.ts";
import { members } from "./members.ts";
import { runNotifications } from "./notify.ts";
import { dropOriginals } from "./wav.ts";
import { oauth, oauthProvider } from "./oauth.ts";
import { sweepAgentUploads } from "./ingest.ts";
export { IngestContainer } from "./container.ts";

const app = new Hono<{ Bindings: Env }>();

app.get("/healthz", (c) => c.json({ ok: true }));
app.route("/api", api);
app.route("/s", publicShare);
app.route("/pair", pair);
app.route("/auth", auth);
app.route("/m", members);
// The MCP endpoint's consent page; /mcp itself and the OAuth endpoints are the provider's (src/oauth.ts).
app.route("/oauth", oauth as unknown as Hono<{ Bindings: Env }>);

// The app (client share page + admin) is a single-page bundle in the assets
// binding. Static files are served before the Worker runs; these routes
// return index.html for the app's client-side routes.
async function appPage(c: { env: Env; req: { url: string; raw: Request } }): Promise<Response> {
  const assets = (c.env as Env & { ASSETS?: Fetcher }).ASSETS;
  if (!assets) return new Response(JSON.stringify({ error: "player app not deployed; use /s/:token/manifest" }), { status: 404, headers: { "content-type": "application/json" } });
  const url = new URL(c.req.url);
  url.pathname = "/index.html";
  return assets.fetch(new Request(url.toString(), { headers: c.req.raw.headers }));
}
app.get("/", (c) => appPage(c));
app.get("/admin", (c) => appPage(c));
app.get("/admin/*", (c) => appPage(c));
// A signed-in collaborator's albums (src/members.ts).
app.get("/projects", (c) => appPage(c));
app.get("/projects/*", (c) => appPage(c));
// Share links get their own title and Open Graph tags, so a link pasted into
// Messages, Slack or email previews as the album (or track) it opens.
app.get("/s/:token", async (c) => {
  const page = await appPage(c);
  if (!page.ok || !(page.headers.get("content-type") ?? "").includes("text/html")) return page;
  const card = await shareCard(c.env, c.req.param("token")).catch(() => null);
  if (!card) return page;
  // The album's artwork when it has some (and the link shows it without a password), else the app icon.
  const base = c.env.PUBLIC_BASE_URL || new URL(c.req.url).origin;
  const image = card.artwork ? new URL(`/s/${c.req.param("token")}/artwork`, base).toString() : new URL("/icon-maskable-512.png", base).toString();
  const meta = [
    ["og:title", card.title], ["og:description", card.description], ["og:site_name", "Playerr"], ["og:type", "music.album"],
    ["og:image", image], ...(card.artwork ? [] : [["og:image:width", "512"], ["og:image:height", "512"]]),
    ["twitter:card", "summary"], ["twitter:title", card.title], ["twitter:description", card.description],
  ];
  const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const tags = meta.map(([k, v]) => `<meta ${k!.startsWith("og:") ? "property" : "name"}="${k}" content="${esc(v!)}" />`).join("")
    + `<meta name="description" content="${esc(card.description)}" />`;
  const res = new HTMLRewriter()
    .on("title", { element(el) { el.setInnerContent(`${card.title} · Playerr`); } })
    .on("head", { element(el) { el.append(tags, { html: true }); } })
    .transform(page);
  const out = new Response(res.body, res);
  out.headers.set("cache-control", "private, no-store");
  return out;
});
app.get("/handoff/:code", (c) => appPage(c));

app.onError((err, c) => {
  console.error(JSON.stringify({ level: "error", path: c.req.path, message: err.message }));
  return c.json({ error: "internal error" }, 500);
});

const appHandler: ExportedHandler<Env> = { fetch: (req, env, ctx) => app.fetch(req, env, ctx) };

export default {
  // The OAuth provider answers /mcp (with a valid token), its discovery and token endpoints,
  // and passes everything else to the app with env.OAUTH_PROVIDER added.
  fetch: (req, env, ctx) => oauthProvider(env, appHandler).fetch(req, env, ctx),
  // Cron (wrangler.jsonc triggers): comment digests and download emails, and
  // deleting original bounces once their FLAC is verified (src/wav.ts), and
  // starting or expiring agent uploads (src/ingest.ts).
  scheduled(_event, env, ctx) { ctx.waitUntil(Promise.all([runNotifications(env), dropOriginals(env), sweepAgentUploads(env)])); },
} satisfies ExportedHandler<Env>;
