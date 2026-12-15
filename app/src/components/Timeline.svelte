<script lang="ts">
  import type { Comment } from "../lib/api.ts";
  import { samplesToClock } from "../lib/format.ts";
  import { decodePeaks, peaksPath } from "../lib/peaks.ts";
  import { focusComment } from "../lib/comment-focus.svelte.ts";

  let { frame, duration, rate, buffered, comments, onseek, peaks = null }: {
    frame: number; duration: number; rate: number; buffered: number; comments: Comment[]; onseek: (frame: number) => void;
    /** The playing version's waveform (top half). When present it replaces the bar: it is the slider. */
    peaks?: string | null;
  } = $props();
  const levels = $derived(peaks ? decodePeaks(peaks) : new Uint8Array(0));
  const wavePath = $derived(peaksPath(levels, 32, true));

  let bar: HTMLDivElement;
  // While dragging, the playhead follows the finger or mouse and the seek lands on
  // release, so a drag is silent instead of audibly scrubbing (phones decode fast
  // enough that seeking on every move played snippets all the way along).
  let drag = $state<number | null>(null);
  const shown = $derived(drag ?? frame);
  let hoverFrame = $state<number | null>(null);
  let hoverMarker = $state<Comment | null>(null);

  const pct = (f: number) => (duration ? Math.min(100, Math.max(0, (f / duration) * 100)) : 0);
  const frameAt = (e: PointerEvent | MouseEvent) => {
    const r = bar.getBoundingClientRect();
    return Math.round(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * duration);
  };
  const markers = $derived(comments.filter((c) => !c.parent_id));
</script>

<div class="timeline" class:withwave={levels.length > 0}>
  <div class="bar" class:wavebar={levels.length > 0} bind:this={bar} role="slider" tabindex="0" aria-label="Position" aria-valuemin="0" aria-valuemax={duration} aria-valuenow={frame}
    onpointerdown={(e) => { drag = hoverFrame = frameAt(e); bar.setPointerCapture(e.pointerId); }}
    onpointermove={(e) => { hoverFrame = frameAt(e); if (drag !== null) drag = hoverFrame; }}
    onpointerup={(e) => { if (drag !== null) onseek(frameAt(e)); drag = null; if (bar.hasPointerCapture(e.pointerId)) bar.releasePointerCapture(e.pointerId); }}
    onpointercancel={() => { drag = null; hoverFrame = null; }}
    onpointerleave={() => { hoverFrame = null; }}
    onkeydown={(e) => { if (e.key === "ArrowLeft") onseek(frame - 5 * rate); if (e.key === "ArrowRight") onseek(frame + 5 * rate); }}>
    {#if levels.length}
      <div class="wave" aria-hidden="true">
        <svg viewBox="0 0 {levels.length} 32" preserveAspectRatio="none"><path d={wavePath} /></svg>
        <svg class="done" style:clip-path="inset(0 {100 - pct(shown)}% 0 0)" viewBox="0 0 {levels.length} 32" preserveAspectRatio="none"><path d={wavePath} /></svg>
      </div>
    {/if}
    <div class="buffered" style:width="{pct(frame + buffered)}%"></div>
    {#if !levels.length}<div class="played" style:width="{pct(shown)}%"></div>{/if}
    {#each markers as c (c.id)}
      <button class="marker" class:resolved={!!c.resolved} style:left="{pct(c.position_samples)}%"
        onpointerenter={(e) => { if (e.pointerType === "mouse") hoverMarker = c; }} onpointerleave={() => { if (hoverMarker === c) hoverMarker = null; }}
        onfocus={() => (hoverMarker = c)} onblur={() => { if (hoverMarker === c) hoverMarker = null; }} aria-label="Open the comment at {samplesToClock(c.position_samples, rate)}"
        onpointerdown={(e) => e.stopPropagation()} onclick={() => { onseek(c.position_samples); focusComment(c.id); }}></button>
    {/each}
    <div class="head" style:left="{pct(shown)}%"></div>
    {#if hoverMarker}
      {@const p = pct(hoverMarker.position_samples)}
      <div class="tip" class:left={p < 20} class:right={p > 80} style:left="{p}%" role="tooltip">
        <div class="tiphead"><span class="tipauthor">{hoverMarker.author_name}</span><span class="num">{samplesToClock(hoverMarker.position_samples, rate)}</span>{#if hoverMarker.resolved}<span>· resolved</span>{/if}</div>
        <div class="tipbody">{hoverMarker.body}</div>
      </div>
    {:else if hoverFrame !== null}
      <div class="hover mono" style:left="{pct(hoverFrame)}%">{samplesToClock(hoverFrame, rate, false)}</div>
    {/if}
  </div>
</div>

<style>
  .timeline { padding: 10px 0 6px; }
  .timeline.withwave { padding-top: 12px; }
  /* With a waveform, the waveform is the slider: played part in the accent colour, a thin buffered line under it,
     the playhead a full-height line. Without one (older uploads), the plain bar. */
  .wave { position: absolute; inset: 0 0 3px; }
  .wave svg { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
  .wave path { fill: var(--line-strong); }
  .wave .done path { fill: var(--accent); }
  .bar.wavebar { height: 35px; background: none; border-radius: 0; }
  .wavebar .buffered { inset: auto auto 0 0; height: 2px; border-radius: 1px; }
  .wavebar .head { top: 0; height: 100%; width: 2px; margin-left: -1px; border-radius: 1px; }
  .wavebar .marker { top: -6px; }
  .wavebar .hover { top: 2px; }
  /* Desktop has the room: twice the height. */
  @media (min-width: 900px) and (min-height: 501px) { .bar.wavebar { height: 67px; } }
  .bar { position: relative; height: 10px; background: var(--panel-2); border-radius: 5px; cursor: pointer; touch-action: none; }
  .buffered { position: absolute; inset: 0 auto 0 0; background: var(--line-strong); border-radius: 5px; }
  .played { position: absolute; inset: 0 auto 0 0; background: var(--accent); border-radius: 5px; }
  .head { position: absolute; top: -4px; width: 4px; height: 18px; margin-left: -2px; background: var(--ink); border-radius: 2px; }
  .marker { position: absolute; top: -7px; width: 12px; height: 12px; margin-left: -6px; border-radius: 50%; background: var(--warn); border: 2px solid var(--bg); transform: translateY(-2px); }
  .marker.resolved { background: var(--faint); }
  .marker:hover { transform: translateY(-2px) scale(1.25); }
  /* A finger-sized target around the dot. */
  .marker::before { content: ""; position: absolute; inset: -12px; border-radius: 50%; }
  .tip { position: absolute; bottom: calc(100% + 14px); transform: translateX(-50%); width: max-content; max-width: min(320px, 80vw); z-index: 5; pointer-events: none;
    background: var(--panel); border: 1px solid var(--line-strong); border-radius: var(--radius-sm); padding: 8px 10px; box-shadow: var(--shadow); font-size: 13px; text-align: left; }
  .tip.left { transform: translateX(-12px); } .tip.right { transform: translateX(calc(-100% + 12px)); }
  .tiphead { display: flex; gap: 6px; color: var(--muted); font-size: 12px; margin-bottom: 2px; }
  .tipauthor { color: var(--ink); font-weight: 600; }
  .tipbody { display: -webkit-box; -webkit-line-clamp: 4; line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; white-space: pre-wrap; overflow-wrap: anywhere; }
  .hover { position: absolute; top: -28px; transform: translateX(-50%); background: var(--panel); border: 1px solid var(--line); padding: 1px 6px; border-radius: 4px; font-size: 11px; pointer-events: none; white-space: nowrap; }
</style>
