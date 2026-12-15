#!/usr/bin/env python3
"""
Playerr ingest: analyze, encode, verify, upload and register audio.

Per input file (WAV, AIFF or FLAC; MP3 and M4A are first decoded to WAV, see decode_to_wav):
  1. probe     ffprobe: sample rate, bit depth, channels, duration in samples
  2. measure   ffmpeg ebur128: integrated LUFS, loudness range, true peak, sample peak
  3. encode    flac -8 (lossless); FLAC inputs are used as-is
  4. verify    FLAC's STREAMINFO MD5 must equal the MD5 of the source PCM
  5. upload    FLAC + untouched original to R2, through the Worker's multipart API
  6. register  POST album / track / version to the Worker

Only the standard library plus ffmpeg, ffprobe, flac and metaflac on PATH.

Usage:
  playerr_ingest.py --album "Title" [--artist "Name"] [--label "v2"] [--notes "..."] FILES...
  playerr_ingest.py --dry-run FILES...          analyze only, print JSON, no network
  playerr_ingest.py --backfill-peaks            compute waveform peaks for versions that have none

Environment (or flags):
  PLAYERR_API    e.g. http://localhost:8787      (--api)
  PLAYERR_TOKEN  the Worker's INGEST_TOKEN       (--token)
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from array import array
from dataclasses import asdict, dataclass
from pathlib import Path

PART_BYTES = 48 * 1024 * 1024  # under the Worker's 64 MiB per-part cap
AUDIO_EXTS = {".wav", ".wave", ".aif", ".aiff", ".flac", ".mp3", ".m4a"}
# Decoded to a WAV before anything else; the WAV is then this upload's source.
DECODE_EXTS = {".mp3", ".m4a"}


# ---------------------------------------------------------------- helpers

def die(msg: str, code: int = 1) -> None:
    """Abort. In the CLI this ends the process; in the container the SystemExit carries the message."""
    print(f"error: {msg}", file=sys.stderr)
    raise SystemExit(msg)


def run(cmd: list[str], **kw) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, check=True, capture_output=True, text=True, **kw)


def need_tools() -> None:
    missing = [t for t in ("ffmpeg", "ffprobe", "flac", "metaflac") if shutil.which(t) is None]
    if missing:
        die(f"missing tools on PATH: {', '.join(missing)} (brew install ffmpeg flac)")


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# A last word like "BDMaster2", "Mix3" or "JDMix12" numbers the bounce; the player numbers versions
# itself (v1, v2), so the title drops that number and the next bounce of the song finds the same track.
# Keep in step with stripBounceNumber in worker/src/api.ts.
BOUNCE_NUMBER = re.compile(r"(?i)((?<![a-z0-9])[a-z]*(?:mix|master|mstr))\d+\s*$")  # "_" or a space before it


def strip_bounce_number(title: str) -> str:
    """'Typical JDMix5 BDMaster1' -> 'Typical JDMix5 BDMaster'; only the last word's number goes."""
    return BOUNCE_NUMBER.sub(r"\1", title.strip())


def title_from_filename(path: Path) -> tuple[str, int | None]:
    """'03 - Song Name_BDMaster2.wav' -> ('Song Name BDMaster', 3); 'Song Name.wav' -> ('Song Name', None)."""
    stem = path.stem.replace("_", " ")  # bounce names often use underscores; titles read better with spaces
    m = re.match(r"^\s*(\d{1,3})\s*[-. ]+\s*(.+)$", stem)
    if m:
        return strip_bounce_number(m.group(2)), int(m.group(1))
    return strip_bounce_number(stem), None


# ---------------------------------------------------------------- analysis

@dataclass
class Probe:
    sample_rate: int
    bit_depth: int
    channels: int
    duration_samples: int
    codec: str
    sample_fmt: str


