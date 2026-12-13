// Unit test for the worklet's lockstep A/B switch, run in Node with the
// AudioWorklet globals shimmed. Version A yields sample value +index/1e6,
// version B yields -index/1e6, so every output sample says which version it
// came from and at which absolute index. Run: node scripts/test-worklet.mjs

const registry = {};
globalThis.AudioWorkletProcessor = class { constructor() { this.port = new MessageChannel().port1; } };
globalThis.registerProcessor = (name, ctor) => { registry[name] = ctor; };
globalThis.sampleRate = 96000;
globalThis.currentFrame = 0;
await import("../src/engine/player.worklet.ts");

const tick = () => new Promise((r) => setTimeout(r, 5));
const Processor = registry["playerr-processor"];
const proc = new Processor();
const main = new MessageChannel(); // main <-> worklet
proc.port = main.port2; proc.port.onmessage = (e) => proc.onCommand?.(e.data);
// The constructor bound the old port; rebind by re-running the constructor's wiring:
proc.port.onmessage = (e) => proc["onCommand"](e.data);
const events = [];
main.port1.onmessage = (e) => events.push(e.data);
const src = new MessageChannel(); // worklet <-> "decoder"
const decoderMsgs = [];
src.port2.onmessage = (e) => decoderMsgs.push(e.data);
const cmd = (c, t) => main.port1.postMessage(c, t);

cmd({ type: "source", port: src.port1 }, [src.port1]);
cmd({ type: "add", id: 1, channels: 1, totalFrames: 1e6, rate: 96000 });
cmd({ type: "add", id: 2, channels: 1, totalFrames: 1e6, rate: 96000, versionOf: 1 });
await tick();

// Serve pulls: give each version chunks of 1000 frames from its current position.
const pos = { 1: 0, 2: 0 }, gens = { 1: 0, 2: 0 };
const sign = { 1: +1, 2: -1 };
function serve() {
  for (const m of decoderMsgs.splice(0)) {
    if (m.type === "seek") { pos[m.id] = m.frame; gens[m.id] = m.gen; continue; }
    if (m.gen !== gens[m.id]) continue;
    const frames = 1000, start = pos[m.id];
    const a = new Float32Array(frames);
    for (let i = 0; i < frames; i++) a[i] = sign[m.id] * (start + i) / 1e6;
    pos[m.id] += frames;
    src.port2.postMessage({ type: "chunk", id: m.id, gen: m.gen, channels: [a], frames, position: start });
  }
}
for (let i = 0; i < 12; i++) { serve(); await tick(); }

const outBuf = () => [[new Float32Array(128), new Float32Array(128)]];
const rendered = [];
const render = (n) => { for (let i = 0; i < n; i++) { const o = outBuf(); proc.process([], o); rendered.push(Float32Array.from(o[0][0])); globalThis.currentFrame += 128; } };
const expect = (cond, msg) => { if (!cond) { console.error("FAIL:", msg); process.exitCode = 1; } else console.log("ok:", msg); };

cmd({ type: "play" }); await tick();
render(10); // 1280 frames of A
const last = rendered.at(-1);
expect(Math.round(last[127] * 1e6) === 1279, `A plays sample index 1279 at frame 1279 (got ${Math.round(last[127] * 1e6)})`);

// Level meter: position events carry the largest |sample| written since the previous one.
await tick();
const peakEv = events.filter((e) => e.type === "position").at(-1);
expect(peakEv && Math.round(peakEv.peak[0] * 1e6) === 1023 && peakEv.peak[1] === peakEv.peak[0], `position event carries the peak of quanta 0..7, both channels (${JSON.stringify(peakEv?.peak)})`);
expect(peakEv && peakEv.truePeak[0] >= peakEv.peak[0] && peakEv.truePeak[0] < peakEv.peak[0] * 1.01, `true peak of a slow ramp is its sample peak (${peakEv?.truePeak[0]})`);

