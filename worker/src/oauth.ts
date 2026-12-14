// OAuth for the MCP endpoint (src/mcp.ts). @cloudflare/workers-oauth-provider
// runs the authorization server (discovery, client registration, tokens; KV
// binding OAUTH_KV); this file is the part it leaves to the app: the consent
// page an admin approves an agent on. The admin's list of connected agents
// is src/agents.ts.
//
// The consent page needs the admin signed in in this browser. The session
// cookie is SameSite=Strict, so it doesn't arrive with the redirect from the
// agent's site: the page asks /api/whoami (same-origin, so the cookie is sent)
// to show who is signed in, and the form posts same-origin, where the session
// is checked again.
import { Hono } from "hono";
import OAuthProvider, { AuthorizationError, CimdFetchError, type ConsentDescription, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { browserAdmin } from "./auth.ts";
import { mcpHandler, READ, SCOPES, type McpProps, type Scope } from "./mcp.ts";

type OAuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

let provider: OAuthProvider<Env> | null = null;
/** Built on first use: the resource URL comes from PUBLIC_BASE_URL. */
export function oauthProvider(env: Env, defaultHandler: ExportedHandler<Env>): OAuthProvider<Env> {
  if (provider) return provider;
  const base = new URL(env.PUBLIC_BASE_URL).origin;
  provider = new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: mcpHandler as never,
    defaultHandler: defaultHandler as never,
    authorizeEndpoint: "/oauth/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: [...Object.keys(SCOPES), "offline_access"],
    requiredScopes: [READ],
    resourceMetadata: { resource: `${base}/mcp`, authorization_servers: [base], resource_name: "Playerr", bearer_methods_supported: ["header"] },
    accessTokenTTL: 3600,
    // A connected agent stays connected while it's used (30 days idle), for at most 90 days; then the admin approves it again.
    refreshTokenTTL: 90 * 86400,
    refreshTokenIdleTTL: 30 * 86400,
  });
  return provider;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * `formAction`: where the page's form may end up. CSP form-action also covers the redirect after
 * the post, so the consent page must allow the client's redirect URI, or the browser drops the
 * redirect back to the agent after Allow (and a second press finds the approval already used).
 */
