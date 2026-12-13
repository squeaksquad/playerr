import { Engine, type TrackState } from "./engine/engine";
import { checkGainStage } from "./gain-check";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const logEl = $("log");
const rows = new Map<number, HTMLTableRowElement>();
let currentId: number | null = null;

function log(message: string) {
  const t = (performance.now() / 1000).toFixed(3).padStart(9);
  logEl.textContent += `[${t}] ${message}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

function fmtTime(frames: number, rate: number) {
  const s = frames / rate;
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(3).padStart(6, "0")}`;
}

const scrub = $<HTMLInputElement>("scrub");
let scrubbing = false;
const vol = $<HTMLInputElement>("vol");
let muted = false;

function fmtDb(db: number) { return db === -Infinity ? "−∞ dB" : `${db > 0 ? "+" : ""}${db.toFixed(1)} dB`; }

function applyGain() {
  const db = muted ? -Infinity : Number(vol.value);
  engine.setGainDb(db);
  $("voldb").textContent = fmtDb(db);
  $("mute").textContent = muted ? "Unmute" : "Mute";
}

/** Badge reflects what the gain stage is actually doing, not the slider. */
function updateUnityBadge() {
  const g = engine.actualGain;
  const badge = $("unitybadge");
  if (g === null) { badge.textContent = "NO OUTPUT"; badge.className = "mono"; badge.style.color = "var(--mut)"; return; }
  if (g === 1) { badge.textContent = "UNITY · bit-transparent"; badge.className = "mono ok"; badge.style.color = ""; }
  else { badge.textContent = `NOT AT UNITY · ${fmtDb(Engine.linearToDb(g))} (×${g.toFixed(4)})`; badge.className = "mono warn"; badge.style.color = ""; }
}

