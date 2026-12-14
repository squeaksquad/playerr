// Connected agents (admin; mounted inside /api, behind requireAdmin): the MCP
// clients this admin approved on the consent page (src/oauth.ts), what they
// did (mcp_calls, migration 0029), and disconnecting one.
import { Hono } from "hono";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { AdminVars } from "./auth.ts";

type OAuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

export const agentsAdmin = new Hono<{ Bindings: OAuthEnv; Variables: AdminVars }>();

/** This admin's connected agents: one per grant, with its scopes and last use. */
agentsAdmin.get("/agents", async (c) => {
  const helpers = c.env.OAUTH_PROVIDER;
  const admin = c.get("admin");
  const grants = [];
  let cursor: string | undefined;
  do {
    const page = await helpers.listUserGrants(admin, { cursor, limit: 100 });
    grants.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  const last = (await c.env.DB.prepare("SELECT client_id, MAX(at) AS at, COUNT(*) AS calls FROM mcp_calls WHERE admin = ? GROUP BY client_id").bind(admin)
    .all<{ client_id: string | null; at: string; calls: number }>()).results;
  return c.json(grants.map((g) => {
    const used = last.find((l) => l.client_id === g.clientId);
    return {
      id: g.id, client: (g.metadata as { client?: string } | null)?.client ?? g.clientId, client_id: g.clientId, scope: g.scope,
      connected_at: new Date(g.createdAt * 1000).toISOString(), expires_at: g.expiresAt ? new Date(g.expiresAt * 1000).toISOString() : null,
      last_used_at: used?.at ?? null, calls: used?.calls ?? 0,
    };
  }).sort((a, b) => b.connected_at.localeCompare(a.connected_at)));
});

/** Disconnect an agent: its tokens stop working (an access token already issued lasts at most its hour). */
agentsAdmin.delete("/agents/:id", async (c) => {
  await c.env.OAUTH_PROVIDER.revokeGrant(c.req.param("id"), c.get("admin"));
  return c.body(null, 204);
});

/** What agents did for this admin, newest first. */
agentsAdmin.get("/agents/log", async (c) => {
  const limit = Math.min(Math.max(Number(c.req.query("limit")) || 100, 1), 500);
  const { results } = await c.env.DB.prepare("SELECT at, client, tool, args, error FROM mcp_calls WHERE admin = ? ORDER BY at DESC LIMIT ?").bind(c.get("admin"), limit).all();
  return c.json(results);
});
