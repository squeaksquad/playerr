// Admin API client. The normal sign-in is a passkey: the Worker then sets an
// HttpOnly session cookie (30 days from last use) that authenticates these
// calls. The Worker's INGEST_TOKEN still works as a bearer token (local dev,
// first setup); it is kept in localStorage only until a passkey replaces it.
// A Cloudflare Access cookie is also accepted.
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { API_BASE, type Comment } from "./api.ts";

export interface Album { id: string; slug: string; title: string; artist: string | null; artwork_key: string | null; deliverables_url: string | null; deliverables_label?: string | null;
  approved_at: string | null; approved_by: string | null; approved_share_id: string | null; single?: number; single_auto?: number; created_at: string; updated_at: string;
  /** JSON array of addresses emailed when the album is approved, or null. */
  collaborators?: string | null;
  /** Album list only: client comments since the admin last opened the album. */
  new_comments?: number;
  /** Album list only: how many tracks it has, and how many of them are approved. */
  track_count?: number; tracks_approved?: number;
  /** Album list only: newest version upload and newest client comment. */
  last_upload?: string | null; last_comment?: string | null }
export interface Version {
  id: string; track_id: string; version_number: number; rough?: number; label: string | null; notes: string | null; original_filename: string; original_bytes: number; flac_bytes: number;
  sample_rate: number; bit_depth: number; channels: number; duration_samples: number;
  integrated_lufs: number | null; loudness_range: number | null; true_peak_dbtp: number | null; sample_peak_dbfs: number | null; pcm_md5: string; created_at: string; peaks: string | null;
}
export interface Track { id: string; album_id: string; position: number; title: string; created_at: string; versions: Version[];
  approved_at?: string | null; approved_by?: string | null; approved_version_id?: string | null; approved_share_id?: string | null;
  /** The track's own deliverables (a single from the album), shown on its card once approved. */
  deliverables_url?: string | null; deliverables_label?: string | null }
/** Someone else on the project (migration 0025): emailed on approvals, can sign in to listen, and with
 *  can_add_links add their own deliverables links. */
export interface Collaborator { id: string; album_id: string; email: string; name: string | null; can_add_links: number; created_at: string; signed_in: boolean }
/** A labeled deliverables link: a collaborator's (`by` their name or address), or the engineer's (`collaborator_id` and `by` null). */
export interface CollaboratorLinkRow { id: string; album_id: string; track_id: string | null; collaborator_id: string | null; label: string; url: string; by: string | null; created_at: string; updated_at: string }
type CollaboratorsState = { collaborators: Collaborator[]; collaborator_links: CollaboratorLinkRow[] };
export interface AlbumDetail extends Album, Partial<CollaboratorsState> { tracks: Track[];
  /** Clients who asked to be emailed when the deliverables are ready (the album's, or with track_id one track's). */
  deliverables_requests?: { email: string; created_at: string; notified_at: string | null; track_id?: string | null; track_title?: string | null }[] }
export interface Share {
  id: string; scope: "album" | "track"; scope_id: string; label: string | null; allow_download: number; download_format: "original" | "flac" | "both";
  has_password: boolean; link_available: boolean; expires_at: string | null; revoked_at: string | null; created_at: string; token?: string; url?: string;
  /** The link's own title for its preview card; null: the default ("<name> · <newest version>"). */
  preview_title: string | null;
}
export interface IngestJob { id: string; album_id: string; key: string; filename: string; label: string | null; status: "awaiting_file" | "queued" | "running" | "done" | "error"; message: string | null; track_id: string | null; version_id: string | null; created_at: string; updated_at: string }
export interface ShareEvent { kind: "open" | "play" | "download" | "deliverables"; version_id: string | null; ip_hash: string | null; at: string;
  /** "zip": a file sent in a Download all zip. */
  via?: "zip" | null }
/** GET /albums/:id/activity: the album's links (collaborators' players too), its labeled deliverables links, and their events, newest first. */
export interface ActivityEvent { share_id: string; kind: "open" | "play" | "download" | "deliverables"; version_id: string | null; ip_hash: string | null; at: string;
  /** "zip": sent in a Download all zip; "link:<id>": a labeled deliverables link. */
  via: string | null;
  /** Cloudflare's guess at where the request came from (null before migration 0028, or unknown). */
  country: string | null; region: string | null; city: string | null; device: string | null }
export interface AlbumActivity {
  shares: { id: string; scope: "album" | "track"; scope_id: string; label: string | null; revoked_at: string | null; created_at: string; collaborator_id: string | null; collaborator: string | null }[];
  links: { id: string; track_id: string | null; label: string }[];
  events: ActivityEvent[];
  /** Only the newest events came back. */
  truncated: boolean;
}

export class AdminAuthError extends Error {}

