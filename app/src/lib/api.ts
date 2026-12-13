// Share-scoped API calls. In dev the Worker runs on another port; in
// production the app is served by the Worker and the base is "".
import type { ShareManifest, TrackApproval } from "$engine/engine.ts";

export const API_BASE: string = (import.meta.env.VITE_API_BASE as string | undefined) ?? "";

export interface Comment {
  id: string; version_id: string; parent_id: string | null; author_name: string; position_samples: number;
  body: string; resolved: number; carried_from: string | null; share_id: string | null; created_at: string;
}

export class ApiError extends Error {
  status: number; needsPassword: boolean;
  constructor(status: number, message: string, needsPassword = false) { super(message); this.status = status; this.needsPassword = needsPassword; }
}

export function shareBase(token: string) { return `${API_BASE}/s/${token}`; }

async function call<T>(url: string, init: RequestInit & { unlock?: string } = {}): Promise<T> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> ?? {}) };
  if (init.unlock) headers["x-playerr-unlock"] = init.unlock;
  if (init.body) headers["content-type"] = "application/json";
  const r = await fetch(url, { ...init, headers });
  const data = await r.json().catch(() => ({})) as T & { error?: string; needs_password?: boolean };
  if (!r.ok) throw new ApiError(r.status, data.error ?? `request failed (${r.status})`, !!data.needs_password || r.status === 401);
  return data;
}

export const api = {
  manifest: (token: string, unlock?: string) => call<ShareManifest>(`${shareBase(token)}/manifest`, { unlock }),
  unlock: async (token: string, password: string) => (await call<{ unlock: string | null }>(`${shareBase(token)}/unlock`, { method: "POST", body: JSON.stringify({ password }) })).unlock,
  comments: (token: string, versionId: string, unlock?: string) => call<Comment[]>(`${shareBase(token)}/comments/${versionId}`, { unlock }),
  addComment: (token: string, versionId: string, body: { author_name: string; body: string; position_samples?: number; parent_id?: string }, unlock?: string) =>
    call<Comment>(`${shareBase(token)}/comments/${versionId}`, { method: "POST", body: JSON.stringify(body), unlock }),
  resolve: (token: string, versionId: string, commentId: string, resolved: boolean, unlock?: string) =>
    call<{ ok: true }>(`${shareBase(token)}/comments/${versionId}/${commentId}/resolve`, { method: "POST", body: JSON.stringify({ resolved }), unlock }),
  /** Approve the album; the answer is the album's new deliverables state. */
  approveTrack: (token: string, trackId: string, versionId: string, name: string, unlock?: string) =>
    call<{ approval: TrackApproval | null }>(`${shareBase(token)}/tracks/${trackId}/approve`, { method: "POST", body: JSON.stringify({ name, version_id: versionId }), unlock }),
  unapproveTrack: (token: string, trackId: string, unlock?: string) =>
    call<{ approval: null }>(`${shareBase(token)}/tracks/${trackId}/approve`, { method: "DELETE", unlock }),
  /** "Email me when ready": the album's deliverables, or with `trackId` one track's. */
  notifyDeliverables: (token: string, email: string, unlock?: string, trackId?: string) =>
    call<{ ok: true; email: string }>(`${shareBase(token)}/deliverables-notify`, { method: "POST", body: JSON.stringify({ email, track_id: trackId }), unlock }),
  approve: (token: string, name: string, unlock?: string) =>
    call<{ deliverables_url: string | null; approval: { approved_at: string | null; approved_by: string | null } | null; can_approve: boolean; deliverables_pending: boolean }>(
      `${shareBase(token)}/approve`, { method: "POST", body: JSON.stringify({ name }), unlock }),
};

// ---- QR handoff between a phone and another screen ----
export const pairing = {
  create: () => call<{ code: string; expires_at: string }>(`${API_BASE}/pair`, { method: "POST" }),
  poll: (code: string) => call<{ status: "waiting" | "ready" | "expired"; url?: string }>(`${API_BASE}/pair/${encodeURIComponent(code)}`),
  claim: (code: string, url: string) => call<{ ok: true }>(`${API_BASE}/pair/${encodeURIComponent(code)}`, { method: "POST", body: JSON.stringify({ url }) }),
};

/** Share links this browser has opened, newest first (per device, for the handoff page). */
export interface RecentShare { url: string; title: string; at: string }
const RECENT_KEY = "playerr.recentShares";
export function rememberShare(url: string, title: string) {
  try {
    const list: RecentShare[] = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    const next = [{ url, title, at: new Date().toISOString() }, ...list.filter((r) => r.url !== url)].slice(0, 12);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {}
}
export function recentShares(): RecentShare[] {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]"); } catch { return []; }
}
/** Pull a pairing code out of scanned text: a handoff URL or a bare code. */
export function codeFromScan(text: string): string | null {
  const m = /\/handoff\/([A-Z2-9]{8})/i.exec(text) ?? /^\s*([A-Z2-9]{8})\s*$/i.exec(text);
  return m ? m[1]!.toUpperCase() : null;
}