// Switch to B between quanta at frame 1280.
cmd({ type: "switch", id: 2 }); await tick(); serve(); await tick();
const sw = events.find((e) => e.type === "switched");
expect(sw && sw.instant && sw.frame === 1280, `switch reported instant at frame 1280 (${JSON.stringify(sw)})`);
render(1);
const q = rendered.at(-1);
expect(Math.round(q[0] * 1e6) === -1280 && Math.round(q[127] * 1e6) === -1407, `first quantum after switch is B at 1280..1407 (got ${Math.round(q[0] * 1e6)}..${Math.round(q[127] * 1e6)})`);

// Switch back; A must have advanced in lockstep to 1408.
cmd({ type: "switch", id: 1 }); await tick();
render(1);
const q2 = rendered.at(-1);
expect(Math.round(q2[0] * 1e6) === 1408, `A resumes at 1408 after lockstep (got ${Math.round(q2[0] * 1e6)})`);

// Seek both to 500000, serve, and verify both versions land there.
cmd({ type: "seek", frame: 500000 }); await tick(); serve(); await tick(); serve(); await tick();
render(1);
const q3 = rendered.at(-1);
expect(Math.round(q3[0] * 1e6) === 500000, `after seek A plays 500000 (got ${Math.round(q3[0] * 1e6)})`);
cmd({ type: "switch", id: 2 }); await tick();
render(1);
const q4 = rendered.at(-1);
const sw2 = events.filter((e) => e.type === "switched").at(-1);
expect(sw2.instant && Math.round(q4[0] * 1e6) === -500128, `B in lockstep after seek: instant switch, plays 500128 (got ${Math.round(q4[0] * 1e6)}, instant=${sw2.instant})`);

// Starve B (don't serve its pulls), switch to A, run ahead, switch back: B must be seeked, not instant.
render(40); // A keeps playing? No: B is active and has ~9000 buffered. Switch to A first.
cmd({ type: "switch", id: 1 }); await tick();
for (let i = 0; i < 30; i++) { for (const m of decoderMsgs.splice(0)) if (m.id === 1 && m.type === "pull") { decoderMsgs.push(m); } serve(); render(20); await tick(); }
// Now B is far behind. Switch to B.
cmd({ type: "switch", id: 2 }); await tick();
const sw3 = events.filter((e) => e.type === "switched").at(-1);
const seekMsg = decoderMsgs.find((m) => m.type === "seek" && m.id === 2);
expect(sw3 && !sw3.instant && seekMsg && seekMsg.frame === sw3.frame, `lagging version is seeked to the playhead ${sw3?.frame} (instant=${sw3?.instant}, seek=${JSON.stringify(seekMsg)})`);
serve(); await tick();
render(1);
const q5 = rendered.at(-1);
expect(Math.round(q5[0] * 1e6) === -sw3.frame, `B resumes exactly at ${sw3.frame} after catch-up seek (got ${Math.round(q5[0] * 1e6)})`);
// ---- Resampling: a 96 kHz track on a 48 kHz context (what an iPhone gives us) ----
{
  globalThis.sampleRate = 48000;
  const proc2 = new Processor();
  const main2 = new MessageChannel();
  proc2.port = main2.port2; proc2.port.onmessage = (e) => proc2["onCommand"](e.data);
  const events2 = []; main2.port1.onmessage = (e) => events2.push(e.data);
  const src2 = new MessageChannel(); const msgs2 = [];
  src2.port2.onmessage = (e) => msgs2.push(e.data);
  main2.port1.postMessage({ type: "source", port: src2.port1 }, [src2.port1]);
  main2.port1.postMessage({ type: "add", id: 7, channels: 1, totalFrames: 96000, rate: 96000 });
  await tick();
  let pos7 = 0, gen7 = 0;
  const serve2 = () => {
    for (const m of msgs2.splice(0)) {
      if (m.type === "seek") { pos7 = m.frame; gen7 = m.gen; continue; }
      if (m.gen !== gen7) continue;
      const frames = 4096, a = new Float32Array(frames);
      for (let i = 0; i < frames; i++) a[i] = Math.sin(2 * Math.PI * 1000 * (pos7 + i) / 96000) * 0.5;
      pos7 += frames;
      src2.port2.postMessage({ type: "chunk", id: 7, gen: gen7, channels: [a], frames, position: pos7 - frames });
    }
  };
  for (let i = 0; i < 10; i++) { serve2(); await tick(); }
  main2.port1.postMessage({ type: "play" }); await tick();
  const outAll = [];
  for (let q = 0; q < 60; q++) { const o = [[new Float32Array(128), new Float32Array(128)]]; proc2.process([], o); outAll.push(...o[0][0]); if (q % 10 === 9) { serve2(); await tick(); } }
  let maxErr = 0;
  for (let n = 64; n < outAll.length; n++) { const expectV = Math.sin(2 * Math.PI * 1000 * n / 48000) * 0.5; maxErr = Math.max(maxErr, Math.abs(outAll[n] - expectV)); }
  expect(maxErr < 0.005, `96k→48k resampled 1 kHz tone matches the ideal within 0.005 (max error ${maxErr.toExponential(2)})`);
  await tick();
  const posEv = events2.filter((e) => e.type === "position").at(-1);
  // Position events fire every 8 quanta; the latest one is at a multiple of 8·128 output frames = 2048 file frames.
  expect(posEv && posEv.frame % 2048 <= 2 && posEv.frame >= 14336, `position reported in file frames (${posEv?.frame}), a multiple of 2048 near ${60 * 256}`);
}

