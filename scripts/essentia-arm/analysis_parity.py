#!/usr/bin/env python3
"""Analyze a set of songs with the soundspan analyzer and compare two result files.

``analyze`` runs the real ``AudioAnalyzer`` with the installed Essentia wheel.
``compare`` reports how far apart the results of two wheels or machines are.
"""

from __future__ import annotations

import argparse
import json
import logging
import math
import multiprocessing
import platform
import sys
import time
from pathlib import Path
from typing import Any

AUDIO_SUFFIXES = {".wav", ".flac", ".mp3", ".ogg", ".aac"}
MIN_AUDIO_BYTES = 50_000
FILE_TIMEOUT_SECONDS = 300
LABEL_FIELDS = ("analysisMode", "key", "keyScale", "beatsCount", "moodTags", "fingerprint")
NUMBER_FIELDS = (
    "bpm",
    "keyStrength",
    "energy",
    "loudness",
    "loudnessLufs",
    "truePeakDb",
    "dynamicRange",
    "danceability",
    "valence",
    "arousal",
    "instrumentalness",
    "acousticness",
    "speechiness",
    "moodHappy",
    "moodSad",
    "moodRelaxed",
    "moodAggressive",
    "moodParty",
    "moodAcoustic",
    "moodElectronic",
    "danceabilityMl",
)

_analyzer: Any = None
_warnings: list[str] = []


class WarningCollector(logging.Handler):
    """Keep analyzer warnings, because the analyzer replaces failed values with defaults."""

    def emit(self, record: logging.LogRecord) -> None:
        """Store one warning without its file path."""
        _warnings.append(record.getMessage().split(": ")[0].split(" for /")[0])


def find_songs(roots: list[Path], limit: int | None) -> list[Path]:
    """List audio files in a stable order and leave out placeholder files."""
    songs = {
        path
        for root in roots
        for path in ([root] if root.is_file() else root.rglob("*"))
        if path.suffix.lower() in AUDIO_SUFFIXES and path.stat().st_size >= MIN_AUDIO_BYTES
    }
    return sorted(songs, key=lambda path: path.name)[:limit]


def analyze_song(path: str) -> tuple[str, dict[str, Any], float]:
    """Analyze one song and create the analyzer on first use in this process."""
    global _analyzer
    if _analyzer is None:
        from analyzer import AudioAnalyzer

        logging.getLogger("audio-analyzer").addHandler(WarningCollector(logging.WARNING))
        _analyzer = AudioAnalyzer()
        if _warnings:
            raise RuntimeError(f"The analyzer did not load cleanly: {_warnings}")
    _warnings.clear()
    started = time.monotonic()
    result = _analyzer.analyze(path)
    result["_warnings"] = list(_warnings)
    return Path(path).name, result, time.monotonic() - started


def analyze_all(songs: list[Path], workers: int, reuse: bool) -> list[tuple[str, dict, float]]:
    """Analyze songs in this process (workers=0) or in a spawned pool.

    Essentia draws tie-break noise from the process-wide ``rand()``. A new process
    for each song gives a fixed starting state. ``reuse`` keeps the process, as the
    production worker pool does, so the noise state differs for each song.
    """
    paths = [str(song) for song in songs]
    if workers == 0:
        return [analyze_song(path) for path in paths]
    context = multiprocessing.get_context("spawn")
    with context.Pool(workers, maxtasksperchild=None if reuse else 1) as pool:
        pending = [pool.apply_async(analyze_song, (path,)) for path in paths]
        return [job.get(timeout=FILE_TIMEOUT_SECONDS) for job in pending]


