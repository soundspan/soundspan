"""Crash and timeout recovery with real analyzer processes."""

from __future__ import annotations

import multiprocessing
import time
from collections.abc import Callable, Iterator
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from types import ModuleType
from typing import Any

import pool_jobs
import process_pool
import pytest
from process_pool import stop_pool

MAX_RETRIES = 3
Track = tuple[str, str]


class SongStore:
    """Hold the song states that PostgreSQL and the Redis queue hold in production."""

    def __init__(self, tracks: list[Track]) -> None:
        self.tracks = dict(tracks)
        self.status = dict.fromkeys(self.tracks, "pending")
        self.retries = dict.fromkeys(self.tracks, 0)
        self.errors: dict[str, str] = {}
        self.queue: list[Track] = []

    def claim(self, tracks: list[Track]) -> list[Track]:
        """Claim the pending songs."""
        claimed = [track for track in tracks if self.status[track[0]] == "pending"]
        self._set(claimed, "processing")
        return claimed

    def held(self, tracks: list[Track]) -> list[Track]:
        """Return the songs whose claim is still valid."""
        return [track for track in tracks if self.status[track[0]] == "processing"]

    def requeue(self, tracks: list[Track], _reason: str) -> None:
        """Release claimed songs without a retry cost and offer them to every analyzer."""
        released = self.held(tracks)
        self._set(released, "pending")
        self.queue += released

    def save(self, track_id: str, _file_path: str, _features: dict[str, Any]) -> bool:
        """Complete one song."""
        self.status[track_id] = "completed"
        return True

    def fail(self, track_id: str, error: str, permanent: bool = False) -> None:
        """Fail one song and count the attempt."""
        self.status[track_id] = "failed"
        self.retries[track_id] += 1
        self.errors[track_id] = error

    def retry_failed(self) -> None:
        """Return the failed songs that still have attempts left."""
        for track_id, status in self.status.items():
            if status == "failed" and self.retries[track_id] < MAX_RETRIES:
                self.status[track_id] = "pending"

    def _set(self, tracks: list[Track], status: str) -> None:
        for track_id, _ in tracks:
            self.status[track_id] = status


BuildWorker = Callable[[SongStore], Any]


