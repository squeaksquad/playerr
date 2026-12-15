<script lang="ts">
  // Full-screen player: big artwork with the transport centred under it on phones;
  // on wide screens the artwork fills the left and the comments sit beside it.
  // Opened from the bar's artwork or title; a swipe down (or the chevron, or
  // Escape) puts it away, back to the list and comments.
  import { onMount } from "svelte";
  import type { Player } from "../lib/player.svelte.ts";
  import type { Comment } from "../lib/api.ts";
  import Timeline from "./Timeline.svelte";
  import Meter from "./Meter.svelte";
  import Icon from "./Icon.svelte";
  import VersionSwitch from "./VersionSwitch.svelte";
  import Comments from "./Comments.svelte";
  import { commentFocus, pendingFocus } from "../lib/comment-focus.svelte.ts";
  import { samplesToClock } from "../lib/format.ts";

  let { player, comments, onclose, oncommentadd, oncommentresolve, oncommentdelete }: {
    player: Player; comments: Comment[]; onclose: () => void;
    oncommentadd?: (body: { author_name: string; body: string; position_samples?: number; parent_id?: string }) => Promise<void>;
    oncommentresolve?: (id: string, resolved: boolean) => Promise<void>;
    oncommentdelete?: (id: string) => Promise<void>;
  } = $props();
  // Comments take the artwork's place (like lyrics in a music app); the artwork shrinks beside the title.
  let showComments = $state(false);
  // Wide screens (not phones on their side) have room for both: artwork left, comments right, always.
  const wideQuery = typeof matchMedia === "function" ? matchMedia("(min-width: 900px) and (min-height: 540px)") : null;
  let wide = $state(wideQuery?.matches ?? false);
  $effect(() => {
    if (!wideQuery) return;
    const on = () => (wide = wideQuery.matches);
    wideQuery.addEventListener("change", on);
    return () => wideQuery.removeEventListener("change", on);
  });
  const canComment = $derived(!!(oncommentadd && oncommentresolve));
  const commentsOpen = $derived(canComment && (wide || showComments));
  // A tapped marker opens the comments here; the list then scrolls to it.
  $effect(() => { void commentFocus.at; if (pendingFocus() && oncommentadd && oncommentresolve) showComments = true; });
  const openCount = $derived(comments.filter((c) => !c.parent_id && !c.resolved).length);
  const t = $derived(player.current);
  const versions = $derived((player.currentSlot?.ids ?? []).map((id) => player.tracks[id]).filter(Boolean));
  const album = $derived(player.albumInfo);

  // Sheet position: 100% (off screen) → 0 when open; follows the finger while dragged.
  let offset = $state(0);        // px, while dragging
  let shown = $state(false);     // slid in
  let dragging = $state(false);
  let leaving = $state(false);
  let startY = 0, lastY = 0, lastT = 0, velocity = 0, pointer: number | null = null;

  onMount(() => {
    requestAnimationFrame(() => (shown = true));
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    // The sheet lives in the player bar's layer, under the page's status-bar strip (app.css,
    // body::before), which would cut off its top. Drop the strip while it's open.
    document.documentElement.classList.add("sheet-open");
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    window.addEventListener("keydown", key);
    return () => { document.body.style.overflow = prev; document.documentElement.classList.remove("sheet-open"); window.removeEventListener("keydown", key); };
  });

  function close() {
    if (leaving) return;
    leaving = true; dragging = false; offset = 0; shown = false;
    setTimeout(onclose, 280);
  }

  // Drags that start on the timeline or a control belong to them, not to the sheet.
  const ownsDrag = (el: EventTarget | null) => !(el instanceof Element && el.closest(".timeline, button, input, textarea, [role=radiogroup], .cpanel"));
  function down(e: PointerEvent) {
    if (e.pointerType === "mouse" || !ownsDrag(e.target) || leaving) return;
    pointer = e.pointerId; startY = lastY = e.clientY; lastT = e.timeStamp; velocity = 0; dragging = true;
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
  }
  function move(e: PointerEvent) {
    if (!dragging || e.pointerId !== pointer) return;
    const dt = Math.max(1, e.timeStamp - lastT);
    velocity = (e.clientY - lastY) / dt; lastY = e.clientY; lastT = e.timeStamp;
    offset = Math.max(0, e.clientY - startY);
  }
  function up(e: PointerEvent) {
    if (!dragging || e.pointerId !== pointer) return;
    dragging = false; pointer = null;
    if (offset > Math.min(160, window.innerHeight * 0.22) || velocity > 0.6) close();
    else offset = 0;
  }