// ---- Gap reports: a render running late, and the buffer running dry ----
{
  globalThis.sampleRate = 48000;
  globalThis.currentFrame = 0;
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  const proc3 = new Processor();
  const main3 = new MessageChannel();
  proc3.port = main3.port2; proc3.port.onmessage = (e) => proc3["onCommand"](e.data);
  const events3 = []; main3.port1.onmessage = (e) => events3.push(e.data);
  const src3 = new MessageChannel(); const msgs3 = [];
  src3.port2.onmessage = (e) => msgs3.push(e.data);
  main3.port1.postMessage({ type: "source", port: src3.port1 }, [src3.port1]);
  main3.port1.postMessage({ type: "add", id: 9, channels: 1, totalFrames: 1e8, rate: 48000 });
  await tick();
  let pos9 = 0;
  // Answer the outstanding pull with 4800 frames (100 ms).
  const serve3 = () => { const i = msgs3.findIndex((m) => m.type === "pull"); if (i < 0) return; const [pull] = msgs3.splice(i, 1); src3.port2.postMessage({ type: "chunk", id: 9, gen: pull.gen, channels: [new Float32Array(4800).fill(0.25)], frames: 4800, position: pos9 }); pos9 += 4800; };
  const render1 = () => { proc3.process([], [[new Float32Array(128), new Float32Array(128)]]); globalThis.currentFrame += 128; };
  // One render quantum on a device that renders one at a time, `lateBy` ms after it was due.
  const quantum = (lateBy = 0) => { now += (128 * 1000) / 48000 + lateBy; render1(); now -= lateBy; };
  // Keep audio flowing: 25 quanta (3200 frames) per 4800 served.
  const play = async (loops, each = () => { for (let i = 0; i < 25; i++) quantum(); }) => { for (let l = 0; l < loops; l++) { each(); serve3(); await tick(); } };
  const lateEvents = () => events3.filter((e) => e.type === "late");
  serve3(); await tick();
  main3.port1.postMessage({ type: "play" }); await tick();

  await play(120); // 8 s on time: three windows show what is normal here
  await tick();
  expect(lateEvents().length === 0, "nothing is reported while renders run on time");
  await play(1, () => { quantum(10); for (let i = 0; i < 24; i++) quantum(); });
  await play(40);
  await tick();
  expect(lateEvents().length === 0, "a render 10 ms late on a device that is normally punctual is not reported");
  await play(1, () => { quantum(45); for (let i = 0; i < 24; i++) quantum(); });
  await play(40);
  await tick();
  const late = lateEvents();
  expect(late.length === 1 && late[0].ms === 45 && late[0].usualMs === 0, `a render 45 ms late is reported once, with what is usual (${JSON.stringify(late)})`);

  // Stop serving: the buffer (up to 8 s) drains and runs dry, then audio resumes.
  const dryAt = pos9;
  for (let i = 0; i < 1000 && !events3.some((e) => e.type === "position" && e.queuedFrames === 0); i++) { for (let q = 0; q < 8; q++) quantum(); await tick(); }
  for (let i = 0; i < 18; i++) quantum(); // 48 ms more of silence, after up to 16 quanta (43 ms) already dry
  await tick();
  expect(!events3.some((e) => e.type === "dry"), "nothing is reported while the buffer is still dry");
  serve3(); await tick();
  quantum();
  await tick();
  const dry = events3.filter((e) => e.type === "dry");
  expect(dry.length === 1 && dry[0].frame === dryAt && dry[0].ms >= 48 && dry[0].ms <= 96, `a dry spell is reported when audio resumes, with where and for how long (${JSON.stringify(dry)}, ran dry at ${dryAt})`);

  // A different device: 8-quantum bursts, a skipped burst every 12 (a context
  // rate the device doesn't run at), and the audio clock 100 ppm slow, for 10 minutes.
  const period = (11 * 1024) / (12 * 48); // ms between device callbacks, so 11 bursts in 12 average 48 kHz
  const lateBefore = lateEvents().length;
  let lateAdapted = -1;
  for (let c = 0; c < Math.round(600_000 / period); c++) {
    if (c % 12 !== 11) for (let q = 0; q < 8; q++) render1();
    now += period * 1.0001;
    if (c % 400 === 399) { serve3(); await tick(); }
    if (lateAdapted < 0 && c * period > 8000) { await tick(); lateAdapted = lateEvents().length; }
  }
  await tick();
  expect(lateAdapted - lateBefore <= 2, `a device with a different render pattern is misreported for at most two windows while it is learned (${lateAdapted - lateBefore})`);
  expect(lateEvents().length === lateAdapted, `once learned, bursts, skipped bursts and clock drift over 10 minutes report nothing (${lateEvents().length - lateAdapted})`);
  Date.now = realNow;
}

