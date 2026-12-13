// Waveform peaks from ingest: base64 of 1024 levels, each the max |sample| of
// its slice as 0–255 linear. Drawn on a dB scale (-48…0 dBFS) so a quiet mix
// still has shape while levels between versions stay comparable.

export function decodePeaks(b64: string): Uint8Array {
  try { return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); } catch { return new Uint8Array(0); }
}

/** 0…1 height for a level; silence keeps a hairline (`floor`). */
export function levelHeight(v: number, floor = 0.03): number {
  return Math.max(floor, v ? Math.max(0, 1 + (20 * Math.log10(v / 255)) / 48) : 0);
}

/** SVG path in a `n × height` box: mirrored around the middle, or (`half`) rising from the bottom. */
export function peaksPath(levels: Uint8Array, height: number, half = false): string {
  const n = levels.length;
  if (!n) return "";
  if (half) {
    let d = `M0,${height}`;
    for (let i = 0; i < n; i++) { const y = (height * (1 - levelHeight(levels[i]!))).toFixed(2); d += `L${i},${y}H${i + 1}`; }
    return `${d}L${n},${height}Z`;
  }
  const mid = height / 2;
  let top = "", bottom = "";
  for (let i = 0; i < n; i++) top += `${i ? "L" : "M"}${i},${(mid - levelHeight(levels[i]!) * mid).toFixed(2)}H${i + 1}`;
  for (let i = n - 1; i >= 0; i--) bottom += `L${i + 1},${(mid + levelHeight(levels[i]!) * mid).toFixed(2)}H${i}`;
  return `${top}${bottom}Z`;
}
