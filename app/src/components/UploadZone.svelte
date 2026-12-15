<script lang="ts">
  // Phones: these explanations show one line ("…") until tapped, as on the album page.
  const unfold = (e: Event) => (e.currentTarget as HTMLElement).classList.toggle("unfolded");
  // Drop bounces here. Each file uploads to R2 through the Worker, then the
  // ingest container analyzes, encodes, verifies and registers it. A file
  // whose title matches an existing track becomes that track's next version.
  import { admin, uploadFile, type IngestJob } from "../lib/admin-api.ts";
  import { bytes } from "../lib/format.ts";

  let { albumId, onchanged }: { albumId: string; onchanged: () => void } = $props();

  interface Item { id: string; file: File; sent: number; job: IngestJob | null; error: string | null }
  let items = $state<Item[]>([]);
  let dragOver = $state(false);
  let label = $state("");
  let rough = $state(false);
  let input: HTMLInputElement;
  const ACCEPT = /\.(wav|wave|aif|aiff|flac|mp3|m4a)$/i;

  async function add(files: FileList | File[]) {
    const list = Array.from(files).filter((f) => ACCEPT.test(f.name));
    for (const file of list) {
      const item: Item = { id: crypto.randomUUID(), file, sent: 0, job: null, error: null };
      items = [item, ...items];
      // Work through the reactive proxy, not the plain object we just created,
      // so progress and status updates re-render the row.
      void run(items[0]!);
    }
  }

  async function run(item: Item) {
    const key = `uploads/${crypto.randomUUID()}/${item.file.name}`;
    try {
      await uploadFile(item.file, key, (sent) => { item.sent = sent; });
      item.job = await admin.startIngest({ album_id: albumId, key, filename: item.file.name, label: label.trim() || undefined, rough: rough || undefined });
      poll();
    } catch (e) {
      item.error = (e as Error).message;
    }
  }

  let polling = false;
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      while (items.some((i) => i.job && (i.job.status === "queued" || i.job.status === "running"))) {
        await new Promise((r) => setTimeout(r, 1500));
        const jobs = await admin.ingestJobs(albumId);
        let finished = false;
        for (const i of items) {
          if (!i.job) continue;
          const j = jobs.find((x) => x.id === i.job!.id);
          if (j && j.updated_at !== i.job.updated_at) { if (j.status === "done" && i.job.status !== "done") finished = true; i.job = j; }
        }
        if (finished) onchanged();
      }
    } finally { polling = false; }
  }

  const pct = (i: Item) => i.file.size ? Math.round((i.sent / i.file.size) * 100) : 0;
  const stage = (i: Item) => i.error ? "failed" : !i.job ? (i.sent < i.file.size ? `uploading ${pct(i)}%` : "starting") : i.job.status === "done" ? "done" : i.job.status === "error" ? "failed" : (i.job.message ?? i.job.status);
</script>

