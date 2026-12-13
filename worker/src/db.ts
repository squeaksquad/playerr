// Thin typed helpers over D1. Rows mirror migrations/0001_init.sql.

export interface AlbumRow {
  id: string; slug: string; title: string; artist: string | null; artwork_key: string | null;
  deliverables_url: string | null;
  /** Its button's name (migration 0027); null: "Deliverables". */
  deliverables_label?: string | null;
  /** 1: a single; approving its track approves the album and resetting either resets both. */
  single?: number;
  /** 1 (default): `single` follows the track count (exactly one track); 0: the admin set it. */
  single_auto?: number;
  approved_at: string | null; approved_by: string | null; approved_share_id: string | null; comments_seen_at: string | null;
  /** Unused since migration 0025 moved collaborators to their own table (was a JSON list, 0022). */
  collaborators?: string | null;
  created_at: string; updated_at: string;
}
export interface TrackRow { id: string; album_id: string; position: number; title: string; created_at: string;
  approved_at?: string | null; approved_by?: string | null; approved_version_id?: string | null; approved_share_id?: string | null;
  /** The track's own deliverables (a single from the album), shown once the track is approved (migration 0024). */
  deliverables_url?: string | null; deliverables_label?: string | null }
export interface VersionRow {
  id: string; track_id: string; version_number: number; label: string | null; notes: string | null;
  /** 1: a rough, named "Rough" instead of a number; later versions are numbered without it. */
  rough?: number;
  flac_key: string; flac_bytes: number; original_key: string; original_filename: string; original_bytes: number; original_sha256: string;
  sample_rate: number; bit_depth: number; channels: number; duration_samples: number;
  integrated_lufs: number | null; loudness_range: number | null; true_peak_dbtp: number | null; sample_peak_dbfs: number | null;
  pcm_md5: string; original_check?: string | null; created_at: string;
  /** Waveform overview: base64 of 1024 bytes, or null until computed. */
  peaks: string | null;
}

export const now = () => new Date().toISOString();

export function slugify(s: string): string {
  return s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "album";
}

export async function uniqueSlug(db: D1Database, base: string): Promise<string> {
  let slug = base;
  for (let n = 2; ; n++) {
    const hit = await db.prepare("SELECT 1 FROM albums WHERE slug = ?").bind(slug).first();
    if (!hit) return slug;
    slug = `${base}-${n}`;
  }
}
