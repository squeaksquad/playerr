<script lang="ts">
  import QR from "qrcode";
  let { text, size = 220 }: { text: string; size?: number } = $props();
  let canvas: HTMLCanvasElement;
  $effect(() => { if (canvas && text) void QR.toCanvas(canvas, text, { width: size, margin: 1, color: { dark: "#0F1113", light: "#FFFFFF" } }); });
</script>

<canvas bind:this={canvas} width={size} height={size} aria-label="QR code" style="border-radius: 8px; background: #fff; padding: 6px; max-width: 100%"></canvas>
