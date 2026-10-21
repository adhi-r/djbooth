# /// script
# requires-python = ">=3.11"
# dependencies = ["shazamio"]
# ///
"""Identify the tracks in a DJ set by audio recognition and print a timestamped setlist.

Usage: uv run .amp/tools/setlist.py <set URL or audio file> [--step 30] [--work DIR]

Samples a 12 s clip every --step seconds, one request every --pace seconds (Shazam throttles the
orb after ~150 quick requests; it backs off and resumes on its own), then bisects each change between neighbouring samples to tighten start times. Every result is
saved in DIR/samples.jsonl, so rerunning the same command resumes. Writes DIR/setlist.txt and
DIR/tracklist.json (djbooth `--agent-result-json` format).
"""

import argparse
import asyncio
import hashlib
import json
import subprocess
import sys
import time
from pathlib import Path

from shazamio import Shazam

CLIP = 12


def log(message: str) -> None:
    print(f"[setlist] {message}", file=sys.stderr, flush=True)


def stamp(seconds: float) -> str:
    s = int(seconds)
    return f"{s // 3600}:{s % 3600 // 60:02d}:{s % 60:02d}" if s >= 3600 else f"{s // 60:02d}:{s % 60:02d}"


def fetch_audio(source: str, work: Path) -> tuple[Path, dict]:
    if Path(source).exists():
        return Path(source), {}
    info_path = work / "info.json"
    existing = [p for p in work.glob("set.*") if p.suffix not in (".part", ".json", ".ytdl")]
    if not existing:
        log("downloading set audio")
        subprocess.run(
            ["yt-dlp", "-q", "-f", "bestaudio", "--write-info-json", "-o", str(work / "set.%(ext)s"), source],
            check=True,
        )
        existing = [p for p in work.glob("set.*") if p.suffix not in (".part", ".json", ".ytdl")]
    raw = work / "set.info.json"
    if raw.exists() and not info_path.exists():
        info = json.loads(raw.read_text())
        info_path.write_text(json.dumps({k: info.get(k) for k in ("title", "uploader", "webpage_url", "duration")}))
    return existing[0], json.loads(info_path.read_text()) if info_path.exists() else {}


def duration_of(audio: Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(audio)],
        capture_output=True, text=True, check=True,
    )
    return float(out.stdout.strip())


class Recognizer:
    def __init__(self, audio: Path, work: Path, pace: float):
        self.pace = pace
        self.audio, self.clips, self.store = audio, work / "clips", work / "samples.jsonl"
        self.clips.mkdir(exist_ok=True)
        self.samples: dict[int, dict] = {}
        if self.store.exists():
            for line in self.store.read_text().splitlines():
                row = json.loads(line)
                self.samples[row["t"]] = row
        self.shazam = Shazam()

    async def at(self, t: int) -> dict:
        if t in self.samples:
            return self.samples[t]
        clip = self.clips / f"{t}.mp3"
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-ss", str(t), "-t", str(CLIP), "-i", str(self.audio), "-ac", "1", "-ar", "44100", str(clip)],
            check=True,
        )
        backoff = 15
        while True:
            try:
                result = await asyncio.wait_for(self.shazam.recognize(str(clip)), 20)
                break
            except Exception as error:  # timeouts and HTTP errors mean throttling; wait it out
                log(f"recognizer busy at {stamp(t)} ({type(error).__name__}); retrying in {backoff}s")
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 300)
        row: dict = {"t": t}
        track = result.get("track")
        if track:
            meta = {m.get("title"): m.get("text") for s in track.get("sections", []) for m in s.get("metadata", []) or []}
            row.update(
                key=track.get("key"), artist=track.get("subtitle"), title=track.get("title"),
                album=meta.get("Album"), label=meta.get("Label"), released=meta.get("Released"),
            )
        self.samples[t] = row
        with self.store.open("a") as handle:
            handle.write(json.dumps(row) + "\n")
        await asyncio.sleep(self.pace)  # bursts get the orb throttled; a steady pace avoids it
        return row


def ordered(samples: dict[int, dict]) -> list[dict]:
    return [samples[t] for t in sorted(samples)]


