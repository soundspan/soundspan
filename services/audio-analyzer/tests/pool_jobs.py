"""Jobs that real pool processes run in the crash and timeout tests.

A spawned process imports this module by name, so the jobs cannot live in a test module.
"""

from __future__ import annotations

import os
import signal
import time
from typing import Any

CRASH = "crash.flac"
LATE_CRASH = "late-crash.flac"
STUCK = "stuck.flac"
STUCK_SECONDS = 120
BROKEN = "broken.flac"
SLOW = "slow.flac"


def analyze(track: tuple[str, str]) -> tuple[str, str, dict[str, Any]]:
    """Return features, or stop or block the process as the file name asks."""
    track_id, file_path = track
    if file_path == CRASH:
        os._exit(1)
    if file_path == LATE_CRASH:
        time.sleep(1)
        os._exit(1)
    if file_path == SLOW:
        time.sleep(2)
    if file_path == BROKEN:
        raise ValueError("bad audio")
    if file_path == STUCK:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        time.sleep(STUCK_SECONDS)
    return track_id, file_path, {"bpm": 120.0}


def start_process() -> None:
    """Start without models."""


def fail_to_start() -> None:
    """Stop the process before it can take a song, like a failed model load."""
    os._exit(1)


def hang_at_start() -> None:
    """Never become ready, like a model load from stalled storage."""
    time.sleep(STUCK_SECONDS)


def is_ready() -> bool:
    """Answer the check that a process started."""
    return True