@pytest.fixture
def build_worker(
    loaded_analyzer: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> Iterator[BuildWorker]:
    """Build workers with real process pools, and remove each process after the test."""
    monkeypatch.setattr(loaded_analyzer, "_analyze_track_in_process", pool_jobs.analyze)
    monkeypatch.setattr(loaded_analyzer, "_init_worker_process", pool_jobs.start_process)
    monkeypatch.setattr(loaded_analyzer, "_pool_health_check", pool_jobs.is_ready)
    monkeypatch.setattr(loaded_analyzer, "NUM_WORKERS", 2)

    def build(store: SongStore) -> Any:
        worker = object.__new__(loaded_analyzer.AnalysisWorker)
        worker.executor = None
        worker.pool_active = False
        worker.running = True
        worker.is_paused = False
        worker.pubsub = None
        worker._claim_tracks_for_processing = store.claim
        worker._renew_claims = store.held
        worker._requeue_tracks_for_retry = store.requeue
        worker._save_results = store.save
        worker._save_failed = store.fail
        return worker

    yield build
    for process in multiprocessing.active_children():
        process.kill()
        process.join(10)


def _run_batch(worker: Any, store: SongStore) -> None:
    """Claim and analyze every pending song as one batch."""
    worker._process_claimed_tracks_parallel(store.claim(list(store.tracks.items())))


def _wait_until_no_process_is_left() -> bool:
    """Return whether all pool processes are gone within ten seconds."""
    deadline = time.monotonic() + 10
    while multiprocessing.active_children() and time.monotonic() < deadline:
        time.sleep(0.05)
    return not multiprocessing.active_children()


def test_a_crash_costs_only_the_song_that_was_running(build_worker: BuildWorker) -> None:
    store = SongStore([("a", "a.flac"), ("bad", pool_jobs.CRASH), ("b", "b.flac"), ("c", "c.flac")])

    _run_batch(build_worker(store), store)

    assert store.status == {"a": "completed", "bad": "failed", "b": "completed", "c": "completed"}
    assert store.retries == {"a": 0, "bad": 1, "b": 0, "c": 0}
    assert "stopped" in store.errors["bad"]
    assert store.queue == [], "a second analyzer could take the songs as a batch again"


def test_a_song_that_always_crashes_ends_as_failed(build_worker: BuildWorker) -> None:
    store = SongStore([("bad", pool_jobs.CRASH), ("a", "a.flac")])
    worker = build_worker(store)

    for _ in range(MAX_RETRIES + 2):
        _run_batch(worker, store)
        store.retry_failed()

    assert store.status == {"bad": "failed", "a": "completed"}
    assert store.retries == {"bad": MAX_RETRIES, "a": 0}


def test_two_crashing_songs_in_one_batch_each_pay_once(build_worker: BuildWorker) -> None:
    store = SongStore([("bad", pool_jobs.CRASH), ("a", "a.flac"), ("worse", pool_jobs.CRASH)])

    _run_batch(build_worker(store), store)

    assert store.status == {"bad": "failed", "a": "completed", "worse": "failed"}
    assert store.retries == {"bad": 1, "a": 0, "worse": 1}


def test_an_ordinary_error_after_a_crash_costs_only_its_own_song(build_worker: BuildWorker) -> None:
    store = SongStore([("bad", pool_jobs.CRASH), ("broken", pool_jobs.BROKEN), ("a", "a.flac")])

    _run_batch(build_worker(store), store)

    assert store.status == {"bad": "failed", "broken": "failed", "a": "completed"}
    assert store.retries == {"bad": 1, "broken": 1, "a": 0}
    assert "bad audio" in store.errors["broken"]


def test_a_crash_at_the_time_limit_costs_only_the_song_that_was_running(
    build_worker: BuildWorker, loaded_analyzer: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A slow save can pass the time limit before the batch sees the crash."""
    monkeypatch.setattr(loaded_analyzer, "BATCH_ANALYSIS_TIMEOUT_SECONDS", 4)
    store = SongStore(
        [
            ("a", "a.flac"),
            ("bad", pool_jobs.LATE_CRASH),
            ("running", pool_jobs.SLOW),
            ("waiting", pool_jobs.SLOW),
        ]
    )
    worker = build_worker(store)
    saves: list[str] = []

    def save_slowly_once(track_id: str, file_path: str, features: dict[str, Any]) -> bool:
        if not saves:
            time.sleep(5)
        saves.append(track_id)
        return store.save(track_id, file_path, features)

    worker._save_results = save_slowly_once

    _run_batch(worker, store)

    assert store.retries == {"a": 0, "bad": 1, "running": 0, "waiting": 0}
    assert store.status.pop("bad") == "failed"
    assert set(store.status.values()) == {"completed"}


def test_a_healthy_batch_uses_one_pool_and_no_retries(build_worker: BuildWorker) -> None:
    store = SongStore([(name, f"{name}.flac") for name in "abcd"])
    worker = build_worker(store)

    _run_batch(worker, store)

    assert set(store.status.values()) == {"completed"}
    assert set(store.retries.values()) == {0}
    assert worker.pool_active is True
    worker._shutdown_pool()
    assert _wait_until_no_process_is_left()


def test_a_pool_that_died_while_idle_costs_no_song_a_retry(build_worker: BuildWorker) -> None:
    store = SongStore([("a", "a.flac"), ("b", "b.flac")])
    worker = build_worker(store)
    worker._ensure_pool()
    with pytest.raises(BrokenProcessPool):
        worker.executor.submit(pool_jobs.analyze, ("idle", pool_jobs.CRASH)).result(timeout=30)

    _run_batch(worker, store)

    assert store.status == {"a": "completed", "b": "completed"}
    assert store.retries == {"a": 0, "b": 0}


def test_a_hanging_process_is_removed_when_the_database_fails(
    build_worker: BuildWorker, loaded_analyzer: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(process_pool, "CLAIM_RENEWAL_SECONDS", 1)
    store = SongStore([("bad", pool_jobs.CRASH), ("a", "a.flac")])
    worker = build_worker(store)
    renewals = iter([True, True])

    def renew_until_the_database_fails(tracks: list[Track]) -> list[Track]:
        if not next(renewals, False):
            raise ConnectionError("database is gone")
        # The batch ran with working processes. The next one hangs.
        monkeypatch.setattr(loaded_analyzer, "_init_worker_process", pool_jobs.hang_at_start)
        return tracks

    worker._renew_claims = renew_until_the_database_fails

    with pytest.raises(ConnectionError):
        _run_batch(worker, store)

    assert _wait_until_no_process_is_left()
    assert store.retries == {"bad": 0, "a": 0}


def test_a_process_that_dies_before_it_takes_the_song_blames_no_song(
    build_worker: BuildWorker,
) -> None:
    store = SongStore([("bad", pool_jobs.CRASH), ("a", "a.flac")])
    worker = build_worker(store)

    def renew_while_the_process_dies(tracks: list[Track]) -> list[Track]:
        for process in multiprocessing.active_children():
            process.kill()
            process.join(10)
        time.sleep(0.5)
        return tracks

    worker._renew_claims = renew_while_the_process_dies

    with pytest.raises(BrokenProcessPool):
        _run_batch(worker, store)

    assert store.status["bad"] == "pending"
    assert store.retries == {"bad": 0, "a": 0}


def test_waiting_songs_keep_a_fresh_claim(
    build_worker: BuildWorker, loaded_analyzer: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The backend charges a retry for a claim that is older than 15 minutes."""
    monkeypatch.setattr(loaded_analyzer, "NUM_WORKERS", 1)
    store = SongStore([("bad", pool_jobs.CRASH), ("a", "a.flac")])
    worker = build_worker(store)
    steps: list[str] = []
    worker._renew_claims = lambda tracks: (
        steps.append("renew " + " ".join(track_id for track_id, _ in tracks)) or store.held(tracks)
    )
    worker._beat = lambda: steps.append("step")

    _run_batch(worker, store)

    # The first renewal happens before the broken pool is stopped.
    alone = steps[steps.index("renew bad a") + 1 :]
    # Each song: renew, start the process, renew, analyze.
    song_steps = ["step", "step"]
    assert alone == [
        "renew bad a",
        *song_steps,
        "renew bad a",
        "renew a",
        *song_steps,
        "renew a",
    ]


def test_claims_stay_fresh_while_a_song_is_stuck(
    build_worker: BuildWorker, loaded_analyzer: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A stuck song can use the whole 15 minutes after which the backend takes over claims."""
    monkeypatch.setattr(process_pool, "CLAIM_RENEWAL_SECONDS", 0.2)
    monkeypatch.setattr(loaded_analyzer, "NUM_WORKERS", 1)
    monkeypatch.setattr(loaded_analyzer, "BATCH_ANALYSIS_TIMEOUT_SECONDS", 3)
    store = SongStore([("bad", pool_jobs.CRASH), ("stuck", pool_jobs.STUCK), ("a", "a.flac")])
    worker = build_worker(store)
    renewed: list[tuple[str, ...]] = []
    worker._renew_claims = lambda tracks: (
        renewed.append(tuple(track_id for track_id, _ in tracks)) or store.held(tracks)
    )

    _run_batch(worker, store)

    assert store.status == {"bad": "failed", "stuck": "failed", "a": "completed"}
    assert renewed.count(("stuck", "a")) >= 8


def test_a_claim_that_another_worker_took_is_not_analyzed(build_worker: BuildWorker) -> None:
    store = SongStore([("bad", pool_jobs.CRASH), ("a", "a.flac")])
    worker = build_worker(store)
    worker._renew_claims = lambda _tracks: []

    _run_batch(worker, store)

    assert store.retries == {"bad": 0, "a": 0}
    assert store.queue == []


def test_a_process_that_cannot_start_blames_no_song(
    build_worker: BuildWorker, loaded_analyzer: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(loaded_analyzer, "_init_worker_process", pool_jobs.fail_to_start)
    store = SongStore([("a", "a.flac"), ("b", "b.flac")])

    with pytest.raises(BrokenProcessPool):
        _run_batch(build_worker(store), store)

    assert store.status == {"a": "pending", "b": "pending"}
    assert store.queue == [("a", "a.flac"), ("b", "b.flac")]
    assert store.retries == {"a": 0, "b": 0}


def test_a_pause_ends_the_one_at_a_time_run_without_losing_songs(
    build_worker: BuildWorker, loaded_analyzer: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(loaded_analyzer, "NUM_WORKERS", 1)
    store = SongStore([("bad", pool_jobs.CRASH), ("a", "a.flac"), ("b", "b.flac")])
    worker = build_worker(store)
    worker._check_control_signals = lambda: setattr(
        worker, "is_paused", store.status["bad"] == "failed"
    )

    _run_batch(worker, store)

    assert store.status == {"bad": "failed", "a": "pending", "b": "pending"}
    assert store.queue == [("a", "a.flac"), ("b", "b.flac")]
    assert store.retries == {"bad": 1, "a": 0, "b": 0}


def test_a_stuck_process_is_replaced_and_the_next_batch_completes(
    build_worker: BuildWorker, loaded_analyzer: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(loaded_analyzer, "NUM_WORKERS", 1)
    monkeypatch.setattr(loaded_analyzer, "BATCH_ANALYSIS_TIMEOUT_SECONDS", 3)
    store = SongStore([("stuck", pool_jobs.STUCK)])
    worker = build_worker(store)
    started = time.monotonic()

    _run_batch(worker, store)

    assert time.monotonic() - started < 30
    assert store.retries == {"stuck": 1}
    assert _wait_until_no_process_is_left()

    monkeypatch.setattr(loaded_analyzer, "BATCH_ANALYSIS_TIMEOUT_SECONDS", 30)
    store.tracks = {"a": "a.flac"}
    store.status = {"a": "pending"}
    store.retries = {"a": 0}
    _run_batch(worker, store)
    assert store.status == {"a": "completed"}


def test_a_song_that_gets_stuck_alone_does_not_stop_the_songs_after_it(
    build_worker: BuildWorker, loaded_analyzer: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(loaded_analyzer, "BATCH_ANALYSIS_TIMEOUT_SECONDS", 3)
    store = SongStore([("bad", pool_jobs.CRASH), ("stuck", pool_jobs.STUCK), ("a", "a.flac")])

    _run_batch(build_worker(store), store)

    assert store.status == {"bad": "failed", "stuck": "failed", "a": "completed"}
    assert store.retries == {"bad": 1, "stuck": 1, "a": 0}
    assert "timed out" in store.errors["stuck"]


def test_stopping_a_crashed_pool_does_not_wait_for_its_stuck_process() -> None:
    """After a crash, the pool itself waits for its other processes and holds its lock."""
    context = multiprocessing.get_context("spawn")
    executor = ProcessPoolExecutor(2, mp_context=context)
    stuck = executor.submit(pool_jobs.analyze, ("stuck", pool_jobs.STUCK))
    assert executor.submit(pool_jobs.analyze, ("a", "a.flac")).result(timeout=30)
    with pytest.raises(BrokenProcessPool):
        executor.submit(pool_jobs.analyze, ("bad", pool_jobs.CRASH)).result(timeout=30)
    assert multiprocessing.active_children()
    started = time.monotonic()

    stop_pool(executor)

    assert time.monotonic() - started < 30
    assert _wait_until_no_process_is_left()
    assert isinstance(stuck.exception(timeout=10), BrokenProcessPool)


def test_shutdown_does_not_wait_for_a_stuck_process(
    build_worker: BuildWorker, loaded_analyzer: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(loaded_analyzer, "POOL_STOP_GRACE_SECONDS", 1, raising=False)
    worker = build_worker(SongStore([]))
    worker._ensure_pool()
    future = worker.executor.submit(pool_jobs.analyze, ("stuck", pool_jobs.STUCK))
    deadline = time.monotonic() + 20
    while not future.running() and time.monotonic() < deadline:
        time.sleep(0.05)
    time.sleep(1)
    started = time.monotonic()

    worker._shutdown_pool()

    assert time.monotonic() - started < 30
    assert _wait_until_no_process_is_left()
