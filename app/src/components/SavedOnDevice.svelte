<script lang="ts">
  import { TEMPORARY_DAYS } from "$engine/audio-cache.ts";
  import type { Player } from "../lib/player.svelte.ts";
  import { bytes } from "../lib/format.ts";

  // What this share link has saved on this device, and the listener's choices
  // about it. Shown once the player reports that saving works here.
  let { player }: { player: Player } = $props();
  const s = $derived(player.saved);
  const allowKeep = $derived(!!player.manifest?.share.allow_download);
  const files = $derived(player.manifest?.tracks.reduce((n, t) => n + t.versions.length, 0) ?? 0);
  const complete = $derived(!!s && s.totalBytes > 0 && s.savedBytes >= s.totalBytes);
  // iPhone and iPad Safari (and home-screen apps) expose navigator.standalone.
  const onIos = typeof navigator !== "undefined" && "standalone" in navigator;
  const size = (n: number) => bytes(n).replace(" ", "\u00a0"); // "8.9 MB" never breaks across lines
  // A summary line until opened: it's a setting, not something to read every visit.
  let open = $state(false);

  const summary = $derived.by(() => {
    if (!s) return "";
    if (s.kept && complete) return `Album kept · ${size(s.totalBytes)}`;
    if (s.kept) return `Keeping album · ${Math.floor((s.savedBytes / Math.max(1, s.totalBytes)) * 100)}%`;
    if (s.savedBytes > 0) return `${size(s.savedBytes)} saved`;
    return player.saveWhileListening ? "Nothing saved yet" : "Not saving";
  });
  const status = $derived.by(() => {
    if (!s) return "";
    if (s.full) return "This device is out of storage space, so nothing more can be saved.";
    if (s.kept && complete) return `All ${files} ${files === 1 ? "file" : "files"} saved · ${size(s.totalBytes)}`;
    if (s.kept) return `Saving ${size(s.savedBytes)} of ${size(s.totalBytes)}…`;
    if (s.savedBytes > 0) return `${size(s.savedBytes)} saved on this device${s.saving ? " · saving…" : ""}`;
    if (s.saving) return "Saving…";
    return player.saveWhileListening ? "Nothing saved on this device yet." : "Nothing is saved on this device.";
  });
</script>

{#if s}
  <section class="card saved">
    <button class="head" onclick={() => (open = !open)} aria-expanded={open}>
      <span class="eyebrow">On this device</span>
      <span class="right"><span class="summary num">{summary}</span><span class="chev" class:down={open}>›</span></span>
    </button>
    {#if open}
      <div class="body">
        <label class="check">
          <input type="checkbox" checked={player.saveWhileListening} onchange={(e) => player.setSaveWhileListening(e.currentTarget.checked)} />
          <span>Save tracks while listening</span>
        </label>
        <p class="help">
          The playing and next track are kept in this browser, so seeks and replays are instant and a weak connection
          doesn't interrupt playback. Cleared after {TEMPORARY_DAYS} days without listening{allowKeep ? ", or when this link stops working" : ""}.
          They don't appear in your files.
        </p>

        {#if allowKeep}
          <div class="keep">
            <button class="btn small" onclick={() => player.keepOnDevice(!s.kept)}>
              {s.kept ? "Remove album from this device" : "Keep album on this device"}
            </button>
            <p class="help">
              {#if s.kept}
                Every version stays here until you remove it or this link stops working, and the album opens offline
                (from this link or Playerr's start page).
              {:else}
                Saves all {files} {files === 1 ? "file" : "files"} ({size(s.totalBytes)}) so the album opens offline, from this link or
                Playerr's start page. Comments still need a connection.
              {/if}
            </p>
          </div>
        {/if}

        <p class="status num" class:warn={s.full}>{status}</p>
        <p class="fine">
          Browsers can clear saved tracks for sites you haven't opened in a while.{#if onIos}{" "}The Home Screen app keeps its own,
          separate from Safari's.{/if}
        </p>
      </div>
    {/if}
  </section>
{/if}

<style>
  .saved { padding: 12px 16px; }
  .head { display: flex; justify-content: space-between; align-items: center; gap: 10px; width: 100%; text-align: left; }
  .right { display: flex; align-items: center; gap: 8px; }
  .summary { font-size: 13px; color: var(--muted); }
  .chev { display: inline-block; font-size: 18px; line-height: 1; color: var(--muted); transition: transform .12s; }
  .chev.down { transform: rotate(90deg); }
  .body { display: grid; gap: 10px; margin-top: 12px; }
  .check { display: flex; gap: 8px; align-items: center; font-size: 14px; font-weight: 500; cursor: pointer; }
  .check input { accent-color: var(--accent); width: 16px; height: 16px; margin: 0; }
  .keep { display: grid; gap: 6px; justify-items: start; padding-top: 10px; border-top: 1px solid var(--line); }
  p { margin: 0; }
  .help { font-size: 13px; color: var(--muted); }
  .status { font-size: 13px; }
  .warn { color: var(--warn); }
  .fine { font-size: 12px; color: var(--faint); }
</style>