def probe(path: Path) -> Probe:
    out = run(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_streams", "-of", "json", str(path)]).stdout
    st = json.loads(out)["streams"][0]
    sample_fmt = st.get("sample_fmt", "")
    if "flt" in sample_fmt or "dbl" in sample_fmt:
        die(f"{path.name}: {sample_fmt} (floating point) is not supported; bounce to 24-bit fixed")
    bits = int(st.get("bits_per_raw_sample") or st.get("bits_per_sample") or 0)
    if bits == 0:
        bits = {"s16": 16, "s32": 32, "s16p": 16, "s32p": 32}.get(sample_fmt, 0)
    if bits not in (16, 24):
        die(f"{path.name}: {bits}-bit is not supported (16 or 24 only)")
    rate = int(st["sample_rate"])
    # duration_ts is in stream time-base units; for PCM/FLAC that is samples.
    dur = int(st.get("duration_ts") or round(float(st["duration"]) * rate))
    return Probe(rate, bits, int(st["channels"]), dur, st.get("codec_name", ""), sample_fmt)


@dataclass
class Loudness:
    integrated_lufs: float | None
    loudness_range: float | None
    true_peak_dbtp: float | None
    sample_peak_dbfs: float | None


def measure(path: Path) -> Loudness:
    # ebur128 prints its summary on stderr at the end of the run.
    p = subprocess.run(
        ["ffmpeg", "-nostats", "-hide_banner", "-i", str(path), "-af", "ebur128=peak=true+sample:framelog=quiet", "-f", "null", "-"],
        capture_output=True, text=True,
    )
    if p.returncode != 0:
        die(f"{path.name}: ffmpeg ebur128 failed:\n{p.stderr[-2000:]}")
    text = p.stderr
    summary = text[text.rfind("Summary:"):]

    def grab(section: str, key: str) -> float | None:
        sec = summary[summary.find(section):]
        m = re.search(rf"{re.escape(key)}:\s*(-?[\d.]+|-inf)\s*(LUFS|LU|dBFS)", sec)
        if not m:
            return None
        return None if m.group(1) == "-inf" else float(m.group(1))

    return Loudness(
        integrated_lufs=grab("Integrated loudness", "I"),
        loudness_range=grab("Loudness range", "LRA"),
        true_peak_dbtp=grab("True peak", "Peak"),
        sample_peak_dbfs=grab("Sample peak", "Peak"),
    )


# ---------------------------------------------------------------- encode + verify

def decode_to_wav(src: Path, workdir: Path) -> Path:
    """MP3 or M4A -> WAV at the file's own rate, no dither, no gain: the WAV is the source from here on.

    ALAC (lossless M4A) decodes to integer PCM at its own bit depth, exactly. MP3 and AAC decode
    to floating point; that is written as 24-bit (rounded, not dithered; anything past full scale
    clips), so the FLAC is a bit-exact copy of that 24-bit decode, not of a lossless master.
    """
    out = run(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_streams", "-of", "json", str(src)]).stdout
    streams = json.loads(out).get("streams") or []
    if not streams:
        die(f"{src.name}: no audio stream")
    st = streams[0]
    if st.get("codec_name") == "alac":
        bits = int(st.get("bits_per_raw_sample") or 0)
        if bits not in (16, 24):
            die(f"{src.name}: {bits}-bit ALAC is not supported (16 or 24 only)")
    else:
        bits = 24
    wav = workdir / (src.stem + ".wav")
    if wav.exists():
        die(f"{src.name}: {wav.name} is in the way")
    run(["ffmpeg", "-v", "error", "-i", str(src), "-map", "0:a:0", "-map_metadata", "-1", "-c:a", f"pcm_s{bits}le", str(wav)])
    print(f"    decoded {st.get('codec_name')} to {bits}-bit WAV")
    return wav


def encode_flac(src: Path, bits: int, workdir: Path) -> Path:
    if src.suffix.lower() == ".flac":
        run(["flac", "-t", "--silent", str(src)])  # decode-test: verifies the embedded MD5
        return src
    out = workdir / (src.stem + ".flac")
    run(["flac", "-8", "--silent", "--force", "--no-keep-foreign-metadata", "-o", str(out), str(src)])
    return out


def flac_md5(path: Path) -> str:
    return run(["metaflac", "--show-md5sum", str(path)]).stdout.strip()


def source_pcm_md5(src: Path, bits: int) -> str:
    """MD5 of the source's interleaved little-endian integer PCM, exactly what FLAC stores."""
    fmt = f"s{bits}le"
    p = subprocess.Popen(["ffmpeg", "-v", "error", "-i", str(src), "-f", fmt, "-"], stdout=subprocess.PIPE)
    h = hashlib.md5()
    assert p.stdout is not None
    for chunk in iter(lambda: p.stdout.read(1 << 20), b""):
        h.update(chunk)
    if p.wait() != 0:
        die(f"{src.name}: ffmpeg raw decode failed")
    return h.hexdigest()


PEAK_COUNT = 1024  # must match the Worker's PEAK_COUNT


def compute_peaks(path: Path, channels: int, total_frames: int) -> str:
    """Waveform overview: PEAK_COUNT slices of the file, each the max |sample| over
    every channel in that slice, scaled to 0-255 (linear), base64. Display only;
    16-bit precision is plenty, so ffmpeg decodes to s16."""
    edges = [i * total_frames // PEAK_COUNT for i in range(PEAK_COUNT + 1)]
    peaks = [0] * PEAK_COUNT
    p = subprocess.Popen(["ffmpeg", "-v", "error", "-i", str(path), "-f", "s16le", "-acodec", "pcm_s16le", "-"], stdout=subprocess.PIPE)
    assert p.stdout is not None
    frame_bytes = 2 * channels
    chunk_bytes = (1 << 20) // frame_bytes * frame_bytes
    frame, b, rest = 0, 0, b""
    while True:
        data = p.stdout.read(chunk_bytes)
        if not data:
            break
        data = rest + data
        usable = len(data) // frame_bytes * frame_bytes
        rest = data[usable:]
        samples = array("h")
        samples.frombytes(data[:usable])
        if sys.byteorder == "big":
            samples.byteswap()
        n = usable // frame_bytes
        pos = frame
        while pos < frame + n and b < PEAK_COUNT:
            end = min(edges[b + 1], frame + n)
            if end > pos:
                sl = samples[(pos - frame) * channels:(end - frame) * channels]
                peaks[b] = max(peaks[b], max(sl), -min(sl))
                pos = end
            if pos >= edges[b + 1]:
                b += 1
        frame += n
    if p.wait() != 0:
        die(f"{path.name}: ffmpeg decode for peaks failed")
    out = bytes(min(255, -(-v * 255 // 32768)) for v in peaks)
    return base64.b64encode(out).decode()


# ---------------------------------------------------------------- API client

class Api:
    def __init__(self, base: str, token: str):
        self.base = base.rstrip("/")
        self.token = token

    def _req(self, method: str, path: str, body: bytes | None = None, headers: dict | None = None):
        # Cloudflare's browser-integrity check rejects Python's default user agent (error 1010).
        h = {"authorization": f"Bearer {self.token}", "user-agent": "playerr-ingest/1.0", **(headers or {})}
        req = urllib.request.Request(self.base + path, data=body, method=method, headers=h)
        try:
            with urllib.request.urlopen(req) as r:
                data = r.read()
                return r.status, (json.loads(data) if data else None)
        except urllib.error.HTTPError as e:
            data = e.read()
            try:
                return e.code, json.loads(data)
            except Exception:
                return e.code, {"error": data.decode(errors="replace")}

    def json(self, method: str, path: str, obj: dict):
        status, data = self._req(method, path, json.dumps(obj).encode(), {"content-type": "application/json"})
        if status >= 300:
            die(f"{method} {path} -> {status}: {data}")
        return data

    def exists(self, key: str) -> bool:
        status, _ = self._req("HEAD", f"/api/objects/{key}")
        return status == 200

    def upload(self, key: str, path: Path, content_type: str) -> None:
        if self.exists(key):
            print(f"    already in bucket: {key}")
            return
        size = path.stat().st_size
        created = self.json("POST", "/api/uploads", {"key": key, "contentType": content_type})
        upload_id = created["uploadId"]
        parts = []
        with path.open("rb") as f:
            n = 1
            while True:
                chunk = f.read(PART_BYTES)
                if not chunk:
                    break
                status, data = self._req(
                    "PUT", f"/api/uploads/part?key={key}&uploadId={upload_id}&part={n}", chunk,
                    {"content-type": "application/octet-stream", "content-length": str(len(chunk))},
                )
                if status >= 300:
                    self.json("POST", "/api/uploads/abort", {"key": key, "uploadId": upload_id})
                    die(f"upload part {n} of {key} failed: {status} {data}")
                parts.append({"partNumber": data["partNumber"], "etag": data["etag"]})
                done = min(n * PART_BYTES, size)
                print(f"    uploaded {done / 1e6:8.1f} / {size / 1e6:.1f} MB  {key}", end="\r", flush=True)
                n += 1
        result = self.json("POST", "/api/uploads/complete", {"key": key, "uploadId": upload_id, "parts": parts})
        print(f"    uploaded {size / 1e6:8.1f} MB -> {key} ({result['size']} bytes)      ")
        if result["size"] != size:
            die(f"bucket reports {result['size']} bytes for {key}, expected {size}")


# ---------------------------------------------------------------- main

@dataclass
class Prepared:
    src: Path
    title: str
    position: int | None
    probe: Probe
    loudness: Loudness
    flac_path: Path
    flac_bytes: int
    flac_key: str
    original_key: str
    original_sha256: str
    pcm_md5: str
    peaks: str


def prepare(src: Path, workdir: Path) -> Prepared:
    if src.suffix.lower() in DECODE_EXTS:
        src = decode_to_wav(src, workdir)
    title, position = title_from_filename(src)
    print(f"  {src.name}")
    pr = probe(src)
    print(f"    {pr.sample_rate} Hz / {pr.bit_depth}-bit / {pr.channels} ch / {pr.duration_samples} samples ({pr.duration_samples / pr.sample_rate:.2f} s)")
    ld = measure(src)
    print(f"    I {ld.integrated_lufs} LUFS · LRA {ld.loudness_range} LU · TP {ld.true_peak_dbtp} dBTP · SP {ld.sample_peak_dbfs} dBFS")
    flac_path = encode_flac(src, pr.bit_depth, workdir)
    md5_flac = flac_md5(flac_path)
    md5_src = source_pcm_md5(src, pr.bit_depth)
    if md5_flac != md5_src:
        die(f"{src.name}: FLAC PCM MD5 {md5_flac} != source PCM MD5 {md5_src}; refusing to ingest")
    print(f"    lossless verified: PCM MD5 {md5_flac}")
    peaks = compute_peaks(src, pr.channels, pr.duration_samples)
    orig_sha = sha256_of(src)
    flac_sha = orig_sha if flac_path == src else sha256_of(flac_path)
    return Prepared(
        src=src, title=title, position=position, probe=pr, loudness=ld,
        flac_path=flac_path, flac_bytes=flac_path.stat().st_size,
        flac_key=f"audio/{flac_sha}.flac",
        original_key=f"originals/{orig_sha}{src.suffix.lower()}",
        original_sha256=orig_sha, pcm_md5=md5_flac, peaks=peaks,
    )


def version_payload(p: Prepared, label: str | None, notes: str | None) -> dict:
    return {
        "label": label, "notes": notes,
        "flac_key": p.flac_key, "flac_bytes": p.flac_bytes,
        "original_key": p.original_key, "original_filename": p.src.name,
        "original_bytes": p.src.stat().st_size, "original_sha256": p.original_sha256,
        **asdict(p.probe) | {"codec": None, "sample_fmt": None},
        **asdict(p.loudness),
        "pcm_md5": p.pcm_md5,
        "peaks": p.peaks,
    }


def backfill_peaks(api: Api) -> None:
    """Compute peaks for every version that has none, from its FLAC on the Worker."""
    status, albums = api._req("GET", "/api/albums")
    if status != 200:
        die(f"GET /api/albums -> {status}: {albums}")
    todo = []
    for a in albums:
        status, detail = api._req("GET", f"/api/albums/{a['id']}")
        if status != 200:
            die(f"GET /api/albums/{a['id']} -> {status}: {detail}")
        todo += [(a["title"], t["title"], v) for t in detail["tracks"] for v in t["versions"] if not v.get("peaks")]
    print(f"{len(todo)} version(s) without peaks")
    with tempfile.TemporaryDirectory(prefix="playerr-peaks-") as tmp:
        for album_title, track_title, v in todo:
            print(f"  {album_title} / {track_title} v{v['version_number']}")
            dest = Path(tmp) / f"{v['id']}.flac"
            req = urllib.request.Request(f"{api.base}/api/audio/{v['id']}", headers={"authorization": f"Bearer {api.token}", "user-agent": "playerr-ingest/1.0"})
            with urllib.request.urlopen(req) as r, open(dest, "wb") as f:
                shutil.copyfileobj(r, f, 1 << 20)
            peaks = compute_peaks(dest, v["channels"], v["duration_samples"])
            api.json("PUT", f"/api/versions/{v['id']}/peaks", {"peaks": peaks})
            dest.unlink()
    print("done")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("files", nargs="*", type=Path)
    ap.add_argument("--album", help="album title (required unless --dry-run)")
    ap.add_argument("--artist")
    ap.add_argument("--label", help="version label, e.g. 'v2 vocal up'")
    ap.add_argument("--notes")
    ap.add_argument("--api", default=os.environ.get("PLAYERR_API", "http://localhost:8787"))
    ap.add_argument("--token", default=os.environ.get("PLAYERR_TOKEN"))
    ap.add_argument("--dry-run", action="store_true", help="analyze and encode only; print JSON; no upload")
    ap.add_argument("--backfill-peaks", action="store_true", help="compute waveform peaks for versions already on the Worker that have none")
    args = ap.parse_args()

    need_tools()
    if args.backfill_peaks:
        if not args.token:
            die("--token or PLAYERR_TOKEN is required")
        backfill_peaks(Api(args.api, args.token))
        return
    files = [f for f in args.files if f.suffix.lower() in AUDIO_EXTS]
    if not files:
        die("no WAV/AIFF/FLAC files given")
    for f in files:
        if not f.is_file():
            die(f"not a file: {f}")
    if not args.dry_run and not args.album:
        die("--album is required (or use --dry-run)")
    if not args.dry_run and not args.token:
        die("--token or PLAYERR_TOKEN is required")

    with tempfile.TemporaryDirectory(prefix="playerr-ingest-") as tmp:
        workdir = Path(tmp)
        print("analyzing")
        prepared = [prepare(f, workdir) for f in files]

        if args.dry_run:
            out = [{"file": str(p.src), "title": p.title, "position": p.position, **version_payload(p, args.label, args.notes)} for p in prepared]
            for o in out:
                o.pop("codec", None); o.pop("sample_fmt", None)
            print(json.dumps(out, indent=2))
            return

        api = Api(args.api, args.token)
        print("uploading")
        for p in prepared:
            ctype = {".wav": "audio/wav", ".wave": "audio/wav", ".aif": "audio/aiff", ".aiff": "audio/aiff", ".flac": "audio/flac"}[p.src.suffix.lower()]
            api.upload(p.flac_key, p.flac_path, "audio/flac")
            api.upload(p.original_key, p.src, ctype)

        print("registering")
        album = api.json("POST", "/api/albums", {"title": args.album, "artist": args.artist})
        print(f"  album {album['title']!r} → {album['id']} (slug {album['slug']})")
        for p in prepared:
            body = {"title": p.title}
            if p.position is not None:
                body["position"] = p.position
            track = api.json("POST", f"/api/albums/{album['id']}/tracks", body)
            payload = version_payload(p, args.label, args.notes)
            payload.pop("codec", None); payload.pop("sample_fmt", None)
            v = api.json("POST", f"/api/tracks/{track['id']}/versions", payload)
            print(f"  track {track['position']:>2} {track['title']!r} → version {v['version_number']} ({v['id']})")
        print("done")


if __name__ == "__main__":
    main()
