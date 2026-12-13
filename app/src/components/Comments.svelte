<script lang="ts">
  import type { Comment } from "../lib/api.ts";
  import { samplesToClock } from "../lib/format.ts";
  import { tick } from "svelte";
  import { commentFocus, pendingFocus } from "../lib/comment-focus.svelte.ts";

  let { comments, frame, rate, onseek, onadd, onresolve, ondelete }: {
    comments: Comment[]; frame: number; rate: number;
    onseek: (frame: number) => void;
    onadd: (body: { author_name: string; body: string; position_samples?: number; parent_id?: string }) => Promise<void>;
    onresolve: (id: string, resolved: boolean) => Promise<void>;
    /** Admin only: delete a comment (a top-level one takes its replies with it). */
    ondelete?: (id: string) => Promise<void>;
  } = $props();
  let confirmDelete = $state<string | null>(null);
  async function remove(id: string) {
    if (confirmDelete !== id) { confirmDelete = id; return; }
    confirmDelete = null; error = null;
    try { await ondelete?.(id); } catch (e) { error = (e as Error).message; }
  }

  let author = $state("");
  let body = $state("");
  let replyTo = $state<string | null>(null);
  let replyBody = $state("");
  let pinned = $state<number | null>(null); // position captured when you start typing
  let busy = $state(false);
  let error = $state<string | null>(null);
  let showResolved = $state(false);

  try { author = localStorage.getItem("playerr.author") ?? ""; } catch {}
  // The composer is one line until you use it; a remembered name stays out of the way.
  let focused = $state(false);
  let editingName = $state(!author.trim());
  const expanded = $derived(focused || !!body.trim() || !!error);

  const threads = $derived(
    comments.filter((c) => !c.parent_id && (showResolved || !c.resolved)).map((c) => ({ c, replies: comments.filter((r) => r.parent_id === c.id) })),
  );
  const resolvedCount = $derived(comments.filter((c) => !c.parent_id && c.resolved).length);
  const at = $derived(pinned ?? frame);

  // A tapped timeline marker: show that comment (and resolved ones, if it is), scrolled into view and highlighted.
  let list = $state<HTMLUListElement | null>(null);
  let highlighted = $state<string | null>(null);
  $effect(() => {
    void commentFocus.at;
    const id = pendingFocus();
    if (!id || !comments.some((c) => c.id === id)) return;
    if (comments.find((c) => c.id === id)?.resolved) showResolved = true;
    void tick().then(() => {
      const el = list?.querySelector<HTMLElement>(`[data-comment="${CSS.escape(id)}"]`);
      if (!el || !el.offsetParent) return; // not on screen (a hidden list)
      const sheet = document.querySelector(".sheet[role=dialog]");
      if (sheet && !sheet.contains(el)) return; // the page's list, behind the full-screen player
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      highlighted = id;
      setTimeout(() => { if (highlighted === id) highlighted = null; }, 2200);
    });
  });

  async function submit(parent: string | null) {
    const text = (parent ? replyBody : body).trim();
    if (!author.trim() || !text) return;
    busy = true; error = null;
    try {
      try { localStorage.setItem("playerr.author", author.trim()); } catch {}
      await onadd(parent ? { author_name: author.trim(), body: text, parent_id: parent } : { author_name: author.trim(), body: text, position_samples: at });
      if (parent) { replyBody = ""; replyTo = null; } else { body = ""; pinned = null; editingName = false; }
    } catch (e) { error = (e as Error).message; } finally { busy = false; }
  }
</script>

