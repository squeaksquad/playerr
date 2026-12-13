<script lang="ts">
  // "Add Playerr to your Home Screen": a dismissible card on phones and tablets.
  // Chromium opens its own install dialog; elsewhere it shows the steps. On
  // iPhone the installed app has its own storage, separate from Safari's, so
  // the steps carry the link across: copy it here, then "Paste link" on the
  // app's start page (a collaborator signs in there instead).
  import Icon from "./Icon.svelte";
  import { install, isAndroid, isIos, isIosSafari, offerInstall, promptInstall, dismissInstall } from "../lib/install.svelte.ts";

  let { link = null, collaborator = null }: {
    /** The link to carry into the app (a share link); none on the start page. */
    link?: string | null;
    /** A collaborator's address: in the app they sign in instead of pasting a link. */
    collaborator?: string | null;
  } = $props();

  let open = $state(false);
  let copied = $state(false);
  const show = $derived(offerInstall() && !install.dismissed);

  async function start() {
    if (install.canPrompt && await promptInstall()) return;
    open = !open;
  }
  async function copy() {
    if (!link) return;
    try { await navigator.clipboard.writeText(link); copied = true; setTimeout(() => (copied = false), 2500); }
    catch { prompt("Copy this link:", link); }
  }
</script>

{#if show}
  <section class="card install" aria-label="Install Playerr">
    <div class="top">
      <img class="icon" src="/icon-192.png" alt="" width="40" height="40" />
      <div class="what">
        <strong>Add Playerr to your Home Screen</strong>
        <span>It opens full screen like an app, with lock-screen controls, and albums you keep play offline.</span>
      </div>
      <button class="close" onclick={dismissInstall} aria-label="Not now" title="Not now"><Icon name="x" size={16} /></button>
    </div>
    <div class="acts">
      <button class="btn small primary" onclick={start} aria-expanded={open}>{install.canPrompt ? "Install" : open ? "Hide steps" : "Show me how"}</button>
    </div>
    {#if open}
      <ol>
        {#if isIos}
          {#if link && !collaborator}
            <li>
              <span>Copy this album's link. The Home Screen app starts empty, so you'll paste it there once.</span>
              <button class="btn small" onclick={copy}>{#if copied}<Icon name="check" size={15} /> Copied{:else}Copy link{/if}</button>
            </li>
          {/if}
          <li><span>Tap <b class="ui"><Icon name="share" size={15} /> Share</b> in Safari's toolbar. If you only see <b class="ui">⋯</b>, tap that first.</span></li>
          <li><span>Scroll down and tap <b class="ui"><Icon name="add-square" size={15} /> Add to Home Screen</b> (under <b class="ui">View More</b> if it isn't listed). Leave <b class="ui">Open as Web App</b> on and tap <b class="ui">Add</b>.</span></li>
          <li><span>Open <b class="ui">Playerr</b> from your Home Screen{#if collaborator}, tap <b class="ui">Sign in</b> and use {collaborator}{:else if link}{" "}and tap <b class="ui">Paste link</b>{/if}.</span></li>
          {#if !isIosSafari}<li class="note"><span>Don't see Add to Home Screen? Open this page in Safari and start again.</span></li>{/if}
        {:else if isAndroid}
          <li><span>Open the browser menu <b class="ui">⋮</b> and tap <b class="ui">Install app</b> or <b class="ui">Add to Home screen</b>.</span></li>
          <li><span>Open <b class="ui">Playerr</b> from your Home Screen. Albums you've opened in this browser are listed there{#if collaborator}; sign in with {collaborator} for your projects{/if}.</span></li>
        {:else}
          <li><span>Use your browser's menu: <b class="ui">Install Playerr</b> or <b class="ui">Add to Home Screen</b>.</span></li>
        {/if}
      </ol>
    {/if}
  </section>
{/if}

<style>
  .install { padding: 14px 16px; margin: 0 0 14px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .top { display: flex; gap: 12px; align-items: flex-start; }
  .icon { width: 40px; height: 40px; border-radius: 9px; flex: none; }
  .what { display: grid; gap: 2px; min-width: 0; flex: 1; }
  .what span { color: var(--muted); font-size: 13px; }
  .close { color: var(--muted); padding: 4px; margin: -4px -6px 0 0; border-radius: var(--radius-sm); }
  .close:hover { background: var(--hover); color: var(--ink); }
  .acts { display: flex; gap: 8px; padding-left: 52px; }
  ol { margin: 0; padding: 0 0 0 52px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; overflow-wrap: anywhere; font-size: 13.5px; counter-reset: step; list-style: none; }
  li { display: grid; gap: 6px; justify-items: start; position: relative; counter-increment: step; }
  li::before { content: counter(step); position: absolute; left: -28px; top: 0; width: 20px; height: 20px; border-radius: 50%; background: var(--accent-soft); color: var(--accent); font-size: 12px; font-weight: 600; display: grid; place-items: center; }
  li.note { color: var(--muted); counter-increment: none; }
  li.note::before { content: none; }
  /* Plain inline text on the line's baseline (an inline-flex box sat off it in iOS Safari); only the icon is nudged. */
  .ui { font-weight: 600; white-space: nowrap; }
  .ui :global(svg) { display: inline-block; vertical-align: -2px; margin-right: 3px; }
</style>
