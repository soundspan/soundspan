"""Detect downloaded audio that lost part of its content on the way."""

from __future__ import annotations

import subprocess
from pathlib import Path

# Providers round to whole seconds, and a missing stream segment is about 4 seconds.
SHORTFALL_TOLERANCE_SECONDS = 2.0
_DECODE_TIMEOUT_SECONDS = 120
# ffmpeg exits with the low byte of its error code: AVERROR_INVALIDDATA (183) for a file that
# it cannot parse, AVERROR_EOF (187) for one that ends in its header, and EINVAL (234) for one
# without an audio stream. It exits with 69 when most of the audio does not decode.
_DAMAGED_EXIT_CODES = frozenset({69, 183, 187, 234})


class IncompleteAudioError(Exception):
    """The audio does not decode, or decodes to much less than its known duration."""


class UncheckedAudioError(IncompleteAudioError):
    """The check itself failed, which says nothing about the audio."""


def require_complete_audio(
    path: Path,
    expected_seconds: int | None,
    tolerance_seconds: float = SHORTFALL_TOLERANCE_SECONDS,
) -> None:
    """Raise unless the audio decodes to about the duration that the provider reported."""
    exit_code, decoded_seconds = _decode(path)
    too_short = (
        decoded_seconds is not None
        and expected_seconds is not None
        and decoded_seconds < expected_seconds - tolerance_seconds
    )
    if exit_code != 0:
        # Other exit codes can also mean a missing permission or a codec that ffmpeg does not
        # have. Audio from before the failure is no proof of damage, unless it is too short.
        damaged = exit_code in _DAMAGED_EXIT_CODES and (decoded_seconds is None or too_short)
        failure = IncompleteAudioError if damaged else UncheckedAudioError
        raise failure(f"Audio decoder failed with exit code {exit_code}")
    if decoded_seconds is None:
        raise IncompleteAudioError("Downloaded audio could not be decoded")
    if too_short:
        raise IncompleteAudioError(
            f"Downloaded audio has {decoded_seconds:.1f} of {expected_seconds} seconds"
        )


def _decode(path: Path) -> tuple[int, float | None]:
    """Return ffmpeg's exit code and the decoded time.

    It counts the samples, because container durations hide missing segments.
    """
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
        raise UncheckedAudioError("Downloaded audio could not be checked") from error
    return result.returncode, _last_progress_seconds(result.stdout.decode(errors="replace"))


def _last_progress_seconds(progress: str) -> float | None:
    """Read the final position from ffmpeg's key=value progress report."""
    positions = [
        line.partition("=")[2] for line in progress.splitlines() if line.startswith("out_time_us=")
    ]
    if not positions or not positions[-1].isdecimal() or int(positions[-1]) == 0:
        return None
    return int(positions[-1]) / 1_000_000
