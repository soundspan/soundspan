"""Own one sidecar download queue from submission through shutdown."""

import asyncio
import threading
from collections.abc import Callable, Coroutine
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from typing import Any

from fastapi import HTTPException
from ytmusic_runtime import JsonObject, log

TERMINAL_DOWNLOAD_STATUSES = ("completed", "failed", "cancelled")
_Work = Callable[[], Coroutine[Any, Any, None]]


def request_cancel(job: JsonObject) -> None:
    """Signal the worker and immediately retire jobs that have not started."""
    if job["status"] in TERMINAL_DOWNLOAD_STATUSES:
        return
    job["cancel_requested"] = True
    if job["status"] == "queued":
        job["status"] = "cancelled"


def _fail(job: JsonObject) -> None:
    """Keep provider exceptions out of job results and logs."""
    if job["status"] not in TERMINAL_DOWNLOAD_STATUSES:
        job["status"] = "failed"
        job["error"] = "Download worker failed"
    log.error("YouTube download worker failed")


class DownloadTasks:
    """Supervise downloads on the application event loop and a dedicated pool."""

    def __init__(self, executor: ThreadPoolExecutor) -> None:
        self._executor = executor
        self._tasks: set[asyncio.Task[None]] = set()
        self._stopping = threading.Event()

    def cancelled(self, job: JsonObject) -> bool:
        """Check process shutdown and individual cancellation from either thread."""
        return self._stopping.is_set() or bool(job.get("cancel_requested"))

    def ensure_open(self) -> None:
        """Reject new work before registering any jobs during shutdown."""
        if self._stopping.is_set():
            raise HTTPException(status_code=503, detail="YouTube downloads are shutting down")

    def start(self, job: JsonObject, work: _Work) -> None:
        """Retain a task and observe its final state even if it never starts."""
        self.ensure_open()
        pending = self._run(job, work)
        try:
            task = asyncio.create_task(pending)
        except RuntimeError:
            pending.close()
            _fail(job)
            raise HTTPException(status_code=503, detail="Download worker unavailable") from None
        self._tasks.add(task)
        task.add_done_callback(partial(self._finish, job))

    async def _run(self, job: JsonObject, work: _Work) -> None:
        if self.cancelled(job):
            request_cancel(job)
            return
        await work()

    def _finish(
        self,
        job: JsonObject,
        task: asyncio.Task[None],
    ) -> None:
        self._tasks.discard(task)
        if not task.cancelled() and task.exception() is not None:
            _fail(job)
        elif task.cancelled() or self.cancelled(job):
            request_cancel(job)
            if job["status"] not in TERMINAL_DOWNLOAD_STATUSES:
                job["status"] = "cancelled"

    def close(self) -> None:
        """Close admission, signal active jobs and cancel unstarted thread work."""
        if self._stopping.is_set():
            return
        # A worker can resume from ready metadata before the next event-loop
        # callback. Publish synchronously before retiring either worker pool.
        self._stopping.set()
        self._executor.shutdown(wait=False, cancel_futures=True)

    async def drain(self, seconds: float) -> None:
        """Allow cooperative cleanup, then cancel and observe the async wrappers."""
        if not self._tasks:
            return
        try:
            async with asyncio.timeout(seconds):
                await asyncio.gather(*self._tasks, return_exceptions=True)
        except TimeoutError:
            # Blocking yt-dlp calls can continue until their next cancellation check.
            log.warning("YouTube download drain exceeded %.1f seconds", seconds)
