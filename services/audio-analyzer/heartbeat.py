"""Write and check the heartbeat file of the analyzer main loop.

The container health check runs this file as a script. It uses only the standard library
and no configuration, because the heartbeat itself names the longest allowed age.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import time

# The process pool already needs a writable /dev/shm, also on a read-only root file system.
_HEARTBEAT_DIR = "/dev/shm" if os.path.isdir("/dev/shm") else tempfile.gettempdir()  # noqa: S108
HEARTBEAT_PATH = os.path.join(_HEARTBEAT_DIR, "soundspan-audio-analyzer-heartbeat")
# Time for the database, Redis and pool restarts around the longest step.
HEARTBEAT_MARGIN_SECONDS = 300


def heartbeat_limit(*step_timeouts: float) -> float:
    """Return the allowed age for steps that each end with a new heartbeat."""
    return max(step_timeouts) + HEARTBEAT_MARGIN_SECONDS


def write_heartbeat(limit_seconds: float, path: str | None = None) -> None:
    """Record that the main loop is alive and how long its next step can take."""
    target = path or HEARTBEAT_PATH
    partial = f"{target}.tmp"
    with open(partial, "w", encoding="utf-8") as file:
        # The monotonic clock is the same for all processes of one host and never jumps.
        json.dump({"at": time.monotonic(), "limit": limit_seconds}, file)
    os.replace(partial, target)


def check_heartbeat(path: str | None = None) -> tuple[bool, str]:
    """Return whether the main loop is alive, and the reason."""
    try:
        with open(path or HEARTBEAT_PATH, encoding="utf-8") as file:
            content = json.load(file)
        age = time.monotonic() - float(content["at"])
        limit = float(content["limit"])
    except (OSError, ValueError, KeyError, TypeError) as error:
        return False, f"No readable analyzer heartbeat: {type(error).__name__}"
    # A negative age comes from a heartbeat that is older than the last host restart.
    return 0 <= age <= limit, f"Analyzer heartbeat is {age:.0f}s old (limit {limit:.0f}s)"


def main() -> int:
    """Report the heartbeat state as an exit code."""
    healthy, message = check_heartbeat(sys.argv[1] if len(sys.argv) > 1 else None)
    sys.stdout.write(f"{message}\n")
    return 0 if healthy else 1


if __name__ == "__main__":
    sys.exit(main())
