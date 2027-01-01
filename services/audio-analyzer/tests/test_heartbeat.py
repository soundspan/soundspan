"""The health check reads a heartbeat file that the analyzer main loop writes."""

from __future__ import annotations

import json
import subprocess
import sys
import time
from pathlib import Path
from types import ModuleType

import heartbeat
import pytest
from conftest import ANALYZER_DIR, FakeDatabaseConnection, FakeRedis


def _check(path: Path) -> subprocess.CompletedProcess[str]:
    """Run the health check as the container runtime does."""
    return subprocess.run(  # noqa: S603 -- runs this repository's own script
        [sys.executable, str(ANALYZER_DIR / "heartbeat.py"), str(path)],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )


def _write(path: Path, age: float, limit: float) -> None:
    path.write_text(json.dumps({"at": time.monotonic() - age, "limit": limit}))


def test_check_passes_after_a_fresh_heartbeat(tmp_path: Path) -> None:
    path = tmp_path / "heartbeat"
    heartbeat.write_heartbeat(60, str(path))

    result = _check(path)

    assert result.returncode == 0, result.stdout
    assert [entry.name for entry in tmp_path.iterdir()] == ["heartbeat"]


@pytest.mark.parametrize(("age", "expected"), [(1100, 0), (1300, 1), (-60, 1)])
def test_check_compares_the_age_with_the_limit(tmp_path: Path, age: float, expected: int) -> None:
    """A negative age comes from a heartbeat before a restart of the host."""
    path = tmp_path / "heartbeat"
    _write(path, age, 1200)

    assert _check(path).returncode == expected


@pytest.mark.parametrize("content", [None, "", "{}", "[]", '{"at": "x", "limit": 5}'])
def test_check_fails_without_a_readable_heartbeat(tmp_path: Path, content: str | None) -> None:
    path = tmp_path / "heartbeat"
    if content is not None:
        path.write_text(content)

    result = _check(path)

    assert result.returncode == 1
    assert "Traceback" not in result.stderr


def test_limit_is_above_each_step_that_can_block_the_main_loop(
    loaded_analyzer: ModuleType,
) -> None:
    assert (
        min(
            loaded_analyzer.HEARTBEAT_LIMIT_SECONDS - step
            for step in (
                loaded_analyzer.BATCH_ANALYSIS_TIMEOUT_SECONDS,
                loaded_analyzer.LOUDNESS_MEASURE_TIMEOUT_SECONDS,
                loaded_analyzer.REDIS_SOCKET_TIMEOUT,
            )
        )
        >= 300
    )


def test_an_unwritable_heartbeat_does_not_stop_the_analyzer(
    loaded_analyzer: ModuleType, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(heartbeat, "HEARTBEAT_PATH", str(tmp_path / "missing" / "heartbeat"))
    worker = object.__new__(loaded_analyzer.AnalysisWorker)

    worker._beat()


def test_a_batch_has_a_heartbeat_between_normal_and_loudness_songs(
    loaded_analyzer: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Both steps can use their full time limit."""
    jobs = [{"trackId": "a", "filePath": "a"}, {"trackId": "b", "loudnessOnly": True}]
    queue = [json.dumps(job) for job in jobs]
    worker = object.__new__(loaded_analyzer.AnalysisWorker)
    worker.db = worker.loudness_backfill_bookkeeping = None
    worker.redis = FakeRedis()
    worker.redis.brpop = lambda _queue, timeout: (b"queue", queue.pop(0))
    worker.redis.lpop = lambda _queue: queue.pop(0) if queue else None
    steps: list[str] = []
    monkeypatch.setattr(worker, "_beat", lambda: steps.append("beat"), raising=False)
    monkeypatch.setattr(
        worker, "_process_tracks_parallel", lambda _tracks: steps.append("normal"), raising=False
    )
    monkeypatch.setattr(
        loaded_analyzer,
        "process_loudness_backfill_jobs",
        lambda *_args, **_options: steps.append("loudness"),
    )

    worker.process_batch_parallel()

    assert steps == ["normal", "beat", "loudness"]


def test_loudness_jobs_keep_the_heartbeat_fresh(
    loaded_analyzer: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Each finished loudness job counts, because a large batch can outlast the limit."""
    jobs = [json.dumps({"trackId": name, "filePath": name, "loudnessOnly": True}) for name in "abc"]
    worker = object.__new__(loaded_analyzer.AnalysisWorker)
    worker.db = FakeDatabaseConnection([[], [], []])
    worker.redis = FakeRedis()
    worker.redis.brpop = lambda _queue, timeout: (b"queue", jobs.pop(0))
    worker.redis.lpop = lambda _queue: jobs.pop(0) if jobs else None
    worker.loudness_backfill_bookkeeping = loaded_analyzer.RedisLoudnessBackfillBookkeeping.__new__(
        loaded_analyzer.RedisLoudnessBackfillBookkeeping
    )
    worker.loudness_backfill_bookkeeping.redis = worker.redis
    beats: list[float] = []
    monkeypatch.setattr(worker, "_beat", lambda: beats.append(time.monotonic()), raising=False)

    worker.process_batch_parallel()

    assert len(worker.redis.queue_pipeline.deletes) == 3
    assert len(beats) >= 3
