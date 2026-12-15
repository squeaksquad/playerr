// The MCP endpoint (/mcp): tools an AI agent calls to act for a signed-in
// admin, after the admin approved it on the consent page (src/oauth.ts).
//
// Every tool goes through the admin API (src/api.ts) in-process, so the API's
// validation and rules apply unchanged; the agent never holds an admin
// session or INGEST_TOKEN, only its own OAuth token. What it may do depends on
// the scopes the admin granted: tools outside them aren't even listed. Every
// call is recorded in mcp_calls (migration 0029). Results never include object
// keys, token hashes or password hashes.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import { api } from "./api.ts";
import { internalAdminRequest } from "./auth.ts";

export const SCOPES = {
  "playerr:read": "See albums, tracks, versions, comments, links and their activity",
  "playerr:comment": "Add, resolve and carry forward comments",
  "playerr:manage": "Create albums and upload audio; create, change and revoke share links; rename, reorder, label and approve",
} as const;
export type Scope = keyof typeof SCOPES;
export const READ: Scope = "playerr:read";

/** What the consent page stores with a grant (encrypted by the provider; only the token holder can unwrap it). */
export interface McpProps { admin: string; client: string }

class ToolError extends Error {}

/** Keys an agent never needs and must not see: storage keys, hashes, waveform blobs. */
const HIDDEN = new Set(["flac_key", "original_key", "artwork_key", "token_hash", "token_enc", "password_hash", "ip_hash", "peaks", "pcm_md5", "original_sha256"]);
function clean(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(clean);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([k]) => !HIDDEN.has(k)).map(([k, x]) => [k, clean(x)]));
  return v;
}

/** Display only: positions stay integer samples everywhere; this is the m:ss.mmm an agent can quote. */
export function clock(samples: number, rate: number): string {
  const ms = Math.round((samples / rate) * 1000);
  const m = Math.floor(ms / 60000), s = Math.floor(ms / 1000) % 60;
  return `${m}:${String(s).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
}

/** "1:23", "1:23.5", "83.5" or 83.5 → samples at this rate. */
export function toSamples(at: string | number, rate: number): number {
  let seconds: number;
  if (typeof at === "number") seconds = at;
  else {
    const m = /^\s*(?:(\d+):)?(\d+(?:\.\d+)?)\s*$/.exec(at);
    if (!m) throw new ToolError(`can't read "${at}" as a time; use m:ss, m:ss.mmm or seconds`);
    seconds = Number(m[1] ?? 0) * 60 + Number(m[2]);
  }
  if (!Number.isFinite(seconds) || seconds < 0) throw new ToolError("time must be zero or more");
  return Math.round(seconds * rate);
}

type Call = (method: string, path: string, body?: unknown) => Promise<any>;

