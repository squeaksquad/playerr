<script lang="ts">
  // Camera QR scanner (jsQR over getUserMedia frames). Emits the decoded text once.
  import { onMount, onDestroy } from "svelte";
  import jsQR from "jsqr";

  let { onscan, onclose }: { onscan: (text: string) => void; onclose: () => void } = $props();
  let video: HTMLVideoElement;
  let canvas: HTMLCanvasElement;
  let error = $state<string | null>(null);
  let stream: MediaStream | null = null;
  let raf = 0;
  let done = false;

  onMount(async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
      video.srcObject = stream;
      await video.play();
      tick();
    } catch (e) {
      error = (e as Error).name === "NotAllowedError" ? "Camera permission was declined." : `Camera unavailable: ${(e as Error).message}`;
    }
  });
  function tick() {
    if (done) return;
    if (video.readyState >= 2) {
      const w = video.videoWidth, h = video.videoHeight;
      if (w && h) {
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
        ctx.drawImage(video, 0, 0, w, h);
        const img = ctx.getImageData(0, 0, w, h);
        const hit = jsQR(img.data, w, h, { inversionAttempts: "dontInvert" });
        if (hit?.data) { done = true; onscan(hit.data); return; }
      }
    }
    raf = requestAnimationFrame(tick);
  }
  onDestroy(() => { done = true; cancelAnimationFrame(raf); stream?.getTracks().forEach((t) => t.stop()); });
</script>

<div class="scrim" role="dialog" aria-modal="true" aria-label="Scan a QR code">
  <div class="panel">
    <div class="top"><span class="eyebrow">Point at the QR code on the other screen</span><button class="btn small" onclick={onclose}>Cancel</button></div>
    <!-- Where the code comes from: this site's home page on the other screen (whatever host serves it). -->
    <p class="how">On the other screen, go to <strong>{location.host}</strong> and choose <strong>Open from my phone</strong>.</p>
    <!-- svelte-ignore a11y_media_has_caption -->
    <video bind:this={video} playsinline muted></video>
    <canvas bind:this={canvas} hidden></canvas>
    {#if error}<p class="err">{error}</p>{/if}
  </div>
</div>

<style>
  .scrim { position: fixed; inset: 0; background: rgba(0,0,0,.7); display: grid; place-items: center; z-index: 20; padding: 16px; }
  .panel { width: min(520px, 100%); background: var(--panel); border-radius: var(--radius); padding: 14px; display: grid; gap: 10px; }
  .top { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  video { width: 100%; aspect-ratio: 1; object-fit: cover; border-radius: var(--radius-sm); background: #000; }
  .how { margin: 0; font-size: 14px; color: var(--muted); }
  .how strong { color: var(--ink); font-weight: 600; overflow-wrap: anywhere; }
  .err { color: var(--bad); margin: 0; }
</style>
