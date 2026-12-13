<script lang="ts">
  // Every version of one track as a segmented control. Newest is marked.
  // Switching within the playing track is seamless: the versions run in
  // lockstep so the change lands on the next sample.
  import type { TrackState } from "$engine/engine.ts";
  import { versionName } from "../lib/format.ts";

  let { versions, activeId, compact = false, onselect }: {
    versions: TrackState[]; activeId: number | null; compact?: boolean; onselect: (id: number) => void;
  } = $props();
  const newest = $derived(versions.reduce((a, b) => ((b.meta?.versionNumber ?? 0) > (a.meta?.versionNumber ?? 0) ? b : a), versions[0]));
</script>

<div class="switch" class:compact role="radiogroup" aria-label="Version">
  {#each versions as v (v.id)}
    <button role="radio" aria-checked={v.id === activeId} class:on={v.id === activeId} onclick={() => onselect(v.id)} title={v.meta?.label ?? ""}>
      <span class="name">{versionName(v.meta) || v.name}</span>
      {#if v === newest && versions.length > 1}<span class="newest">newest</span>{/if}
      {#if v.meta?.comments.open}<span class="open num" title="{v.meta.comments.open} open comment{v.meta.comments.open === 1 ? '' : 's'}">{v.meta.comments.open}</span>{/if}
    </button>
  {/each}
</div>

<style>
  .switch { display: inline-flex; flex-wrap: wrap; gap: 4px; padding: 3px; background: var(--panel-2); border-radius: var(--radius-sm); }
  button { display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 5px; font-size: 13px; font-weight: 500; color: var(--muted); transition: background .12s, color .12s; }
  button:hover { color: var(--ink); }
  button.on { background: var(--panel); color: var(--ink); box-shadow: 0 1px 2px rgba(0,0,0,.25); }
  .compact button { padding: 4px 9px; font-size: 12.5px; }
  .newest { font-size: 10.5px; font-weight: 500; letter-spacing: .04em; text-transform: uppercase; color: var(--accent); }
  .open { min-width: 16px; height: 16px; padding: 0 5px; border-radius: 8px; background: var(--warn-soft); color: var(--warn); font-size: 11px; display: inline-grid; place-items: center; }
</style>
