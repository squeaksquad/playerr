<script lang="ts">
  // Waveform overview of one version: the 1024 peak levels computed at ingest
  // (max |sample| per slice, 0–255), drawn mirrored on a dB scale. Played part in the accent
  // colour when this is the track in the player; click or drag to seek.
  import { decodePeaks, peaksPath } from "../lib/peaks.ts";
  let { peaks, progress = null, onseek }: {
    peaks: string; progress?: number | null; onseek?: (fraction: number) => void;
  } = $props();

  const levels = $derived(decodePeaks(peaks));
  const path = $derived(peaksPath(levels, 40));
  const pct = $derived(progress === null ? null : Math.min(100, Math.max(0, progress * 100)));

  let el: HTMLDivElement;
  // Mouse: press and drag to scrub. Touch: a tap seeks, and a swipe that starts
  // here still scrolls the page (pan-y), so it never seeks by accident.
  let dragging = false;
  const at = (e: MouseEvent) => { const r = el.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)); };
</script>

<div class="wave" class:seekable={!!onseek} bind:this={el} role={onseek ? "slider" : "img"} aria-label={onseek ? "Seek in this track" : "Waveform"}
  aria-valuemin={onseek ? 0 : undefined} aria-valuemax={onseek ? 100 : undefined} aria-valuenow={onseek ? Math.round(pct ?? 0) : undefined} tabindex={onseek ? -1 : undefined}
  onpointerdown={(e) => { if (!onseek || e.pointerType !== "mouse" || e.button !== 0) return; dragging = true; el.setPointerCapture(e.pointerId); onseek(at(e)); }}
  onpointermove={(e) => { if (dragging) onseek?.(at(e)); }}
  onpointerup={(e) => { if (dragging && el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId); }}
  onclick={(e) => { if (!onseek) return; e.stopPropagation(); if (dragging) { dragging = false; return; } onseek(at(e)); }}>
  <svg viewBox="0 0 {levels.length || 1} 40" preserveAspectRatio="none" aria-hidden="true"><path d={path} /></svg>
  {#if pct !== null}
    <svg class="played" style:clip-path="inset(0 {100 - pct}% 0 0)" viewBox="0 0 {levels.length || 1} 40" preserveAspectRatio="none" aria-hidden="true"><path d={path} /></svg>
  {/if}
</div>

<style>
  .wave { position: relative; height: 36px; touch-action: pan-y; }
  .wave.seekable { cursor: pointer; }
  svg { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
  path { fill: var(--line-strong); }
  .played path { fill: var(--accent); }
</style>
