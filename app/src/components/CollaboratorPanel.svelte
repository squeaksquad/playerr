<script lang="ts">
  // A signed-in collaborator's own deliverables links (multitracks, stems), for
  // the whole album or one track. Clients see them beside the engineer's once
  // the album, or that track, is approved.
  import type { CollaboratorLink } from "$engine/engine.ts";
  import { member } from "../lib/member-api.ts";
  import Icon from "./Icon.svelte";

  let { albumId, links, tracks, approved, onchanged }: {
    albumId: string; links: CollaboratorLink[]; tracks: { id: string; title: string; approved: boolean }[];
    approved: boolean; onchanged: (links: CollaboratorLink[]) => void;
  } = $props();

  let label = $state("Multitracks"), url = $state(""), trackId = $state(""), busy = $state(false), error = $state<string | null>(null);
  let editing = $state<string | null>(null), editLabel = $state(""), editUrl = $state("");
  const scopeName = (id: string | null) => (id ? `“${tracks.find((t) => t.id === id)?.title ?? "a track"}”` : "Whole album");
  const visible = (id: string | null) => (id ? !!tracks.find((t) => t.id === id)?.approved : approved);

  async function run(p: Promise<{ my_links: CollaboratorLink[] }>, after?: () => void) {
    busy = true; error = null;
    try { onchanged((await p).my_links); after?.(); }
    catch (e) { error = (e as Error).message; }
    finally { busy = false; }
  }
  const add = () => run(member.addLink(albumId, { label: label.trim(), url: url.trim(), track_id: trackId || null }), () => { url = ""; });
  const save = (id: string) => run(member.updateLink(id, { label: editLabel.trim(), url: editUrl.trim() }), () => (editing = null));
  const remove = (id: string) => run(member.deleteLink(id));
</script>

<section class="card panel">
  <div class="head"><span class="eyebrow">Your deliverables</span><span class="hint">Links to your files (multitracks, stems) on Dropbox or similar. The client sees each one once the album, or that track, is approved.</span></div>
  {#if links.length}
    <ul>
      {#each links as l (l.id)}
        <li>
          {#if editing === l.id}
            <form class="row" onsubmit={(e) => { e.preventDefault(); void save(l.id); }}>
              <input class="lbl" bind:value={editLabel} maxlength="60" aria-label="Name" required />
              <input class="url" type="url" bind:value={editUrl} aria-label="Link" required />
              <button class="btn small primary" type="submit" disabled={busy}>Save</button>
              <button class="btn small" type="button" onclick={() => (editing = null)}>Cancel</button>
            </form>
          {:else}
            <span class="what"><Icon name="download" size={14} /> <strong>{l.label}</strong> <span class="muted">· {scopeName(l.track_id)}</span>
              <span class="state" class:live={visible(l.track_id)}>{visible(l.track_id) ? "visible to the client" : "shows once approved"}</span></span>
            <a class="u" href={l.url} target="_blank" rel="noopener noreferrer">{l.url}</a>
            <span class="acts"><button class="small-link" onclick={() => { editing = l.id; editLabel = l.label; editUrl = l.url; }}>edit</button>
              <button class="small-link danger" disabled={busy} onclick={() => remove(l.id)}>remove</button></span>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
  <form class="row add" onsubmit={(e) => { e.preventDefault(); void add(); }}>
    <input class="lbl" bind:value={label} maxlength="60" placeholder="Name, e.g. Multitracks" aria-label="Name" required />
    <input class="url" type="url" bind:value={url} placeholder="https://www.dropbox.com/…" aria-label="Link" required />
    {#if tracks.length > 1}
      <select bind:value={trackId} aria-label="For">
        <option value="">Whole album</option>
        {#each tracks as t (t.id)}<option value={t.id}>{t.title}</option>{/each}
      </select>
    {/if}
    <button class="btn small primary" type="submit" disabled={busy || !label.trim() || !url.trim()}>Add link</button>
  </form>
  {#if error}<p class="err">{error}</p>{/if}
</section>

<style>
  .panel { padding: 14px 16px; margin: 0 0 14px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .head { display: grid; gap: 2px; }
  .hint, .muted { color: var(--muted); font-size: 13px; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
  li { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; font-size: 13.5px; }
  .what { display: inline-flex; align-items: center; gap: 4px 6px; flex-wrap: wrap; }
  .state { font-size: 12px; color: var(--muted); }
  .state.live { color: var(--accent); }
  .u { color: var(--muted); font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .acts { display: inline-flex; gap: 12px; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .row .lbl { flex: 1 1 140px; min-width: 0; }
  .row .url { flex: 3 1 220px; min-width: 0; }
  .row select { flex: 1 1 140px; min-width: 0; }
  .err { color: var(--bad, #e5484d); margin: 0; font-size: 13px; }
</style>