const KEY = "playerr.admin.token";
export const adminToken = {
  get: (): string | null => {
    try {
      const t = localStorage.getItem(KEY);
      if (t) return t;
      // Tokens saved before sign-in became persistent lived in sessionStorage; promote one if present.
      const old = sessionStorage.getItem(KEY);
      if (old) { localStorage.setItem(KEY, old); sessionStorage.removeItem(KEY); }
      return old;
    } catch { return null; }
  },
  set: (t: string) => { try { localStorage.setItem(KEY, t); } catch {} },
  clear: () => { try { localStorage.removeItem(KEY); sessionStorage.removeItem(KEY); } catch {} },
};

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> ?? {}) };
  const token = adminToken.get();
  if (token) headers.authorization = `Bearer ${token}`;
  if (init.body && !headers["content-type"]) headers["content-type"] = "application/json";
  const r = await fetch(`${API_BASE}/api${path}`, { ...init, headers, credentials: "include" });
  if (r.status === 401) throw new AdminAuthError("unauthorized");
  if (r.status === 204) return undefined as T;
  const data = await r.json().catch(() => ({})) as T & { error?: string };
  if (!r.ok) throw new Error(data.error ?? `request failed (${r.status})`);
  return data;
}

const PART_BYTES = 48 * 1024 * 1024;

/** Multipart upload of a browser file to R2 through the Worker, with progress in bytes. */
export async function uploadFile(file: File, key: string, onProgress: (sent: number) => void): Promise<void> {
  const created = await call<{ uploadId: string }>("/uploads", { method: "POST", body: JSON.stringify({ key, contentType: file.type || "application/octet-stream" }) });
  const parts: { partNumber: number; etag: string }[] = [];
  try {
    for (let offset = 0, n = 1; offset < file.size; offset += PART_BYTES, n++) {
      const chunk = file.slice(offset, Math.min(offset + PART_BYTES, file.size));
      const headers: Record<string, string> = { "content-type": "application/octet-stream" };
      const token = adminToken.get();
      if (token) headers.authorization = `Bearer ${token}`;
      // Phones on flaky links drop connections mid-part; retry each part a few times.
      let p: { partNumber: number; etag: string } | null = null, lastErr = "";
      for (let attempt = 1; attempt <= 4 && !p; attempt++) {
        try {
          const r = await fetch(`${API_BASE}/api/uploads/part?key=${encodeURIComponent(key)}&uploadId=${encodeURIComponent(created.uploadId)}&part=${n}`, { method: "PUT", headers, body: chunk, credentials: "include" });
          if (!r.ok) throw new Error(`server said ${r.status}`);
          p = await r.json() as { partNumber: number; etag: string };
        } catch (e) {
          lastErr = (e as Error).message;
          if (attempt < 4) await new Promise((res) => setTimeout(res, 1000 * attempt));
        }
      }
      if (!p) throw new Error(`upload of part ${n} failed after 4 attempts (${lastErr})`);
      parts.push(p);
      onProgress(Math.min(offset + PART_BYTES, file.size));
    }
    await call("/uploads/complete", { method: "POST", body: JSON.stringify({ key, uploadId: created.uploadId, parts }) });
  } catch (e) {
    await call("/uploads/abort", { method: "POST", body: JSON.stringify({ key, uploadId: created.uploadId }) }).catch(() => {});
    throw e;
  }
}

export interface Passkey { id: string; name: string; email: string | null; created_by: string; created_at: string; last_used_at: string | null }

async function authCall<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(`${API_BASE}/auth${path}`, {
    method: "POST", credentials: "include",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({})) as T & { error?: string };
  if (!r.ok) throw new Error(data.error ?? `request failed (${r.status})`);
  return data;
}

/** Name for a new passkey from the device it's made on. */
export function deviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  return "This device";
}

/** The browser's "cancelled" error, which shouldn't show as a failure. */
export const isCancel = (e: unknown) => (e as Error)?.name === "NotAllowedError" || (e as Error)?.name === "AbortError";

