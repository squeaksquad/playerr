<script lang="ts">
  // LED-style peak meter, left over right, drawn on a canvas. The bars show
  // the sample peaks of the playing file in dBFS, before the volume control,
  // as the worklet reports them with each position event. The red light at
  // the end is the true peak: it lights when a sample, or the waveform
  // between samples, reaches 0 dBFS.
  import type { Player } from "../lib/player.svelte.ts";

  /** `compact` (phones): only the two bars, thinner, with no channel letters or scale. */
  let { player, compact = false }: { player: Player; compact?: boolean } = $props();

  const FLOOR = -60; // dBFS at the left end
  const FALL = 20; // dB per second the bar falls back
  const HOLD_MS = 1500; // the peak-hold segment stays this long, then falls
  const OVER_MS = 2000; // the over light stays this long after a true peak at or above 0 dBTP
  const PITCH = 4, LED = 3; // one segment and its gap, in CSS px
  const labelW = $derived(compact ? 0 : 12), barH = $derived(compact ? 4 : 7), barGap = $derived(compact ? 2 : 3);
  const height = $derived(compact ? 2 * barH + barGap : 30);
  const minWidth = $derived(compact ? 40 : 80); // narrower than this, nothing is drawn
  // The scale gives the top 20 dB more than half the width, where masters live.
  const SCALE: [number, number][] = [[-60, 0], [-40, 0.15], [-20, 0.45], [0, 1]]; // dB, fraction of the width
  // Labels, without the minus sign; the ones that don't fit are dropped from the end of this list first.
  const MARKS = [0, 6, 12, 18, 24, 3, 9, 40, 60, 30, 15, 50, 35];
  function dbToX(db: number): number {
    for (let i = 1; i < SCALE.length; i++) {
      const [d0, x0] = SCALE[i - 1], [d1, x1] = SCALE[i];
      if (db <= d1) return x0 + ((Math.max(db, d0) - d0) / (d1 - d0)) * (x1 - x0);
    }
    return 1;
  }
  function xToDb(x: number): number {
    for (let i = 1; i < SCALE.length; i++) {
      const [d0, x0] = SCALE[i - 1], [d1, x1] = SCALE[i];
      if (x <= x1) return d0 + ((x - x0) / (x1 - x0)) * (d1 - d0);
    }
    return 0;
  }

  let wrap: HTMLDivElement;
  let canvas: HTMLCanvasElement;
  let width = 0;
  const level = [FLOOR, FLOOR], hold = [FLOOR, FLOOR], holdAt = [0, 0], overAt = [-Infinity, -Infinity];
  let raf = 0, last = 0;
  const watch = player.watchPeaks();
  let colors = { off: "#333", text: "#888", font: "sans-serif" };

  const toDb = (x: number) => (x > 0 ? Math.max(FLOOR, 20 * Math.log10(x)) : FLOOR);
  /** Green low down, through yellow, to orange near the top. */
  function ledColor(db: number): string {
    const hue = db <= -24 ? 125 : db <= -12 ? 125 - ((db + 24) / 12) * 70 : db <= -3 ? 55 - ((db + 12) / 9) * 27 : 28;
    return `hsl(${hue.toFixed(0)} 88% 50%)`;
  }

  function readColors() {
    const cs = getComputedStyle(wrap);
    colors = { off: cs.getPropertyValue("--line-strong").trim() || colors.off, text: cs.getPropertyValue("--faint").trim() || colors.text, font: cs.fontFamily || colors.font };
  }

  function draw(now: number) {
    const ctx = canvas.getContext("2d");
    if (!ctx || width < minWidth) return;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const n = Math.floor((width - labelW) / PITCH) - 1; // segments for FLOOR..0; one more after them is the over light
    ctx.font = `600 9px ${colors.font}`;
    ctx.textBaseline = "middle";
    for (let c = 0; c < 2; c++) {
      const y = c * (barH + barGap);
      if (!compact) {
        ctx.fillStyle = colors.text; ctx.textAlign = "left";
        ctx.fillText(c ? "R" : "L", 0, y + barH / 2 + 0.5);
      }
      const holdSeg = hold[c] > FLOOR ? Math.min(n - 1, Math.ceil(dbToX(hold[c]) * n) - 1) : -1;
      for (let i = 0; i < n; i++) {
        ctx.fillStyle = level[c] > xToDb(i / n) || i === holdSeg ? ledColor(xToDb((i + 0.5) / n)) : colors.off;
        ctx.fillRect(labelW + i * PITCH, y, LED, barH);
      }
      ctx.fillStyle = now - overAt[c] < OVER_MS ? "#ff3b30" : colors.off;
      ctx.fillRect(labelW + n * PITCH, y, LED, barH);
    }
    if (compact) return;
    // Scale under the bars.
    ctx.font = `9px ${colors.font}`;
    ctx.fillStyle = colors.text; ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";
    const placed: [number, number][] = [];
    for (const m of MARKS) {
      const x = labelW + dbToX(-m) * n * PITCH;
      const text = String(m), w = ctx.measureText(text).width;
      const left = m === 0 ? x - w : Math.max(labelW, x - w / 2);
      if (placed.some(([a, b]) => left < b + 6 && left + w > a - 6)) continue;
      ctx.fillText(text, left, height - 1);
      placed.push([left, left + w]);
    }
  }

  function frame(now: number) {
    const dt = last ? Math.min(0.1, (now - last) / 1000) : 0;
    last = now;
    const peaks = watch.peaks;
    let busy = player.playing;
    for (let c = 0; c < 2; c++) {
      const db = toDb(peaks.sample[c]);
      if (peaks.truePeak[c] >= 1) overAt[c] = now;
      level[c] = Math.max(db, level[c] - FALL * dt, FLOOR);
      if (level[c] >= hold[c]) { hold[c] = level[c]; holdAt[c] = now; }
      else if (now - holdAt[c] > HOLD_MS) hold[c] = Math.max(FLOOR, hold[c] - FALL * dt);
      if (level[c] > FLOOR || hold[c] > FLOOR || now - overAt[c] < OVER_MS) busy = true;
      peaks.sample[c] = peaks.truePeak[c] = 0;
    }
    draw(now);
    // Nothing to animate once paused and everything has fallen back; `start` runs again on play.
    raf = busy && width >= minWidth ? requestAnimationFrame(frame) : 0;
    if (!raf) last = 0;
  }
  function start() {
    if (raf) return;
    for (let c = 0; c < 2; c++) watch.peaks.sample[c] = watch.peaks.truePeak[c] = 0; // what piled up while nothing was drawn is old news
    raf = requestAnimationFrame(frame);
  }

  $effect(() => {
    const resize = () => {
      width = wrap.clientWidth;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr);
      readColors();
      if (raf) draw(performance.now()); else start();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    const scheme = matchMedia("(prefers-color-scheme: light)");
    scheme.addEventListener("change", resize);
    return () => { ro.disconnect(); scheme.removeEventListener("change", resize); cancelAnimationFrame(raf); raf = 0; };
  });
  $effect(() => () => watch.stop());
  $effect(() => { if (player.playing) start(); });
</script>

<div class="wrap" style:height="{height}px" bind:this={wrap} title="Sample peak of the file in dBFS, before the volume control. The red light is a true peak at or over 0 dBFS.">
  <canvas style:height="{height}px" bind:this={canvas} role="img" aria-label="Level meter, left and right channels"></canvas>
</div>

<style>
  .wrap { width: 100%; }
  canvas { display: block; width: 100%; }
</style>