</script>

<div class="backdrop" class:shown style:opacity={shown ? Math.max(0, 1 - offset / window.innerHeight) : 0}></div>
<div class="sheet" class:dragging class:wide class:nocomments={!canComment} class:comments={commentsOpen && !wide} class:stacked={versions.length > 1} role="dialog" aria-modal="true" aria-label="Now playing"
  style:transform={shown ? `translateY(${offset}px)` : "translateY(100%)"}
  onpointerdown={down} onpointermove={move} onpointerup={up} onpointercancel={up}>
  {#if player.artworkUrl}<div class="glow" style:background-image="url({JSON.stringify(player.artworkUrl)})"></div>{/if}
  <div class="top">
    <button class="icon" aria-label="Close" onclick={close}><Icon name="chevron-down" size={26} /></button>
    <span class="grab" aria-hidden="true"></span>
    <span class="spacer"></span>
  </div>
  {#if commentsOpen && oncommentadd && oncommentresolve}
    <div class="cpanel">
      <Comments {comments} frame={player.frame} rate={player.rate} onseek={(f) => player.seek(f)} onadd={oncommentadd} onresolve={oncommentresolve} ondelete={oncommentdelete} />
    </div>
  {/if}
  {#if !commentsOpen || wide}
    <div class="artwrap">
      {#if player.artworkUrl}<img class="art" src={player.artworkUrl} alt="" draggable="false" />
      {:else}<div class="art placeholder" aria-hidden="true"><Icon name="play" size={56} /></div>{/if}
    </div>
  {/if}
  <div class="info" class:withthumb={commentsOpen && !wide && !!player.artworkUrl}>
    {#if commentsOpen && !wide && player.artworkUrl}<img class="thumb" src={player.artworkUrl} alt="" draggable="false" />{/if}
    <div class="infotext">
    <div class="title">{t?.meta?.title ?? t?.name ?? "–"}{#if player.versionTag && versions.length <= 1}<span class="vtag">{player.versionTag}</span>{/if}</div>
    {#if album}<div class="album">{album.title}{album.artist ? ` · ${album.artist}` : ""}</div>{/if}
    </div>
  </div>
  <div class="scrub">
    <Timeline frame={player.frame} duration={player.duration} rate={player.rate} buffered={player.bufferedFrames} {comments} onseek={(f) => player.seek(f)} peaks={t?.meta?.peaks ?? null} />
    <div class="levels"><Meter {player} compact /></div>
    <div class="times num"><span>{samplesToClock(player.frame, player.rate)}</span><span>−{samplesToClock(Math.max(0, player.duration - player.frame), player.rate)}</span></div>
  </div>
  {#if versions.length > 1}
    <div class="versions"><VersionSwitch {versions} activeId={player.currentId} onselect={(id) => player.switchTo(id)} /></div>
  {/if}
  <div class="buttons">
    <button class="icon big" aria-label="Previous track" onclick={() => player.previous()}><Icon name="prev" size={30} /></button>
    <button class="icon play" aria-label={player.playing ? "Pause" : "Play"} onclick={() => player.toggle()}><Icon name={player.playing ? "pause" : "play"} size={34} /></button>
    <button class="icon big" aria-label="Next track" onclick={() => player.next()}><Icon name="next" size={30} /></button>
  </div>
  <div class="extra">
    {#if canComment && !wide}
      <button class="loop" class:on={showComments} aria-pressed={showComments} onclick={() => (showComments = !showComments)}>
        <Icon name="comment" size={16} /><span>{showComments ? "Hide comments" : openCount ? `Comments (${openCount})` : "Comments"}</span>
      </button>
    {/if}
    <button class="loop" class:on={player.loop !== "off"} aria-label="Loop: {player.loop}" onclick={() => player.cycleLoop()}>
      <Icon name="loop" size={16} /><span>{player.loop === "off" ? "Loop off" : player.loop === "album" ? "Looping album" : "Looping track"}</span>
    </button>
  </div>
</div>

<style>
  .backdrop { position: fixed; inset: 0; z-index: 90; background: rgba(0, 0, 0, .5); opacity: 0; transition: opacity .28s; pointer-events: none; }
  .sheet {
    position: fixed; inset: 0; z-index: 91; overflow: hidden; background: var(--bg); color: var(--ink);
    display: flex; flex-direction: column; align-items: center; gap: 18px;
    /* Up to the status bar: nothing scrolls under it here, so the home-screen blur allowance (--top-cover) isn't needed. */
    padding: calc(2px + env(safe-area-inset-top, 0px)) calc(24px + env(safe-area-inset-right, 0px)) calc(24px + env(safe-area-inset-bottom, 0px)) calc(24px + env(safe-area-inset-left, 0px));
    transition: transform .28s cubic-bezier(.2, .8, .2, 1); touch-action: none; user-select: none; -webkit-user-select: none;
  }
  .sheet.dragging { transition: none; }
  /* The version switch adds a row: tighten the spacing rather than shrink the artwork. */
  .sheet.stacked { row-gap: 10px; }
  .sheet.stacked .top { margin-bottom: -10px; }
  .sheet > * { position: relative; width: min(100%, 520px); }
  .glow { position: absolute; z-index: -1; inset: -10%; width: auto; background-size: cover; background-position: center; filter: blur(60px) saturate(1.3); opacity: .35; pointer-events: none; }
  /* With comments open: title (and small artwork) under the top bar, comments below it. */
  .top { order: -2; }
  .sheet.comments .info { order: -1; }
  .top { display: flex; align-items: center; justify-content: space-between; margin-bottom: -8px; }
  .grab { width: 40px; height: 5px; border-radius: 3px; background: var(--line-strong); }
  .spacer { width: 44px; }
  .icon { width: 44px; height: 44px; border-radius: 50%; display: grid; place-items: center; color: var(--ink); }
  /* The art fills whatever height the rows below leave (more rows when there's a version switch), never past it. */
  .artwrap { flex: 1; min-height: 0; display: grid; place-items: center; container-type: size; }
  /* Portrait: the art may reach 12px past the controls' side margins on each side; it was as wide as the
     controls, so taller room alone barely grew it. */
  @media (orientation: portrait) { .sheet > .artwrap { width: min(calc(100% + 24px), 520px); margin-inline: -12px; } }
  .art { width: min(100cqw, 100cqh, 520px); aspect-ratio: 1; object-fit: cover; border-radius: 12px; box-shadow: 0 18px 50px rgba(0, 0, 0, .5); transition: transform .3s; }
  .art.placeholder { display: grid; place-items: center; background: var(--panel); border: 1px solid var(--line); color: var(--muted); }
  .info { text-align: left; }
  .title { font-size: 21px; font-weight: 650; letter-spacing: -.01em; overflow-wrap: anywhere; }
  .vtag { margin-left: 8px; font-size: 12px; font-weight: 500; color: var(--muted); background: var(--panel-2); border-radius: 999px; padding: 2px 8px; vertical-align: 3px; }
  .album { color: var(--muted); margin-top: 2px; }
  .levels { margin-top: 8px; }
  .times { display: flex; justify-content: space-between; font-size: 12px; color: var(--muted); margin-top: 4px; }
  .versions { display: flex; justify-content: center; }
  .buttons { display: flex; justify-content: center; align-items: center; gap: 36px; }
  .big { width: 60px; height: 60px; }
  .play { width: 76px; height: 76px; background: var(--accent); color: var(--accent-ink); }
  .extra { display: flex; justify-content: center; gap: 8px; flex-wrap: wrap; }
  .cpanel { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; touch-action: pan-y; user-select: text; -webkit-user-select: text; padding: 4px 2px; }
  .info.withthumb { display: flex; align-items: center; gap: 12px; }
  .infotext { min-width: 0; }
  .thumb { width: 52px; height: 52px; flex: none; border-radius: 8px; object-fit: cover; }
  .loop { display: inline-flex; align-items: center; gap: 6px; height: 34px; padding: 0 14px; border-radius: 999px; color: var(--muted); font-size: 13px; font-weight: 500; }
  .loop.on { background: var(--accent-soft); color: var(--accent); }
  /* Wide screens: artwork fills the left; title, versions and comments on the right;
     waveform across the bottom; transport under the artwork, loop under the comments. */
  .sheet.wide {
    display: grid; align-items: stretch; column-gap: clamp(28px, 4vw, 64px); row-gap: 14px;
    grid-template-columns: minmax(0, 1fr) clamp(340px, 32vw, 520px);
    grid-template-rows: auto auto auto minmax(0, 1fr) auto auto;
    grid-template-areas: "top top" "art info" "art versions" "art cpanel" "scrub scrub" "buttons extra";
    padding: calc(12px + env(safe-area-inset-top, 0px)) clamp(32px, 4vw, 72px) 28px;
  }
  .sheet.wide.nocomments { grid-template-areas: "top top" "art info" "art versions" "art ." "scrub scrub" "buttons extra"; }
  .sheet.wide > * { width: auto; }
  .sheet.wide > .artwrap { margin-inline: 0; }
  .sheet.wide .top { grid-area: top; margin: 0 0 -6px -10px; }
  .sheet.wide .grab, .sheet.wide .spacer { display: none; }
  .sheet.wide .artwrap { grid-area: art; }
  .sheet.wide .art { width: min(100cqw, 100cqh); border-radius: 14px; box-shadow: 0 30px 80px rgba(0, 0, 0, .55); }
  .sheet.wide .info { grid-area: info; align-self: end; }
  .sheet.wide .title { font-size: 28px; }
  .sheet.wide .album { font-size: 15px; }
  .sheet.wide .versions { grid-area: versions; justify-content: flex-start; }
  .sheet.wide .cpanel { grid-area: cpanel; border-top: 1px solid var(--line); padding-top: 12px; }
  .sheet.wide .scrub { grid-area: scrub; }
  .sheet.wide .buttons { grid-area: buttons; }
  .sheet.wide .extra { grid-area: extra; align-self: center; }
  .sheet.wide .glow { inset: -10%; }
  @media (orientation: landscape) and (max-height: 500px) {
    /* Art on the left; controls on the right, centred by the 1fr rows around them. */
    .sheet { display: grid; grid-template-columns: auto minmax(0, 1fr); grid-template-rows: 1fr repeat(6, auto) 1fr; column-gap: 28px; row-gap: 10px; }
    .sheet > * { width: auto; grid-column: 2; }
    .top, .sheet.stacked .top { grid-row: 2; margin-left: -10px; margin-bottom: 0; justify-content: flex-start; }
    .grab, .spacer { display: none; }
    .info, .sheet.comments .info { grid-row: 3; }
    .scrub { grid-row: 4; }
    .versions { grid-row: 5; }
    .buttons { grid-row: 6; }
    .extra { grid-row: 7; }
    .artwrap, .cpanel { grid-column: 1; grid-row: 1 / -1; align-self: center; }
    .cpanel { width: min(46vw, 420px); max-height: calc(100vh - 40px); }
    .artwrap { container-type: normal; }
    .art { width: min(calc(100vh - var(--top-cover, 0px) - 70px), 40vw); }
    .title { font-size: 18px; }
    .buttons { gap: 28px; }
    .big { width: 48px; height: 48px; }
    .play { width: 60px; height: 60px; }
    .glow { grid-column: auto; grid-row: auto; }
  }
</style>