function page(title: string, body: string, status = 200, headers = new Headers(), formAction = "'self'"): Response {
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("x-frame-options", "DENY");
  headers.set("content-security-policy", `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`);
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><title>${esc(title)} · Playerr</title><style>
body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 16px;background:Canvas;color:CanvasText}
h1{font-size:1.4rem;line-height:1.3}.box{border:1px solid color-mix(in srgb,CanvasText 20%,transparent);border-radius:10px;padding:12px 14px;margin:1rem 0}
label{display:flex;gap:.6rem;align-items:flex-start;margin:.5rem 0}label small{display:block;opacity:.7}.warn{color:#b45309}
button{font:inherit;padding:.55rem 1.1rem;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 30%,transparent);background:Canvas;color:CanvasText;cursor:pointer}
button.primary{background:#2563eb;border-color:#2563eb;color:#fff}button:disabled{opacity:.45;cursor:default}.row{display:flex;gap:.6rem;margin-top:1.2rem}
a{color:#2563eb}</style></head><body>${body}</body></html>`, { status, headers });
}

function consentPage(d: ConsentDescription, handle: string): string {
  const requested = new Set(d.scope);
  const ticked = (s: string) => s === READ || !requested.size || requested.has(s);
  const scopes = (Object.entries(SCOPES) as [Scope, string][]).map(([s, what]) =>
    `<label><input type="checkbox" name="scope" value="${s}"${ticked(s) ? " checked" : ""}${s === READ ? " disabled" : ""}><span>${esc(what)}<small>${s}</small></span></label>`).join("");
  return `<h1>Allow <strong>${esc(d.clientName)}</strong> to use Playerr for you?</h1>
<p>${d.clientDomain ? `Published by <strong>${esc(d.clientDomain)}</strong>.` : "This app registered itself, so its name isn't verified."}
Access goes to <strong>${esc(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? `<p class="warn"><strong>This sends access to an app on this computer.</strong> Continue only if you just started connecting it.</p>` : ""}
<p id="who">Checking who's signed in…</p>
<form method="post" class="box" onsubmit="setTimeout(()=>{for(const b of this.querySelectorAll('button'))b.disabled=true})">
<input type="hidden" name="handle" value="${esc(handle)}"><input type="hidden" name="scope" value="${READ}">
${scopes}${requested.has("offline_access") ? `<input type="hidden" name="scope" value="offline_access">` : ""}
<p><small>It acts as you, through the same checks as the admin pages. It can't delete albums, tracks or versions, upload, or see storage keys. Every call is logged, and you can disconnect it under Connected agents.</small></p>
<div class="row"><button class="primary" name="decision" value="approve" id="allow" disabled>Allow</button><button name="decision" value="deny">Deny</button></div>
</form>
<script>
fetch("/api/whoami",{credentials:"same-origin"}).then(r=>r.ok?r.json():null).then(w=>{
  const who=document.getElementById("who");
  if(w&&w.admin&&w.admin.includes("@")){who.textContent="Signed in as "+w.admin+".";document.getElementById("allow").disabled=false;}
  else{who.innerHTML='You aren\\'t signed in to Playerr in this browser. <a href="/admin" target="_blank" rel="noopener">Sign in</a> in a new tab, then <a href="" onclick="location.reload();return false">check again</a>.';}
}).catch(()=>{document.getElementById("who").textContent="Couldn't check the sign-in; reload to try again.";});
</script>`;
}

/** The redirect URI as a CSP source: its origin, or for a native app's private-use URI its scheme. */
function redirectSource(uri: string): string {
  const u = new URL(uri);
  return u.protocol === "https:" || u.protocol === "http:" ? u.origin : u.protocol;
}

export const oauth = new Hono<{ Bindings: OAuthEnv }>();

oauth.get("/authorize", async (c) => {
  try {
    const helpers = c.env.OAUTH_PROVIDER;
    const request = await helpers.parseAuthRequest(c.req.raw);
    const details = await helpers.describeConsent(request);
    const consent = await helpers.beginConsent(request);
    return page(`Allow ${details.clientName}`, consentPage(details, consent.handle), 200, consent.headers, `'self' ${redirectSource(details.redirectUri)}`);
  } catch (err) { return authError(err); }
});

oauth.post("/authorize", async (c) => {
  try {
    const helpers = c.env.OAUTH_PROVIDER;
    const base = new URL(c.env.PUBLIC_BASE_URL).origin;
    const origin = c.req.header("origin");
    if (origin && origin !== base && origin !== new URL(c.req.url).origin) return page("Not allowed", "<h1>This form came from another site.</h1>", 403);
    const form = await c.req.formData();
    const handle = String(form.get("handle") ?? "");
    if (form.get("decision") !== "approve") {
      const denied = await helpers.denyConsent(c.req.raw, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const admin = await browserAdmin(c.env, c.req.header("cookie"));
    if (!admin || !admin.includes("@")) return page("Sign in first", `<h1>Sign in to Playerr first</h1><p><a href="/admin" target="_blank" rel="noopener">Sign in</a> in a new tab, then go back and press Allow again.</p>`, 401);
    const scope = [...new Set(form.getAll("scope").map(String))];
    if (!scope.includes(READ)) scope.push(READ);
    const approved = await helpers.approveConsent(c.req.raw, handle, { scope });
    const client = await helpers.lookupClient(approved.request.clientId);
    const props: McpProps = { admin, client: client?.clientName || approved.request.clientId };
    const { redirectTo } = await helpers.completeAuthorization({
      request: approved.request, userId: admin, scope: approved.request.scope, props, metadata: { client: props.client, approved_at: new Date().toISOString() },
    });
    approved.headers.set("location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (err) { return authError(err); }
});

function authError(err: unknown): Response {
  if (err instanceof AuthorizationError && err.redirectTo) return Response.redirect(err.redirectTo, 302);
  if (err instanceof AuthorizationError) return page("Can't connect", `<h1>Can't connect this app</h1><p>${esc(err.description ?? "The request wasn't valid.")}</p><p>Start connecting again from the app.</p>`, 400);
  if (err instanceof CimdFetchError) return page("Can't connect", "<h1>Can't connect this app</h1><p>Its details couldn't be fetched to verify it.</p>", 400);
  throw err;
}