def segments(rows: list[dict]) -> list[dict]:
    """Collapse samples into tracks. A track is confirmed only by two or more consecutive matching
    samples; one-off matches (common in blends, edits, and medleys) become uncertain "maybe" hints
    on an ID row instead of being reported as played."""
    runs: list[dict] = []
    for row in rows:
        key = row.get("key")
        if runs and runs[-1]["key"] == key:
            runs[-1]["count"] += 1
            continue
        runs.append({"key": key, "start": row["t"], "count": 1, "row": row})
    out: list[dict] = []
    for run in runs:
        if run["key"] and run["count"] >= 2:
            if out and out[-1]["key"] == run["key"]:
                continue  # same track resumed after a brief blend
            out.append({**run, "maybe": []})
            continue
        if not (out and out[-1]["key"] is None):
            out.append({"key": None, "start": run["start"], "row": run["row"], "maybe": []})
        if run["key"]:
            label = f"{run['row']['artist']} – {run['row']['title']}"
            if label not in out[-1]["maybe"]:
                out[-1]["maybe"].append(label)
    return out


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("source")
    parser.add_argument("--step", type=int, default=30)
    parser.add_argument("--work")
    parser.add_argument("--pace", type=float, default=3, help="seconds between requests")
    parser.add_argument("--refine", type=int, default=2, help="bisection passes per transition")
    args = parser.parse_args()
    work = Path(args.work or f"/tmp/setlist-{hashlib.sha1(args.source.encode()).hexdigest()[:10]}")
    work.mkdir(parents=True, exist_ok=True)
    audio, info = fetch_audio(args.source, work)
    duration = info.get("duration") or duration_of(audio)
    rec = Recognizer(audio, work, args.pace)

    grid = list(range(args.step // 2, int(duration) - CLIP, args.step))
    for i, t in enumerate(grid, 1):
        await rec.at(t)
        if i % 10 == 0 or i == len(grid):
            log(f"scan {i}/{len(grid)}")

    gap = args.step
    for round_ in range(args.refine):
        gap //= 2
        rows = ordered(rec.samples)
        mids = [
            (a["t"] + b["t"]) // 2
            for a, b in zip(rows, rows[1:])
            if a.get("key") != b.get("key") and b["t"] - a["t"] > gap
        ]
        for i, t in enumerate(mids, 1):
            await rec.at(t)
        log(f"refine {round_ + 1}/{args.refine}: checked {len(mids)} transitions")

    tracks = segments(ordered(rec.samples))
    lines, rows = [], []
    for order, seg in enumerate(tracks, 1):
        r = seg["row"]
        name = f"{r['artist']} – {r['title']}" if seg["key"] else "ID"
        if seg["maybe"]:
            name += f"  (maybe: {' / '.join(seg['maybe'][:4])})"
        lines.append(f"{stamp(seg['start'])}  {name}")
        row = {"order": order, "startSeconds": seg["start"], "timestamp": stamp(seg["start"])}
        if seg["key"]:
            row.update({k: v for k, v in {"artist": r["artist"], "title": r["title"], "album": r.get("album"),
                                          "label": r.get("label"), "releaseDate": r.get("released")}.items() if v})
        else:
            row.update(isId=True, title="ID")
        rows.append(row)

    resolution = max(args.step >> args.refine, 1)
    (work / "setlist.txt").write_text("\n".join(lines) + "\n")
    (work / "tracklist.json").write_text(json.dumps({
        "source": args.source, "provider": "agent",
        **({"title": info["title"]} if info.get("title") else {}),
        **({"uploader": info["uploader"]} if info.get("uploader") else {}),
        "durationSeconds": int(duration),
        "complete": all(not r.get("isId") for r in rows),
        "tracks": rows,
        "warnings": [f"Identified by audio recognition sampled every {args.step}s; start times are accurate to about ±{resolution}s."],
    }, indent=2))
    print("\n".join(lines))
    log(f"done: {len(rows)} tracks; files in {work}")


if __name__ == "__main__":
    asyncio.run(main())
