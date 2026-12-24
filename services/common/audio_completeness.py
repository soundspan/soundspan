"""Detect downloaded audio that lost part of its content on the way."""

from __future__ import annotations

import subprocess
from pathlib import Path

# Providers round to whole seconds, and a missing stream segment is about 4 seconds.
SHORTFALL_TOLERANCE_SECONDS = 2.0
_DECODE_TIMEOUT_SECONDS = 120


class IncompleteAudioError(Exception):
    """The audio does not decode, or decodes to much less than its known duration."""


def require_complete_audio(
    path: Path,
    expected_seconds: int | None,
    tolerance_seconds: float = SHORTFALL_TOLERANCE_SECONDS,
) -> None:
    """Raise unless the audio decodes to about the duration that the provider reported."""
    decoded_seconds = _decoded_seconds(path)
    if decoded_seconds is None:
        raise IncompleteAudioError("Downloaded audio could not be decoded")
    if expected_seconds is None:
        return
    if decoded_seconds < expected_seconds - tolerance_seconds:
        raise IncompleteAudioError(
            f"Downloaded audio has {decoded_seconds:.1f} of {expected_seconds} seconds"
        )


def _decoded_seconds(path: Path) -> float | None:
    """Count the decoded samples, because container durations hide missing segments."""
    command = [
        "ffmpeg",
        "-nostdin",
        *("-loglevel", "quiet"),
        *("-i", str(path)),
        *("-map", "0:a:0"),
        # Number the samples again, so a gap in the timestamps adds no time.
        *("-af", "asetpts=N/SR/TB"),
        *("-progress", "pipe:1"),
        *("-f", "null", "-"),
    ]
    try:
        result = subprocess.run(  # noqa: S603 -- argv is built from code-owned ffmpeg options
            command,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=_DECODE_TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise IncompleteAudioError("Downloaded audio could not be checked") from error
    if result.returncode != 0:
        # The progress printed before a failure says nothing about the rest.
        raise IncompleteAudioError(f"Audio decoder failed with exit code {result.returncode}")
    return _last_progress_seconds(result.stdout.decode(errors="replace"))


def _last_progress_seconds(progress: str) -> float | None:
    """Read the final position from ffmpeg's key=value progress report."""
    positions = [
        line.partition("=")[2] for line in progress.splitlines() if line.startswith("out_time_us=")
    ]
    if not positions or not positions[-1].isdecimal() or int(positions[-1]) == 0:
        return None
    return int(positions[-1]) / 1_000_000
