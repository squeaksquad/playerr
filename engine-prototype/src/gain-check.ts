// Renders random 24-bit-valued samples through a GainNode offline and
// compares output to input bit for bit. Proves the gain stage at exactly
// 1.0 is transparent, and (as a control) that −6 dB is not.

export interface GainCheckResult {
  frames: number;
  unityExact: boolean;
  unityMismatches: number;
  halfMismatches: number;
}

async function render(input: Float32Array<ArrayBuffer>, gain: number, sampleRate: number): Promise<Float32Array> {
  const ctx = new OfflineAudioContext({ numberOfChannels: 1, length: input.length, sampleRate });
  const buf = ctx.createBuffer(1, input.length, sampleRate);
  buf.copyToChannel(input, 0);
  const src = new AudioBufferSourceNode(ctx, { buffer: buf });
  const g = new GainNode(ctx, { gain });
  src.connect(g).connect(ctx.destination);
  src.start(0);
  const out = await ctx.startRendering();
  return out.getChannelData(0);
}

export async function checkGainStage(sampleRate = 96000): Promise<GainCheckResult> {
  const frames = 96000;
  const input = new Float32Array(new ArrayBuffer(frames * 4));
  const scale = 2 ** 23;
  for (let i = 0; i < frames; i++) input[i] = Math.floor(Math.random() * 2 ** 24 - scale) / scale; // exact 24-bit values
  const unity = await render(input, 1, sampleRate);
  const half = await render(input, 10 ** (-6 / 20), sampleRate);
  let unityMismatches = 0, halfMismatches = 0;
  for (let i = 0; i < frames; i++) {
    if (unity[i] !== input[i]) unityMismatches++;
    if (half[i] !== input[i]) halfMismatches++;
  }
  return { frames, unityExact: unityMismatches === 0, unityMismatches, halfMismatches };
}