// ---- True peak: fs/4 sine sampled 45° off its crests has samples at 0.707 and a waveform peak of 1.0 ----
{
  globalThis.sampleRate = 48000;
  const p4 = new Processor();
  const main4 = new MessageChannel();
  p4.port = main4.port2; p4.port.onmessage = (e) => p4["onCommand"](e.data);
  const events4 = []; main4.port1.onmessage = (e) => events4.push(e.data);
  const src4 = new MessageChannel();
  main4.port1.postMessage({ type: "source", port: src4.port1 }, [src4.port1]);
  main4.port1.postMessage({ type: "add", id: 11, channels: 1, totalFrames: 48000, rate: 48000 });
  await tick();
  const a = new Float32Array(8192);
  for (let i = 0; i < a.length; i++) a[i] = Math.sin(Math.PI / 2 * i + Math.PI / 4);
  src4.port2.postMessage({ type: "chunk", id: 11, gen: 0, channels: [a], frames: a.length, position: 0 });
  await tick();
  main4.port1.postMessage({ type: "play" }); await tick();
  for (let q = 0; q < 16; q++) p4.process([], [[new Float32Array(128), new Float32Array(128)]]);
  await tick();
  const ev = events4.filter((e) => e.type === "position").at(-1);
  expect(ev && Math.abs(ev.peak[0] - Math.SQRT1_2) < 1e-6, `sample peak of the fs/4 sine is 0.707 (${ev?.peak[0]})`);
  expect(ev && Math.abs(ev.truePeak[0] - 1) < 0.03 && ev.truePeak[1] === ev.truePeak[0], `its true peak is 1.0 within 0.25 dB (${ev?.truePeak[0]})`);
}

console.log(process.exitCode ? "WORKLET TEST FAILED" : "worklet A/B, resampling and gap report tests passed");
process.exit(process.exitCode ?? 0);