export const passkeyAuth = {
  supported: () => typeof window !== "undefined" && "PublicKeyCredential" in window,
  async signIn(): Promise<string> {
    const { challengeId, options } = await authCall<{ challengeId: string; options: Parameters<typeof startAuthentication>[0]["optionsJSON"] }>("/login/options");
    const response = await startAuthentication({ optionsJSON: options });
    const { admin: who } = await authCall<{ admin: string }>("/login/verify", { challengeId, response });
    adminToken.clear();
    return who;
  },
  /** Add a passkey on this device; the Worker signs this browser in with it, so the stored token goes. */
  async add(name: string): Promise<void> {
    const { challengeId, options } = await call<{ challengeId: string; options: Parameters<typeof startRegistration>[0]["optionsJSON"] }>("/passkeys/register/options", { method: "POST" });
    const response = await startRegistration({ optionsJSON: options });
    await call("/passkeys/register/verify", { method: "POST", body: JSON.stringify({ challengeId, response, name }) });
    adminToken.clear();
  },
  list: () => call<Passkey[]>("/passkeys"),
  /** A one-time code to an admin email address: the way in on a new device. */
  emailStart: (email: string) => authCall<{ ok: true; message: string }>("/email/start", { email }),
  /** `member`: a collaborator (not an admin) signed in; their pages are under /projects. */
  async emailVerify(email: string, code: string): Promise<{ admin?: string; member?: string }> {
    const who = await authCall<{ admin?: string; member?: string }>("/email/verify", { email, code });
    if (who.admin) adminToken.clear();
    return who;
  },
  /** New device: get a code to show, then poll until a signed-in admin approves it. */
  startDevice: (device: string) => authCall<{ code: string; poll: string; expires_at: string }>("/device", { device }),
  async pollDevice(code: string, poll: string): Promise<"waiting" | "ready" | "expired"> {
    const r = await fetch(`${API_BASE}/auth/device/${code}`, { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify({ poll }) });
    const data = await r.json().catch(() => ({ status: "expired" })) as { status: "waiting" | "ready" | "expired" };
    if (data.status === "ready") adminToken.clear();
    return data.status;
  },
  /** Signed-in side: what's asking, and approve it. */
  deviceInfo: (code: string) => call<{ device: string; approved: boolean }>(`/passkeys/device/${encodeURIComponent(code)}`),
  approveDevice: (code: string) => call<{ ok: true }>(`/passkeys/device/${encodeURIComponent(code)}/approve`, { method: "POST" }),
  remove: (id: string) => call<{ ok: true }>(`/passkeys/${encodeURIComponent(id)}`, { method: "DELETE" }),
  async signOut(): Promise<void> {
    adminToken.clear();
    await authCall("/logout").catch(() => {});
  },
};

export interface Agent { id: string; client: string; client_id: string; scope: string[]; connected_at: string; expires_at: string | null; last_used_at: string | null; calls: number }
export interface AgentCall { at: string; client: string; tool: string; args: string; error: string | null }

export interface NotificationPrefs {
  comments: "off" | "hourly" | "daily"; downloads: "off" | "instant" | "daily"; approvals: number; digest_hour: number; timezone: string;
}
export interface NotificationState { email: string | null; prefs: NotificationPrefs | null; configured: boolean; email_ready: boolean }

