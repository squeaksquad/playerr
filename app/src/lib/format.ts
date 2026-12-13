import type { TrackMeta } from "$engine/engine.ts";

/** "2:05"; with `ms` "2:05.317". Positions stay in samples; this is only how they read. */
export function samplesToClock(frames: number, rate: number, ms = false): string {
  if (!rate) return "0:00";
  const s = frames / rate;
  const m = Math.floor(s / 60);
  const sec = s - m * 60;
  return ms ? `${m}:${sec.toFixed(3).padStart(6, "0")}` : `${m}:${Math.floor(sec).toString().padStart(2, "0")}`;
}
export function db(v: number | null | undefined, unit = "dB"): string {
  return v == null ? "–" : `${v > 0 ? "+" : ""}${v.toFixed(1)} ${unit}`;
}
export function kHz(rate: number): string {
  return `${(rate / 1000).toFixed(rate % 1000 ? 1 : 0)} kHz`;
}
export function bytes(n: number): string {
  return n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} KB`;
}
/** "v2" (or "Rough") plus the label, without repeating a leading "v2" that someone typed into the label. */
export function versionName(meta: TrackMeta | null | undefined): string {
  if (!meta) return "";
  // Drop a leading "v2", "v2 -", "v2 ·", "v2:" but keep a sign that belongs to the label ("-3 dB").
  const tag = meta.tag ?? `v${meta.versionNumber}`;
  const label = (meta.label ?? "").replace(new RegExp(`^(?:v${meta.versionNumber}|${tag})\\b\\s*(?:[·:|–—-]\\s+)?`, "i"), "").trim();
  return label && label.toLowerCase() !== tag.toLowerCase() ? `${tag} · ${label}` : tag;
}