{#snippet del(id: string, replies: number)}
  {#if confirmDelete === id}
    <span class="confirmdel">Delete{replies ? ` with ${replies} ${replies === 1 ? "reply" : "replies"}` : ""}?
      <button class="small-link danger" onclick={() => remove(id)}>delete</button>
      <button class="small-link" onclick={() => (confirmDelete = null)}>keep</button></span>
  {:else}
    <button class="small-link danger" onclick={() => remove(id)}>delete</button>
  {/if}
{/snippet}

<section class="comments">
  <div class="head">
    <div class="eyebrow">Comments on this version</div>
    {#if resolvedCount}<button class="small-link" onclick={() => (showResolved = !showResolved)}>{showResolved ? "hide" : "show"} {resolvedCount} resolved</button>{/if}
  </div>

  <form class="add" class:open={expanded} onsubmit={(e) => { e.preventDefault(); void submit(null); }}
    onfocusin={() => (focused = true)}
    onfocusout={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) { focused = false; if (!body.trim()) pinned = null; } }}>
    {#if expanded}
      <div class="at num">at <button type="button" class="pos num" onclick={() => onseek(at)}>{samplesToClock(at, rate)}</button>
        {#if pinned !== null}<button type="button" class="small-link" onclick={() => (pinned = null)}>follow playhead</button>{:else}<span class="muted">· following playhead</span>{/if}
      </div>
    {/if}
    <textarea id="comment-body" rows={expanded ? 2 : 1} placeholder="Add a note at {samplesToClock(at, rate)}…" bind:value={body} onfocus={() => { if (pinned === null) pinned = frame; }}></textarea>
    {#if expanded}
      <div class="row">
        {#if editingName}<input id="comment-author" placeholder="Your name" bind:value={author} />
        {:else}<span class="as">as {author} <button type="button" class="small-link" onclick={() => (editingName = true)}>change</button></span>{/if}
        <button class="btn primary small" type="submit" disabled={busy || !author.trim() || !body.trim()}>Post</button>
      </div>
    {/if}
    {#if error}<div class="err">{error}</div>{/if}
  </form>

  {#if threads.length === 0}
    <p class="muted empty">No comments on this version yet.</p>
  {/if}
  <ul bind:this={list}>
    {#each threads as { c, replies } (c.id)}
      <li class:resolved={!!c.resolved} class:highlighted={highlighted === c.id} data-comment={c.id}>
        <div class="line">
          <button class="pos num" onclick={() => onseek(c.position_samples)}>{samplesToClock(c.position_samples, rate)}</button>
          <span class="author">{c.author_name}</span>
          {#if c.carried_from}<span class="tag" title="Carried over from an earlier version">carried</span>{/if}
          <span class="spacer"></span>
          <button class="small-link" onclick={() => onresolve(c.id, !c.resolved)}>{c.resolved ? "reopen" : "resolve"}</button>
          {#if ondelete}{@render del(c.id, replies.length)}{/if}
        </div>
        <div class="body">{c.body}</div>
        {#each replies as r (r.id)}
          <div class="reply"><span class="author">{r.author_name}</span> <span class="body">{r.body}</span>{#if ondelete}{" "}{@render del(r.id, 0)}{/if}</div>
        {/each}
        {#if replyTo === c.id}
          <form class="replyform" onsubmit={(e) => { e.preventDefault(); void submit(c.id); }}>
            <input placeholder="Reply…" bind:value={replyBody} />
            <button class="btn small primary" type="submit" disabled={busy || !author.trim() || !replyBody.trim()}>Reply</button>
            <button class="btn small" type="button" onclick={() => (replyTo = null)}>Cancel</button>
          </form>
        {:else}
          <button class="small-link" onclick={() => (replyTo = c.id)}>reply</button>
        {/if}
      </li>
    {/each}
  </ul>
</section>

<style>
  .comments { display: grid; gap: 12px; }
  /* Same height as the track list heading beside it, so the two labels line up. */
  .head { display: flex; justify-content: space-between; align-items: center; min-height: 32px; }
  .add { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 8px; display: grid; gap: 8px; }
  .add.open { padding: 12px 14px; }
  .add:not(.open) textarea { border-color: transparent; background: transparent; resize: none; min-height: 0; }
  .as { flex: 1; min-width: 0; font-size: 13px; color: var(--muted); display: flex; gap: 8px; align-items: center; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .row { align-items: center; justify-content: flex-end; }
  .at { font-size: 12px; color: var(--muted); display: flex; gap: 8px; align-items: center; }
  .pos { color: var(--accent); font-size: 12.5px; font-weight: 500; }
  .pos:hover { text-decoration: underline; }
  .row { display: flex; gap: 8px; }
  .row input { flex: 1; min-width: 0; }
  textarea { resize: vertical; width: 100%; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  li { border: 1px solid var(--line); border-radius: var(--radius); padding: 10px 14px; display: grid; gap: 4px; background: var(--panel); }
  li.resolved { opacity: .6; }
  li { transition: border-color .4s, box-shadow .4s; }
  li.highlighted { opacity: 1; border-color: var(--warn); box-shadow: 0 0 0 3px color-mix(in srgb, var(--warn) 25%, transparent); }
  .line { display: flex; gap: 10px; align-items: baseline; }
  .author { font-weight: 500; font-size: 13.5px; }
  .spacer { flex: 1; }
  .body { white-space: pre-wrap; }
  .confirmdel { font-size: 12.5px; color: var(--muted); display: inline-flex; gap: 8px; align-items: baseline; }
  .danger { color: var(--bad); }
  .reply { padding: 6px 0 0 14px; border-left: 2px solid var(--line-strong); margin-left: 4px; font-size: 14px; }
  .replyform { display: flex; gap: 6px; margin-top: 4px; }
  .replyform input { flex: 1; min-width: 0; }
  .small-link { font-size: 12.5px; color: var(--muted); }
  .small-link:hover { color: var(--accent); }
  .muted { color: var(--muted); }
  .empty { margin: 0 0 0 4px; font-size: 13px; color: var(--faint); }
  .err { color: var(--bad); font-size: 13px; }
</style>