export const admin = {
  notifications: () => call<NotificationState>("/notifications"),
  saveNotifications: (p: NotificationPrefs) => call<NotificationState>("/notifications", { method: "PUT", body: JSON.stringify(p) }),
  testNotification: () => call<{ ok: true }>("/notifications/test", { method: "POST" }),
  /** AI agents connected through the MCP endpoint (worker/src/agents.ts), and what they did. */
  agents: () => call<Agent[]>("/agents"),
  agentLog: (limit = 50) => call<AgentCall[]>(`/agents/log?limit=${limit}`),
  disconnectAgent: (id: string) => call<{ ok: true }>(`/agents/${encodeURIComponent(id)}`, { method: "DELETE" }),
  whoami: () => call<{ admin: string; via: "token" | "passkey" | "email" | "access" | "device" | "session" }>("/whoami"),
  albums: () => call<Album[]>("/albums"),
  album: (id: string) => call<AlbumDetail>(`/albums/${id}`),
  createAlbum: (body: { title: string; artist?: string }) => call<Album>("/albums", { method: "POST", body: JSON.stringify(body) }),
  setArtwork: (id: string, image: Blob) => call<Album>(`/albums/${id}/artwork`, { method: "PUT", body: image, headers: { "content-type": image.type } }),
  removeArtwork: (id: string) => call<Album>(`/albums/${id}/artwork`, { method: "DELETE" }),
  /** The album's artwork for <img>; `v` changes with the image so a new one isn't served from cache. */
  artworkUrl: (a: Pick<Album, "id" | "artwork_key">) => a.artwork_key ? `${API_BASE}/api/albums/${a.id}/artwork?v=${a.artwork_key.slice(8, 20)}` : null,
    updateAlbum: (id: string, body: { title?: string; artist?: string | null; deliverables_url?: string | null; deliverables_label?: string | null; approved?: boolean; single?: boolean | null }) => call<Album>(`/albums/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteAlbum: (id: string) => call<{ tracks_deleted: number; versions_deleted: number; files_deleted: number; links_revoked: number }>(`/albums/${id}`, { method: "DELETE" }),
  updateVersion: (id: string, body: { label?: string | null; rough?: boolean }) => call<{ id: string; label: string | null; rough: number }>(`/versions/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  renameTrack: (id: string, title: string) => call<Track>(`/tracks/${id}`, { method: "PATCH", body: JSON.stringify({ title }) }),
  addCollaborator: (albumId: string, body: { email: string; name?: string | null; can_add_links?: boolean }) =>
    call<CollaboratorsState>(`/albums/${albumId}/collaborators`, { method: "POST", body: JSON.stringify(body) }),
  updateCollaborator: (id: string, body: { name?: string | null; can_add_links?: boolean }) =>
    call<CollaboratorsState>(`/collaborators/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  removeCollaborator: (id: string) => call<CollaboratorsState>(`/collaborators/${id}`, { method: "DELETE" }),
  reinviteCollaborator: (id: string) => call<{ sent: boolean }>(`/collaborators/${id}/invite`, { method: "POST" }),
  addLink: (albumId: string, body: { label: string; url: string; track_id?: string | null }) =>
    call<CollaboratorsState>(`/albums/${albumId}/links`, { method: "POST", body: JSON.stringify(body) }),
  updateLink: (id: string, body: { label?: string; url?: string }) => call<CollaboratorsState>(`/collaborator-links/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  removeCollaboratorLink: (id: string) => call<CollaboratorsState>(`/collaborator-links/${id}`, { method: "DELETE" }),
  setTrackDeliverables: (id: string, url: string | null, label?: string | null) => call<Track>(`/tracks/${id}`, { method: "PATCH", body: JSON.stringify({ deliverables_url: url, deliverables_label: label }) }),
  setTrackApproved: (id: string, approved: boolean, versionId?: string) => call<Track>(`/tracks/${id}`, { method: "PATCH", body: JSON.stringify({ approved, version_id: versionId }) }),
  reorder: (albumId: string, trackIds: string[]) => call<Track[]>(`/albums/${albumId}/order`, { method: "PUT", body: JSON.stringify({ track_ids: trackIds }) }),
  stackTrack: (id: string, onto: string) => call<{ track_id: string; versions: number }>(`/tracks/${id}/stack`, { method: "POST", body: JSON.stringify({ onto }) }),
  unstackVersion: (id: string) => call<Omit<Track, "versions">>(`/versions/${id}/unstack`, { method: "POST" }),
  deleteVersion: (id: string) => call<{ files_deleted: number }>(`/versions/${id}`, { method: "DELETE" }),
  deleteTrack: (id: string) => call<{ versions_deleted: number; files_deleted: number }>(`/tracks/${id}`, { method: "DELETE" }),
  shares: () => call<Share[]>("/shares"),
  createShare: (body: { scope: "album" | "track"; scope_id: string; label?: string; allow_download?: boolean; download_format?: "original" | "flac" | "both"; expires_at?: string | null; password?: string | null; preview_title?: string | null }) =>
    call<Share & { token: string; url: string }>("/shares", { method: "POST", body: JSON.stringify(body) }),
  updateShare: (id: string, body: { label?: string | null; allow_download?: boolean; download_format?: "original" | "flac" | "both"; expires_at?: string | null; password?: string | null; preview_title?: string | null }) =>
    call<Share>(`/shares/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  shareLink: async (id: string) => (await call<{ url: string }>(`/shares/${id}/link`)).url,
  revokeShare: (id: string) => call<{ ok: true }>(`/shares/${id}/revoke`, { method: "POST" }),
  events: (shareId: string) => call<ShareEvent[]>(`/shares/${shareId}/events`),
  activity: (albumId: string) => call<AlbumActivity>(`/albums/${albumId}/activity`),
  carryForward: (versionId: string) => call<{ from_version: number; to_version: number; copied: number; skipped: number }>(`/versions/${versionId}/carry-forward`, { method: "POST", body: JSON.stringify({}) }),
  startIngest: (body: { album_id: string; key: string; filename: string; label?: string; rough?: boolean }) => call<IngestJob>("/ingest", { method: "POST", body: JSON.stringify(body) }),
  retryIngest: (id: string) => call<IngestJob>(`/ingest/${id}/retry`, { method: "POST" }),
  ingestJobs: (albumId: string) => call<IngestJob[]>(`/ingest?album_id=${encodeURIComponent(albumId)}`),
  comments: (versionId: string) => call<Comment[]>(`/versions/${versionId}/comments`),
  addComment: (versionId: string, body: { author_name: string; body: string; position_samples?: number; parent_id?: string }) =>
    call<Comment>(`/versions/${versionId}/comments`, { method: "POST", body: JSON.stringify(body) }),
  deleteComment: (id: string) => call<void>(`/comments/${id}`, { method: "DELETE" }),
  resolveComment: (id: string, resolved: boolean) => call<{ ok: true }>(`/comments/${id}/resolve`, { method: "POST", body: JSON.stringify({ resolved }) }),
  commentCount: async (versionId: string) => (await call<{ parent_id: string | null; resolved: number }[]>(`/versions/${versionId}/comments`)).filter((c) => !c.parent_id && !c.resolved).length,
};