function tools(server: McpServer, env: Env, granted: Set<string>, call: Call, record: (tool: string, args: unknown, error: string | null) => void) {
  const tool = <S extends z.ZodRawShape>(name: string, scope: Scope, description: string, shape: S, readOnly: boolean, run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>) => {
    if (!granted.has(scope)) return;
    (server.registerTool as Function)(name, { description, inputSchema: shape, annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: false } },
      async (args: z.infer<z.ZodObject<S>>) => {
        try {
          const out = await run(args);
          record(name, args, null);
          return { content: [{ type: "text", text: JSON.stringify(clean(out), null, 1) }] };
        } catch (err) {
          const message = err instanceof ToolError ? err.message : "internal error";
          if (!(err instanceof ToolError)) console.error(JSON.stringify({ level: "error", message: "mcp tool failed", tool: name, error: (err as Error).message }));
          record(name, args, message);
          return { isError: true, content: [{ type: "text", text: message }] };
        }
      });
  };

  const version = async (id: string) => {
    const v = await env.DB.prepare("SELECT id, track_id, sample_rate, duration_samples FROM versions WHERE id = ?").bind(id).first<{ id: string; track_id: string; sample_rate: number; duration_samples: number }>();
    if (!v) throw new ToolError("version not found");
    return v;
  };
  /** An album's id from its id or slug, without marking its comments seen. */
  const albumId = async (idOrSlug: string): Promise<string> => (await call("GET", `/albums/${encodeURIComponent(idOrSlug)}?seen=0`)).id;
  const enc = encodeURIComponent;
  const album = z.string().describe("The album's id or slug");

  // ---- read ----
  tool("list_albums", READ, "Every album, newest first, with track counts, approval progress, and how many client comments arrived since the admin last opened it.", {}, true,
    async () => (await call("GET", "/albums")).map((a: any) => ({
      id: a.id, slug: a.slug, title: a.title, artist: a.artist, single: !!a.single, approved_at: a.approved_at,
      tracks: a.track_count, tracks_approved: a.tracks_approved, new_client_comments: a.new_comments, last_upload: a.last_upload, last_client_comment: a.last_comment,
    })));

  tool("get_album", READ, "One album: its tracks in order, each track's versions (ids, sample rate, length, loudness), approvals, deliverables, collaborators. Doesn't mark comments as seen.",
    { album }, true, async ({ album }) => {
      const a = await call("GET", `/albums/${enc(album)}?seen=0`);
      for (const t of a.tracks ?? []) for (const v of t.versions ?? []) v.duration = clock(v.duration_samples, v.sample_rate);
      return a;
    });

  tool("list_comments", READ, "The comments on one version, in time order. position_samples is the exact position; time is the same as m:ss.mmm. Replies carry parent_id.",
    { version_id: z.string() }, true, async ({ version_id }) => {
      const v = await version(version_id);
      return (await call("GET", `/versions/${enc(version_id)}/comments`)).map((c: any) => ({ ...c, time: clock(c.position_samples, v.sample_rate), resolved: !!c.resolved, from_client: !!c.share_id }));
    });

  tool("list_links", READ, "Share links (not collaborators' players), newest first: label, scope, downloads, expiry, password, revoked. Pass an album or track id to narrow it. Links themselves aren't listed; get_link returns one.",
    { scope_id: z.string().optional().describe("An album id or track id") }, true,
    async ({ scope_id }) => call("GET", `/shares${scope_id ? `?scope_id=${enc(scope_id)}` : ""}`));

  tool("album_activity", READ, "Who opened, played and downloaded an album's links: per link, counts by kind, places, and the last time; plus the 50 newest events.",
    { album }, true, async ({ album }) => {
      const a = await call("GET", `/albums/${enc(await albumId(album))}/activity`);
      const per = new Map<string, { counts: Record<string, number>; last: string | null; places: Set<string> }>();
      for (const e of a.events) {
        const p = per.get(e.share_id) ?? { counts: {}, last: null, places: new Set<string>() };
        p.counts[e.kind] = (p.counts[e.kind] ?? 0) + 1;
        if (!p.last || e.at > p.last) p.last = e.at;
        const place = [e.city, e.region, e.country].filter(Boolean).join(", ");
        if (place) p.places.add(place);
        per.set(e.share_id, p);
      }
      return {
        links: a.shares.map((s: any) => ({ ...s, ...(per.has(s.id) ? { events: per.get(s.id)!.counts, last_event: per.get(s.id)!.last, places: [...per.get(s.id)!.places] } : { events: {} }) })),
        recent: a.events.slice(0, 50), truncated: a.truncated,
      };
    });

  tool("list_uploads", READ,
    "Recent uploads (from the browser or create_upload) being processed into versions, newest first, optionally for one album. status: awaiting_file (create_upload made it; PUT the file), "
    + "queued, running (message says the stage), done (track_id and version_id are set), error (message says why). An awaiting_file upload whose file has arrived is started by this call, "
    + "so after PUTting files, poll this every 10-20 s until each is done or error. Processing a file takes about a minute, longer for long files.",
    { album: album.optional() }, true, async ({ album }) => {
      const path = `/ingest${album ? `?album_id=${enc(await albumId(album))}` : ""}`;
      const jobs = await call("GET", path);
      const waiting = jobs.filter((j: any) => j.status === "awaiting_file");
      if (!waiting.length) return jobs;
      // Start the ones whose file landed (finalize answers 409 for those still waiting), then list again.
      await Promise.all(waiting.map((j: any) => call("POST", `/ingest/${enc(j.id)}/finalize`).catch(() => null)));
      return call("GET", path);
    });

  // ---- comment ----
  tool("add_comment", "playerr:comment",
    "Add a comment to a version at a position, or reply to a top-level comment (a reply takes its parent's position). Clients with a link to the album see it under author_name, so use the engineer's own name unless told otherwise.",
    {
      version_id: z.string(), body: z.string().max(4000), author_name: z.string().max(80).describe("Shown to clients; normally the engineer's own name"),
      at: z.union([z.string(), z.number()]).optional().describe("Where in the track: m:ss, m:ss.mmm or seconds"),
      position_samples: z.number().int().optional().describe("Exact position in samples; overrides at"),
      parent_id: z.string().optional().describe("Reply to this top-level comment"),
    }, false, async ({ version_id, body, author_name, at, position_samples, parent_id }) => {
      const v = await version(version_id);
      const position = position_samples ?? (at !== undefined ? toSamples(at, v.sample_rate) : undefined);
      if (position === undefined && !parent_id) throw new ToolError("give at, position_samples, or parent_id");
      const c = await call("POST", `/versions/${enc(version_id)}/comments`, { author_name, body, position_samples: position, parent_id });
      return { ...c, time: clock(c.position_samples, v.sample_rate) };
    });

  tool("resolve_comment", "playerr:comment", "Mark a top-level comment resolved, or unresolved with resolved: false.",
    { comment_id: z.string(), resolved: z.boolean().default(true) }, false,
    async ({ comment_id, resolved }) => call("POST", `/comments/${enc(comment_id)}/resolve`, { resolved }));

  tool("carry_forward_comments", "playerr:comment", "Copy comments onto a version from another version of the same track (default: the previous version, unresolved only). Running it twice copies nothing new.",
    { version_id: z.string(), from_version_id: z.string().optional(), unresolved_only: z.boolean().default(true) }, false,
    async ({ version_id, ...body }) => call("POST", `/versions/${enc(version_id)}/carry-forward`, body));

  // ---- manage ----
  const linkFields = {
    label: z.string().max(200).optional().describe("Who it's for; only the admin sees it"),
    allow_download: z.boolean().optional(), download_format: z.enum(["original", "flac", "both"]).optional().describe("original means WAV"),
    expires_at: z.string().nullable().optional().describe("ISO 8601, or null for never"),
    password: z.string().nullable().optional().describe("A new password, or null to remove it"),
    preview_title: z.string().max(120).nullable().optional().describe("Title of the link's preview card"),
  };
  tool("create_link", "playerr:manage", "Create a share link to an album or one track. The returned url is the only time this link is shown in full by this tool; give it to the user and don't store it elsewhere.",
    { scope: z.enum(["album", "track"]), id: z.string().describe("The album id or slug, or the track id"), ...linkFields }, false,
    async ({ scope, id, ...rest }) => {
      const scope_id = scope === "album" ? await albumId(id) : id;
      const { token: _token, ...share } = await call("POST", "/shares", { scope, scope_id, ...rest });
      return share; // carries url; the bare token is left out
    });

  tool("get_link", "playerr:manage", "The full URL of an existing, unrevoked share link.",
    { link_id: z.string() }, true, async ({ link_id }) => call("GET", `/shares/${enc(link_id)}/link`));

  tool("update_link", "playerr:manage", "Change a link's settings. The URL stays the same, so people who have it get the new rules. Changing or removing the password makes everyone unlock again.",
    { link_id: z.string(), ...linkFields }, false, async ({ link_id, ...body }) => call("PATCH", `/shares/${enc(link_id)}`, body));

  tool("revoke_link", "playerr:manage", "Revoke a share link: it stops working at once, for everyone, and can't be restored (a new link can be made).",
    { link_id: z.string() }, false, async ({ link_id }) => call("POST", `/shares/${enc(link_id)}/revoke`));

  tool("update_album", "playerr:manage", "Change an album's title, artist, deliverables link (https) and its button name, approval (true marks it and its tracks approved; false resets it so the client approves again), or single (null: automatic).",
    {
      album, title: z.string().optional(), artist: z.string().nullable().optional(),
      deliverables_url: z.string().nullable().optional(), deliverables_label: z.string().nullable().optional(),
      approved: z.boolean().optional(), single: z.boolean().nullable().optional(),
    }, false, async ({ album, ...body }) => call("PATCH", `/albums/${enc(await albumId(album))}`, body));

  tool("update_track", "playerr:manage", "Rename a track, or set its approval (approved, optionally on a given version_id), or its own deliverables link and button name. One kind of change per call.",
    {
      track_id: z.string(), title: z.string().optional(), approved: z.boolean().optional(), version_id: z.string().optional(),
      deliverables_url: z.string().nullable().optional(), deliverables_label: z.string().nullable().optional(),
    }, false, async ({ track_id, ...body }) => call("PATCH", `/tracks/${enc(track_id)}`, body));

  tool("update_version", "playerr:manage", "Label a version (\"vocal up\"; null clears it) or mark it a rough.",
    { version_id: z.string(), label: z.string().max(60).nullable().optional(), rough: z.boolean().optional() }, false,
    async ({ version_id, ...body }) => call("PATCH", `/versions/${enc(version_id)}`, body));

  // ---- create and upload (same scope as the other admin changes) ----
  tool("create_album", "playerr:manage",
    "Create an album, as the admin page does (the slug comes from the title). An album with the same title and artist already existing is returned instead of a second one. "
    + "To add audio: create_upload for each file, PUT each file to its put_url, then poll list_uploads until every upload is done.",
    { title: z.string().min(1).max(200), artist: z.string().max(200).optional(), single: z.boolean().nullable().optional().describe("true or false: the admin's choice; null or absent: automatic (a single when it has one track)") }, false,
    async ({ title, artist, single }) => {
      let a = await call("POST", "/albums", { title, artist });
      if (single !== undefined && single !== null) a = await call("PATCH", `/albums/${enc(a.id)}`, { single });
      return { id: a.id, slug: a.slug, title: a.title, artist: a.artist };
    });

  tool("create_upload", "playerr:manage",
    "Get a URL to upload one audio file into an album, where it is processed into a version exactly like a file dropped on the admin page: a file named like an existing track "
    + "(\"02 - Song Name.wav\") becomes its next version, anything else a new track; or pass track_id to make it the next version of that track. "
    + "Then PUT the file's bytes to put_url with required_headers (e.g. curl -X PUT -H 'content-type: audio/wav' --upload-file file.wav \"$put_url\"); the URL works once, for this file only, "
    + "until expires_at (one hour), up to max_bytes. Then poll list_uploads until this upload_id is done (or call finalize_upload to start it at once). "
    + "WAV, AIFF and FLAC must be 16- or 24-bit fixed point (not 32-bit float); MP3 and M4A are decoded to 24-bit first, which suits roughs. A track's versions share one sample rate.",
    {
      album, filename: z.string().min(1).max(200).describe("The file's name, with its extension: .wav, .aif, .aiff, .flac, .mp3 or .m4a. It names the track, as on the admin page"),
      rough: z.boolean().default(false).describe("Mark the version a rough"),
      label: z.string().max(60).optional().describe("Version label, e.g. \"vocal up\""),
      track_id: z.string().optional().describe("Add as the next version of this track (in the same album) instead of matching by filename"),
    }, false,
    async ({ album, filename, rough, label, track_id }) => call("POST", "/ingest/presigned", { album_id: await albumId(album), filename, rough, label, track_id }));

  tool("finalize_upload", "playerr:manage",
    "Start processing a create_upload file right after its PUT finished, instead of waiting for list_uploads or the server's 5-minute sweep to notice it. Errors if the file hasn't arrived.",
    { upload_id: z.string() }, false, async ({ upload_id }) => call("POST", `/ingest/${enc(upload_id)}/finalize`));

  tool("reorder_tracks", "playerr:manage", "Put an album's tracks in a new order: every track id of the album, exactly once.",
    { album, track_ids: z.array(z.string()) }, false,
    async ({ album, track_ids }) => call("PUT", `/albums/${enc(await albumId(album))}/order`, { track_ids }));
}