const engine = new Engine({
  onLog: log,
  onContext(ctx) {
    $("ctxrate").textContent = `${ctx.sampleRate} Hz`;
    $("ctxrate").className = "v mono";
    $("lat").textContent = `base ${(ctx.baseLatency * 1000).toFixed(1)} ms · out ${((ctx.outputLatency ?? 0) * 1000).toFixed(1)} ms`;
    $("play").removeAttribute("disabled");
    $("pause").removeAttribute("disabled");
    $("next").removeAttribute("disabled");
  },
  onTrack(t: TrackState) {
    let row = rows.get(t.id);
    if (!row) {
      row = document.createElement("tr");
      row.innerHTML = '<td class="mono"></td><td></td><td class="mono"></td><td class="mono"></td><td class="mono"></td><td class="mono"></td><td class="mono"></td><td class="mono"></td><td class="mono"></td><td class="mono"></td><td></td><td></td>';
      rows.set(t.id, row);
      $("tracks").appendChild(row);
    }
    const c = row.children as HTMLCollectionOf<HTMLElement>;
    const i = t.info;
    const md5 = t.error ? `<span class="bad">${t.error}</span>`
      : t.md5Match === undefined ? (i ? `<span class="mono">${i.md5.slice(0, 8)}…</span>` : "")
      : t.md5Match === null ? `<span class="warn">${t.md5Note}</span>`
      : t.md5Match ? `<span class="ok">verified</span>` : `<span class="bad">${t.md5Note}</span>`;
    const pct = i?.totalSamples ? Math.min(100, Math.round((t.framesDecoded / i.totalSamples) * 100)) : 0;
    const root = currentId === null ? null : (engine.tracks.get(currentId)?.versionOf ?? currentId);
    const inCurrentSlot = root !== null && (t.id === root || t.versionOf === root);
    const ab = t.id === currentId ? `<span class="ok">active</span>` : inCurrentSlot && t.info ? `<button data-switch="${t.id}">Switch</button>` : "";
    const set = (idx: number, html: string) => { if (c[idx].innerHTML !== html) c[idx].innerHTML = html; };
    set(0, String(t.id));
    set(1, `${t.name}${t.versionOf === null ? "" : `<br><span class="mono" style="color:var(--mut)">alt of #${t.versionOf}</span>`}`);
    set(2, i ? String(i.sampleRate) : ""); set(3, i ? String(i.bitDepth) : ""); set(4, i ? String(i.channels) : "");
    set(5, i ? i.totalSamples.toLocaleString() : ""); set(6, String(t.seekPoints));
    const m = t.meta;
    set(7, m?.integratedLufs != null ? m.integratedLufs.toFixed(1) : ""); set(8, m?.truePeakDbtp != null ? m.truePeakDbtp.toFixed(1) : "");
    set(9, `${pct}%`);
    set(10, md5);
    if (c[11].innerHTML !== ab) {
      c[11].innerHTML = ab;
      c[11].querySelector<HTMLButtonElement>("[data-switch]")?.addEventListener("click", (e) => {
        const id = Number((e.currentTarget as HTMLButtonElement).dataset.switch);
        log(`switch requested: → track ${id}`);
        engine.switchTo(id);
      });
    }
    row.classList.toggle("current", t.id === currentId);
  },
  onPosition(ev) {
    const t = ev.id !== null ? engine.tracks.get(ev.id) : undefined;
    const rate = t?.info?.sampleRate ?? engine.context?.sampleRate ?? 48000;
    $("pos").textContent = ev.frame.toLocaleString();
    $("time").textContent = fmtTime(ev.frame, rate);
    $("buf").textContent = `${(ev.queuedFrames / rate).toFixed(2)} s`;
    $("under").textContent = String(ev.underruns);
    updateUnityBadge();
    $("under").className = ev.underruns ? "v mono bad" : "v mono";
    if (t?.info) $("filefmt").textContent = `${t.info.sampleRate} Hz / ${t.info.bitDepth}-bit`;
    if (ev.id !== currentId) {
      currentId = ev.id;
      for (const tr of engine.tracks.values()) this.onTrack(tr);
      scrub.max = String(t?.info?.totalSamples ?? 0);
      scrub.disabled = !t?.info;
      $("seekbtn").toggleAttribute("disabled", !t?.info);
    }
    if (!scrubbing) scrub.value = String(ev.frame);
  },
});

$("files").addEventListener("change", async (e) => {
  const files = Array.from((e.target as HTMLInputElement).files ?? []);
  if (!files.length) return;
  log(`opening ${files.length} file(s)`);
  await engine.addFiles(files);
});
$("versions").addEventListener("change", async (e) => {
  const files = Array.from((e.target as HTMLInputElement).files ?? []);
  if (!files.length || currentId === null) return;
  const parent = engine.tracks.get(currentId);
  const root = parent?.versionOf ?? currentId;
  log(`opening ${files.length} file(s) as alternate version(s) of track ${root}`);
  await engine.addFiles(files, root);
});
$("fixtures").addEventListener("click", async () => {
  // Dev convenience: a96 + b96 are one continuous 24/96 tone split mid-cycle
  // at sample 288000; c44 is 16/44.1 to exercise the rate-mismatch warning.
  const get = async (n: string) => new File([await (await fetch(`/fixtures/${n}`)).blob()], n);
  const [long96, long96v2, a96, b96, c44, d48] = await Promise.all(["long96.flac", "long96v2.flac", "a96.flac", "b96.flac", "c44.flac", "d48.flac"].map(get));
  log("loaded 6 fixture(s) from /fixtures; long96v2 is an alternate version of long96; c44 and d48 change rate");
  const [id] = await engine.addFiles([long96]);
  await engine.addFiles([long96v2], id);
  await engine.addFiles([a96, b96, c44, d48]);
});
// Slider: seek on release (and on each input while dragging, throttled), sample-exact.
let lastScrubSeek = 0;
let lastScrubTarget = -1;
const scrubSeek = (frame: number) => {
  if (frame === lastScrubTarget) return; // input + change fire for the same value on click
  lastScrubTarget = frame;
  lastScrubSeek = performance.now();
  engine.seek(frame);
};
scrub.addEventListener("pointerdown", () => { scrubbing = true; });
scrub.addEventListener("input", () => {
  if (performance.now() - lastScrubSeek > 150) scrubSeek(Number(scrub.value));
});
scrub.addEventListener("change", () => { scrubbing = false; scrubSeek(Number(scrub.value)); });
$("seekbtn").addEventListener("click", () => {
  const frame = Number($<HTMLInputElement>("seekto").value);
  log(`seek requested: sample ${frame}`);
  engine.seek(frame);
});
vol.addEventListener("input", () => { muted = false; applyGain(); });
$("unity").addEventListener("click", () => { vol.value = "0"; muted = false; applyGain(); log("gain → unity (exactly 1.0 after a 20 ms ramp)"); });
$("mute").addEventListener("click", () => { muted = !muted; applyGain(); });
$("gaincheck").addEventListener("click", async () => {
  const r = await checkGainStage();
  log(`gain stage check: unity ${r.unityExact ? "BIT-EXACT" : "NOT bit-exact"} over ${r.frames} frames (${r.unityMismatches} mismatches); at −6 dB ${r.halfMismatches} samples differ from input, as expected`);
});
$("loadshare").addEventListener("click", async () => {
  const url = $<HTMLInputElement>("shareurl").value.trim();
  if (!url) return;
  const pw = $<HTMLInputElement>("sharepw").value;
  let unlock: string | undefined;
  try {
    if (pw) {
      const r = await fetch(`${url.replace(/\/+$/, "")}/unlock`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: pw }) });
      const j = await r.json() as { unlock?: string; error?: string };
      if (!r.ok || !j.unlock) throw new Error(j.error ?? "unlock failed");
      unlock = j.unlock;
    }
    log(`loading share ${url}`);
    const m = await engine.loadShare(url, unlock);
    if (m.album) document.title = `${m.album.title} — Playerr`;
  } catch (err) {
    log(`share load failed: ${(err as Error).message}`);
  }
});
$("play").addEventListener("click", () => void engine.play());
$("pause").addEventListener("click", () => engine.pause());
$("next").addEventListener("click", () => engine.skip());
