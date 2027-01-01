"""Stop analyzer process pools in bounded time, and analyze songs one at a time."""

from __future__ import annotations

import time
from collections.abc import Callable, Iterable
from concurrent.futures import Future, ProcessPoolExecutor
from concurrent.futures import wait as wait_for_futures
from concurrent.futures.process import BrokenProcessPool
from multiprocessing.connection import wait as wait_for_exit
from multiprocessing.process import BaseProcess
from typing import Any, NamedTuple

from services.common.logging_utils import configure_service_logger

logger = configure_service_logger("audio-analyzer").getChild("ProcessPool")

Track = tuple[str, str]
AnalysisResult = tuple[str, str, dict[str, Any]]

SIGNAL_WAIT_SECONDS = 5.0
# Other workers take over claims after 15 minutes.
CLAIM_RENEWAL_SECONDS = 60.0
CRASH_ERROR = "The analyzer process stopped while it analyzed this song"


def _still_running(processes: list[BaseProcess], timeout_seconds: float) -> list[BaseProcess]:
    """Wait for the processes together and return the ones that did not exit in time."""
    deadline = time.monotonic() + timeout_seconds
    while processes:
        remaining = max(0.0, deadline - time.monotonic())
        exited = wait_for_exit([process.sentinel for process in processes], remaining)
        processes = [process for process in processes if process.sentinel not in exited]
        if not exited:
            break
    return processes


def stop_pool(executor: ProcessPoolExecutor, grace_seconds: float = 0) -> None:
    """Stop a pool: let it finish for the grace time, then terminate, then kill."""
    # shutdown() forgets the processes, so keep them first.
    running: list[BaseProcess] = list((executor._processes or {}).values())
    if grace_seconds > 0 and not executor._broken:
        executor.shutdown(wait=False, cancel_futures=True)
        running = _still_running(running, grace_seconds)
    for stop in (BaseProcess.terminate, BaseProcess.kill):
        for process in running:
            stop(process)
        running = _still_running(running, SIGNAL_WAIT_SECONDS)
    if running:
        logger.error("%s analyzer process(es) did not stop after a kill", len(running))
        return
    # After a crash, the pool holds its shutdown lock until each process is gone, also
    # with wait=False. So this call must come after the processes stopped.
    executor.shutdown(wait=False, cancel_futures=True)


def raise_if_crashed(futures: Iterable[Future[AnalysisResult]]) -> None:
    """Raise BrokenProcessPool when a process died, also if the batch has not seen it yet."""
    for future in futures:
        if future.done() and not future.cancelled():
            error = future.exception()
            if isinstance(error, BrokenProcessPool):
                raise error


class SoloAnalysis(NamedTuple):
    """Analyze songs alone in a process, so that a crash names the song that caused it."""

    start_pool: Callable[[], ProcessPoolExecutor]
    check_process: Callable[[], bool]
    may_continue: Callable[[], bool]
    beat: Callable[[], None]
    renew_claims: Callable[[list[Track]], list[Track]]
    release: Callable[[list[Track]], None]
    analyze: Callable[[Track], AnalysisResult]
    save: Callable[[Future[AnalysisResult]], tuple[str, int, int, int]]
    fail: Callable[[str, str], None]
    timeout_seconds: float

    def run(self, tracks: list[Track], counts: dict[str, int]) -> None:
        """Analyze claimed songs in order. Release the rest when analysis must pause.

        The claims stay with this worker. If the songs went back to the queue first, a
        second worker could take them as a batch again and crash in the same way.

        Raises BrokenProcessPool when a process cannot start, because no song caused that.
        """
        waiting = tracks
        executor: ProcessPoolExecutor | None = None
        try:
            while waiting and self.may_continue():
                # The claims must not look abandoned while a process starts or a song runs.
                waiting = self.renew_claims(waiting)
                if not waiting:
                    return
                executor = self._usable_pool(executor, waiting)
                self.beat()
                waiting = self.renew_claims(waiting)
                if not waiting:
                    return
                track = waiting[0]
                # A refused song did not run. It stays in the waiting list.
                future = executor.submit(self.analyze, track)
                in_time = self._wait(future, waiting)
                waiting = waiting[1:]
                if in_time and self._record(future, track, counts):
                    continue
                stop_pool(executor)
                executor = None
                if not in_time:
                    self._fail(track, f"Analysis timed out after {self.timeout_seconds}s", counts)
        finally:
            try:
                self.release(waiting)
            finally:
                if executor is not None:
                    stop_pool(executor)

    def _wait(self, future: Future[Any], claimed: list[Track]) -> bool:
        """Keep the claims fresh until the result arrives. Return False after the time limit."""
        deadline = time.monotonic() + self.timeout_seconds
        while not future.done():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            wait_for_futures([future], timeout=min(remaining, CLAIM_RENEWAL_SECONDS))
            if not future.done():
                self.renew_claims(claimed)
        return True

    def _usable_pool(
        self, executor: ProcessPoolExecutor | None, waiting: list[Track]
    ) -> ProcessPoolExecutor:
        """Return a pool whose process is ready, and replace a broken one once."""
        if executor is not None:
            if self._is_ready(executor, waiting):
                return executor
            stop_pool(executor)
        executor = self.start_pool()
        ready = False
        try:
            ready = self._is_ready(executor, waiting)
        finally:
            if not ready:
                stop_pool(executor)
        if not ready:
            raise BrokenProcessPool("An analyzer process could not start")
        return executor

    def _is_ready(self, executor: ProcessPoolExecutor, waiting: list[Track]) -> bool:
        """Return whether the process loaded its models and accepts work."""
        self.beat()
        try:
            future = executor.submit(self.check_process)
            return self._wait(future, waiting) and future.result()
        except BrokenProcessPool:
            return False

    def _record(self, future: Future[AnalysisResult], track: Track, counts: dict[str, int]) -> bool:
        """Record a finished song and return whether the process is still usable."""
        error = future.exception()
        if error is not None:
            crashed = isinstance(error, BrokenProcessPool)
            self._fail(track, CRASH_ERROR if crashed else f"Analysis error: {error}", counts)
            return not crashed
        _, completed, failed, permanent = self.save(future)
        counts["completed"] += completed
        counts["failed"] += failed
        counts["permanent_failed"] += permanent
        return True

    def _fail(self, track: Track, error: str, counts: dict[str, int]) -> None:
        """Charge one song with a failed attempt."""
        track_id, file_path = track
        logger.error("%s: %s", error, file_path)
        self.fail(track_id, error)
        counts["failed"] += 1