/** The /mcp handler, behind the OAuth provider: ctx.props is the grant's McpProps, ctx.auth.scope what was granted. */
export const mcpHandler = {
  async fetch(request: Request, env: Env, ctx: OAuthResourceContext<McpProps>): Promise<Response> {
    const props = ctx.props;
    const granted = new Set(ctx.auth.scope);
    const via = `mcp:${props.client}`.slice(0, 120);
    const base = env.PUBLIC_BASE_URL || new URL(request.url).origin;

    const call: Call = async (method, path, body) => {
      const req = internalAdminRequest(new Request(new URL(path, base), {
        method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
      }), props.admin, via);
      const res = await api.fetch(req, env, ctx);
      const data = res.status === 204 ? { ok: true } : await res.json().catch(() => null) as any;
      if (!res.ok) throw new ToolError(data?.error ?? `request failed (${res.status})`);
      return data;
    };
    const record = (tool: string, args: unknown, error: string | null) => {
      const safe = { ...(args as Record<string, unknown>) };
      if (typeof safe.password === "string") safe.password = "(set)";
      ctx.waitUntil(env.DB.prepare("INSERT INTO mcp_calls (at, admin, client_id, client, tool, args, error) VALUES (?,?,?,?,?,?,?)")
        .bind(new Date().toISOString(), props.admin, ctx.auth.clientId ?? null, props.client, tool, JSON.stringify(safe).slice(0, 4000), error).run()
        .catch((err: Error) => console.error(JSON.stringify({ level: "error", message: "mcp audit insert failed", error: err.message }))));
    };

    const server = new McpServer({ name: "playerr", version: "1.0.0" }, {
      instructions: "Playerr shares mixes and masters with clients. Positions are integer samples at the version's own sample rate; tools also accept and show m:ss.mmm. "
        + "Albums contain tracks; a track's versions are successive bounces of it. Share links go to clients: confirm with the user before creating, changing or revoking one, or before a comment clients will see. "
        + "To upload audio: create_album (or use an existing album), then create_upload for each file, PUT each file's bytes to its put_url with its required_headers, then poll list_uploads until each upload is done.",
    });
    tools(server, env, granted, call, record);
    // Stateless: a new server and transport per request, JSON responses (no SSE stream to hold open).
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};
