// Message contracts between main thread, decoder worker and worklet.
import type { SavedVersion } from "./audio-cache.ts";
import type { TrackSource } from "./sources.ts";

export interface StreamInfo {
  sampleRate: number;
  channels: number;
  bitDepth: number;
  totalSamples: number; // frames; 0 if unknown
  md5: string; // hex, 32 chars; all zeros if the encoder didn't write one
  minBlockSize: number;
  maxBlockSize: number;
}

// main -> worker. Each output (one AudioContext + worklet) has its own port;
// a track's session posts chunks to the port of the output it was opened for.
export type WorkerCommand =
  | { type: "attach"; portId: number; port: MessagePort }
  | { type: "detach"; portId: number }
  | { type: "open"; id: number; source: TrackSource; portId: number }
  | { type: "close"; id: number }
  | SaveCommand;

// Saving audio on this device (saver.ts). `key` names a share link by a hash of its token.
export interface SaveTarget extends SavedVersion { url: string; headers: Record<string, string> }
export type SaveCommand =
  | { type: "save-share"; key: string; path: string; manifest: unknown; versions: SaveTarget[] } // a link was opened, reaching these versions
  | { type: "save-forget"; key: string } // the link stopped working: revoked, expired or gone
  | { type: "save-want"; key: string; versionIds: string[] } // save these while listening, in order; empty for none
  | { type: "save-keep"; key: string; keep: boolean } // keep every version of the link, or stop keeping them
  | { type: "save-off" }; // saving while listening was switched off: delete what it saved
export interface SaveStatus { type: "save-status"; key: string; kept: boolean; savedBytes: number; totalBytes: number; saving: boolean; full: boolean }

// worker -> main
export type WorkerEvent =
  | { type: "info"; id: number; info: StreamInfo; seekPoints: number }
  | { type: "progress"; id: number; framesDecoded: number }
  | { type: "seeked"; id: number; gen: number; target: number; pointSample: number | null; byteOffset: number | null; skipped: number; /** false once the stream has jumped: no MD5 check at the end */ sequential: boolean }
  | { type: "done"; id: number; framesDecoded: number; md5Computed: string | null; md5Match: boolean | null; md5Note: string }
  | { type: "error"; id: number; message: string }
  | { type: "log"; id: number; message: string }
  | SaveStatus;

// worker -> worklet (over the dedicated MessagePort). `gen` tags the seek
// generation so the worklet can drop chunks decoded before a seek.
export type ChunkMessage =
  | { type: "chunk"; id: number; gen: number; channels: Float32Array[]; frames: number; position: number }
  | { type: "end"; id: number; gen: number };

// worklet -> worker (same port). The worklet owns seek generations; because
// pulls and seeks share one ordered port, a pull can never outrun its seek.
export type PortMessage =
  | { type: "pull"; id: number; gen: number }
  | { type: "seek"; id: number; frame: number; gen: number };

// main -> worklet (node.port)
export type WorkletCommand =
  | { type: "add"; id: number; channels: number; totalFrames: number; rate: number; versionOf?: number }
  | { type: "source"; port: MessagePort }
  | { type: "seek"; frame: number } // applies to every version in the current slot
  | { type: "switch"; id: number } // make this version audible at the current sample
  | { type: "loop"; track: boolean } // restart the current slot when it ends instead of advancing
  | { type: "play" }
  | { type: "pause" }
  | { type: "next" }
  | { type: "goto"; slots: number } // skip this many slots forward inside this worklet's list
  | { type: "clear" };

// worklet -> main (node.port)
export type WorkletEvent =
  // `peak` is the largest |sample| the worklet wrote to left and right since the previous position event (before the gain node);
  // `truePeak` also counts the 4x-interpolated points between samples, so it can exceed 1.0 where no sample does.
  | { type: "position"; id: number | null; frame: number; queuedFrames: number; underruns: number; playing: boolean; peak: [number, number]; truePeak: [number, number] }
  | { type: "trackStart"; id: number; atQuantumFrame: number; contextFrame: number }
  | { type: "trackEnd"; id: number; frames: number; reason: "end" | "skip" }
  | { type: "seekApplied"; id: number; gen: number; frame: number; firstChunkPosition: number }
  | { type: "switched"; fromId: number; toId: number; frame: number; atQuantumFrame: number; instant: boolean }
  | { type: "looped"; id: number; frames: number }
  // The active version had no audio mid-play for `ms` (audio arrived too slowly); `frame` is where the playhead waited.
  | { type: "dry"; id: number; frame: number; ms: number }
  // A render ran `ms` behind the output clock at `frame` (usually within `usualMs`), which WebKit plays as silence however much is buffered.
  | { type: "late"; id: number; frame: number; ms: number; usualMs: number; queuedFrames: number }
  | { type: "playlistEnd" }
  | { type: "log"; message: string };