def run_analyze(args: argparse.Namespace) -> int:
    """Write the analysis of every song to one JSON file."""
    songs = find_songs(args.audio, args.limit)
    if not songs:
        print("No songs found.", file=sys.stderr)
        return 1
    if args.reverse:
        songs.reverse()
    rows = analyze_all(songs, args.workers, args.reuse_process)
    report = {
        "label": args.label,
        "machine": platform.machine(),
        "songs": {name: result for name, result, _ in rows},
        "seconds": {name: round(seconds, 2) for name, _, seconds in rows},
    }
    args.output.write_text(json.dumps(report, indent=1, sort_keys=True))
    failed = [name for name, result in report["songs"].items() if result["bpm"] is None]
    modes = [result["analysisMode"] for result in report["songs"].values()]
    print(f"{args.label}: {len(rows)} songs, {modes.count('enhanced')} enhanced, {failed=}")
    print(f"{args.label}: analyzer time {sum(report['seconds'].values()):.0f}s")
    # The comparison lists the songs that the analyzer rejects.
    return 0 if "enhanced" in modes else 1


def label_value(result: dict, field: str) -> Any:
    """Read a label field. Mood tags have no fixed order, so sort them."""
    value = result.get(field)
    return sorted(value) if isinstance(value, list) else value


def is_number(value: Any) -> bool:
    """Tell if a value is a usable measurement."""
    return isinstance(value, int | float) and math.isfinite(value)


def compare_numbers(field: str, base: dict, other: dict) -> str:
    """Describe the spread of one numeric field and count one-sided values."""
    gaps, one_sided = [], []
    for name in base:
        left, right = base[name].get(field), other[name].get(field)
        if is_number(left) and is_number(right):
            gaps.append((abs(left - right), name))
        elif is_number(left) or is_number(right) or left is not None or right is not None:
            one_sided.append(name)
    worst, song = max(gaps, default=(0.0, ""))
    mean = sum(gap for gap, _ in gaps) / len(gaps) if gaps else 0.0
    changed = sum(1 for gap, _ in gaps if gap > 0)
    cells = (field, f"{mean:.4f}", f"{worst:.4f}", song if worst else "")
    return f"| {' | '.join(cells)} | {changed}/{len(gaps)} | {len(one_sided)} |"


def run_compare(args: argparse.Namespace) -> int:
    """Print the differences between two result files as Markdown."""
    base_report, other_report = (json.loads(path.read_text()) for path in (args.base, args.other))
    base, other = base_report["songs"], other_report["songs"]
    print(f"\n## {base_report['label']} vs {other_report['label']}\n")
    if base.keys() != other.keys():
        print(f"Song lists differ: {sorted(base.keys() ^ other.keys())}")
        return 1
    print(
        "| Field | Mean gap | Largest gap | Song | Songs changed | Missing or not finite |\n"
        "| --- | --- | --- | --- | --- | --- |"
    )
    for field in NUMBER_FIELDS:
        print(compare_numbers(field, base, other))
    failed = [name for name in base if base[name]["bpm"] is None or other[name]["bpm"] is None]
    print(f"\nSongs without a result on either side: {len(failed)}/{len(base)} {failed}\n")
    for field in (*LABEL_FIELDS, "_error", "_warnings"):
        changed = [n for n in base if label_value(base[n], field) != label_value(other[n], field)]
        print(f"- {field}: {len(changed)}/{len(base)} songs differ")
        if field == "fingerprint":
            continue
        for name in changed:
            print(
                f"  - {name}: {label_value(base[name], field)} -> {label_value(other[name], field)}"
            )
    return 0


def main() -> int:
    """Parse the command line and run one command."""
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(required=True)
    analyze = commands.add_parser("analyze")
    analyze.add_argument("audio", nargs="+", type=Path)
    analyze.add_argument("--output", type=Path, required=True)
    analyze.add_argument("--label", required=True)
    analyze.add_argument("--workers", type=int, default=4)
    analyze.add_argument("--limit", type=int)
    analyze.add_argument("--reverse", action="store_true")
    analyze.add_argument("--reuse-process", action="store_true")
    analyze.set_defaults(run=run_analyze)
    compare = commands.add_parser("compare")
    compare.add_argument("base", type=Path)
    compare.add_argument("other", type=Path)
    compare.set_defaults(run=run_compare)
    args = parser.parse_args()
    return args.run(args)


if __name__ == "__main__":
    sys.exit(main())
