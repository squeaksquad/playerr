// A signed-in collaborator's API (/m on the Worker, src/members.ts). They sign
// in with a one-time code to the address an admin added them with; the Worker
// sets an HttpOnly cookie that only these routes accept.
import type { CollaboratorLink, TrackApproval } from "$engine/engine.ts";
import { API_BASE } from "./api.ts";

export class MemberAuthError extends Error {}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const r = await fetch(`${API_BASE}/m${path}`, { ...init, credentials: "include", headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
  const data = await r.json().catch(() => ({})) as T & { error?: string };
  if (r.status === 401) throw new MemberAuthError(data.error ?? "sign in");
  if (!r.ok) throw new Error(data.error ?? `HTTP ${r.status}`);
  return data;
}

export interface MemberAlbum { id: string; title: string; artist: string | null; approved_at: string | null; can_add_links: boolean; name: string | null }
/** Set on this device once someone signs in as a collaborator: share pages then check for their session. */
export const MEMBER_EMAIL_KEY = "playerr.member.email";
/** How a collaborator's approval is credited, as the Worker writes it. */
export const onBehalfName = (a: { name: string | null }, email: string) => a.name || email;

export const member = {
  me: () => call<{ email: string; albums: MemberAlbum[] }>("/me"),
  /** The token of the share behind this collaborator's player for the album (never shown or stored). */
  open: async (albumId: string) => (await call<{ token: string }>(`/albums/${encodeURIComponent(albumId)}/open`, { method: "POST" })).token,
  /** Approve on the artist's behalf (the page has asked them to confirm). */
  approveAlbum: (albumId: string) =>
    call<{ approval: { approved_at: string; approved_by: string } }>(`/albums/${encodeURIComponent(albumId)}/approve`, { method: "POST", body: JSON.stringify({ on_behalf: true }) }),
  approveTrack: (trackId: string, versionId: string) =>
    call<{ approval: TrackApproval | null }>(`/tracks/${encodeURIComponent(trackId)}/approve`, { method: "POST", body: JSON.stringify({ on_behalf: true, version_id: versionId }) }),
  unapproveTrack: (trackId: string) => call<{ approval: null }>(`/tracks/${encodeURIComponent(trackId)}/approve`, { method: "DELETE" }),
  links: async (albumId: string) => (await call<{ my_links: CollaboratorLink[] }>(`/albums/${encodeURIComponent(albumId)}/links`)).my_links,
  addLink: (albumId: string, body: { label: string; url: string; track_id?: string | null }) =>
    call<{ my_links: CollaboratorLink[] }>(`/albums/${encodeURIComponent(albumId)}/links`, { method: "POST", body: JSON.stringify(body) }),
  updateLink: (id: string, body: { label?: string; url?: string }) =>
    call<{ my_links: CollaboratorLink[] }>(`/links/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteLink: (id: string) => call<{ my_links: CollaboratorLink[] }>(`/links/${encodeURIComponent(id)}`, { method: "DELETE" }),
};