<section class="upload">
  <div class="sect"><span class="eyebrow">Add bounces</span><span class="hint fold" role="button" tabindex="0" onclick={unfold} onkeydown={(e) => e.key === "Enter" && unfold(e)}>WAV, AIFF or FLAC (MP3 and M4A are decoded to 24-bit, for roughs). A file named like an existing track becomes its next version; anything else becomes a new track, which you can drag onto another track to stack it.</span></div>
  <div class="labelrow">
    <label for="ingest-label">Next files you drop:</label>
    <input id="ingest-label" bind:value={label} placeholder="optional, e.g. Prod" maxlength="60" />
    <label class="roughbox" title="Name these versions “Rough”; the numbered versions count from v1 without them"><input type="checkbox" bind:checked={rough} /> Rough</label>
    <span class="hint fold" role="button" tabindex="0" onclick={unfold} onkeydown={(e) => e.key === "Enter" && unfold(e)}>Set these first. For a version already uploaded, click beside its number in the table (label) or expand its row (rough).</span>
  </div>
  <div class="zone" class:over={dragOver} role="button" tabindex="0" aria-label="Drop audio files or click to choose"
    ondragover={(e) => { e.preventDefault(); dragOver = true; }} ondragleave={() => (dragOver = false)}
    ondrop={(e) => { e.preventDefault(); dragOver = false; if (e.dataTransfer?.files) void add(e.dataTransfer.files); }}
    onclick={() => input.click()} onkeydown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } }}>
    <div class="big">Drop files here</div>
    <div class="small">or click to choose</div>
    <input bind:this={input} type="file" accept=".wav,.wave,.aif,.aiff,.flac,.mp3,.m4a,audio/wav,audio/aiff,audio/flac,audio/mpeg,audio/mp4" multiple hidden onchange={(e) => { const f = (e.target as HTMLInputElement).files; if (f) void add(f); (e.target as HTMLInputElement).value = ""; }} />
  </div>
  {#if items.length}
    <ul>
      {#each items as i (i.id)}
        <li class:err={!!i.error || i.job?.status === "error"} class:ok={i.job?.status === "done"}>
          <span class="fname">{i.file.name}</span>
          <span class="fsize num">{bytes(i.file.size)}</span>
          <span class="stage">{stage(i)}</span>
          {#if !i.job && !i.error}<progress class="bar" max={i.file.size} value={i.sent}></progress>{/if}
          {#if i.error || i.job?.status === "error"}
            <span class="msg">{i.error ?? i.job?.message}
              {#if i.job}<button class="retry" onclick={async () => {
                try {
                  // The job may have finished after the error was shown; check before re-dispatching.
                  const latest = (await admin.ingestJobs(albumId)).find((j) => j.id === i.job!.id);
                  if (latest?.status === "done") { i.job = latest; i.error = null; onchanged(); return; }
                  i.job = await admin.retryIngest(i.job!.id); i.error = null; poll();
                } catch (e) { i.error = `${i.error ?? i.job?.message ?? "failed"} · retry: ${(e as Error).message}`; }
              }}>retry</button>{/if}
            </span>
          {/if}
          {#if i.job?.status === "done"}<span class="msg">{i.job.message}</span>{/if}
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .upload { display: grid; gap: 10px; }
  .sect { display: flex; align-items: baseline; gap: 12px; }
  .hint { color: var(--muted); font-size: 13px; }
  .zone { border: 1.5px dashed var(--line-strong); border-radius: var(--radius); padding: 26px 16px; text-align: center; cursor: pointer; transition: border-color .12s, background .12s; }
  .zone:hover, .zone.over { border-color: var(--accent); background: var(--accent-soft); }
  .big { font-weight: 600; }
  .small { color: var(--muted); font-size: 13px; }
  .labelrow { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; font-size: 13px; color: var(--muted); }
  .labelrow .hint { font-size: 12px; color: var(--faint); }
  .roughbox { display: inline-flex; align-items: center; gap: 6px; color: var(--ink); cursor: pointer; }
  .labelrow .roughbox input { accent-color: var(--accent); margin: 0; width: auto; }
  .labelrow input { width: 260px; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
  li { display: grid; grid-template-columns: 1fr auto 140px; gap: 12px; align-items: center; padding: 8px 12px; background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius-sm); font-size: 13.5px; }
  li.ok { border-color: var(--accent); } li.err { border-color: var(--bad); }
  .fname { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .fsize, .stage { color: var(--muted); }
  .stage { text-align: right; }
  li.ok .stage { color: var(--accent); } li.err .stage { color: var(--bad); }
  .bar { grid-column: 1 / -1; width: 100%; height: 4px; accent-color: var(--accent); }
  .msg { grid-column: 1 / -1; font-size: 12.5px; color: var(--muted); }
  li.err .msg { color: var(--bad); }
  @media (max-width: 640px) { .sect { flex-direction: column; gap: 2px; } .hint { font-size: 12.5px; } li { grid-template-columns: 1fr auto; } .stage { grid-column: 1 / -1; text-align: left; } .labelrow { flex-wrap: wrap; } .labelrow input { width: 100%; } }
  .retry { margin-left: 8px; color: var(--accent); font-size: 12.5px; }
  @media (max-width: 760px) {
    .hint.fold { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 1; line-clamp: 1; overflow: hidden; cursor: pointer; }
    .hint.fold:global(.unfolded) { -webkit-line-clamp: unset; line-clamp: none; }
  }
</style>
