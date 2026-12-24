"""Offline checks for YouTube video, album and song worker ownership."""

import asyncio
import os
import subprocess
import threading
from collections.abc import Awaitable, Callable
from contextlib import nullcontext
from pathlib import Path
from typing import Any
from unittest.mock import Mock

import pytest
from httpx import AsyncClient

pytestmark = pytest.mark.anyio

VIDEO = "/yt/download"
ALBUM = "/yt/download/album"
VIDEO_BODY = {"video_id": "vid00000001"}
ALBUM_BODY = {"browse_id": "MPREtest"}
SONG = "/yt/download/song"
SONG_BODY = {"video_id": "vid00000002"}
BODIES = {VIDEO: VIDEO_BODY, ALBUM: ALBUM_BODY, SONG: SONG_BODY}


def _paths(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import app

    monkeypatch.setattr(app, "YT_DOWNLOAD_DIR", str(tmp_path))
    monkeypatch.setattr(app, "MUSIC_PATH", tmp_path)


async def test_shutdown_stops_every_route_before_waiting(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import app

    _paths(tmp_path, monkeypatch)
    started = asyncio.Event()
    release = asyncio.Event()

    async def drain() -> None:
        started.set()
        await release.wait()

    async def forbidden(*_args: Any) -> None:
        raise AssertionError("A retired queue started work")

    monkeypatch.setattr(app, "shutdown_library_playlist_provider", drain)
    monkeypatch.setattr(app, "_run_yt_download_job", forbidden)
    monkeypatch.setattr(app, "_run_yt_album_download_job", forbidden)
    monkeypatch.setattr(app, "_run_yt_song_download_job", forbidden)
    stop = asyncio.create_task(app.shutdown())
    try:
        await asyncio.wait_for(started.wait(), 2)
        video = await client.post(VIDEO, json=VIDEO_BODY)
        album = await client.post(ALBUM, json=ALBUM_BODY)
        song = await client.post(SONG, json=SONG_BODY)
        assert (video.status_code, album.status_code, song.status_code) == (503, 503, 503)
        assert not app._yt_download_jobs
        assert not app._yt_album_download_jobs
        assert not app._yt_song_download_jobs
    finally:
        release.set()
        await asyncio.wait_for(stop, 2)


@pytest.mark.parametrize("endpoint", [VIDEO, ALBUM, SONG])
async def test_worker_drains_before_shutdown_returns(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, endpoint: str
) -> None:
    import app

    _paths(tmp_path, monkeypatch)
    started = asyncio.Event()
    release = asyncio.Event()
    drained = asyncio.Event()
    seen: list[dict[str, Any]] = []

    async def worker(job: dict[str, Any], *_args: Any) -> None:
        seen.append(job)
        job["status"] = "downloading"
        started.set()
        await release.wait()
        job["status"] = "cancelled"

    async def provider() -> None:
        drained.set()

    monkeypatch.setattr(app, "_run_yt_download_job", worker)
    monkeypatch.setattr(app, "_run_yt_album_download_job", worker)
    monkeypatch.setattr(app, "_run_yt_song_download_job", worker)
    monkeypatch.setattr(app, "shutdown_library_playlist_provider", provider)
    result = await client.post(endpoint, json=BODIES[endpoint])
    assert result.status_code == 200
    await asyncio.wait_for(started.wait(), 2)
    stop = asyncio.create_task(app.shutdown())
    try:
        await asyncio.wait_for(drained.wait(), 2)
        # A native worker must see the stop at the very next progress hook.
        with pytest.raises(RuntimeError, match="cancelled"):
            if endpoint == VIDEO:
                app._update_yt_download_progress(seen[0], {}, RuntimeError)
            elif endpoint == ALBUM:
                app._album_progress_hook(seen[0], RuntimeError)({})
            else:
                app._album_progress_hook(seen[0], RuntimeError, app._song_tasks)({})
        assert not stop.done()
    finally:
        release.set()
        await asyncio.wait_for(stop, 2)
    assert seen[0]["status"] == "cancelled"
    await asyncio.wait_for(app.shutdown(), 2)


async def test_download_failures_log_ids_and_redacted_reasons(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import app

    _paths(tmp_path, monkeypatch)
    marker = "private-provider-marker"

    def fail(*_args: Any) -> None:
        raise RuntimeError("timeout cookie=" + marker)

    async def fail_album(*_args: Any) -> None:
        raise RuntimeError("timeout cookie=" + marker)

    record = Mock()
    monkeypatch.setattr(app.log, "error", record)
    monkeypatch.setattr(app, "_yt_download_sync", fail)
    monkeypatch.setattr(app, "get_public_album_metadata", fail_album)
    video = app._new_yt_download_job(VIDEO_BODY["video_id"])
    album = app._new_yt_album_download_job(ALBUM_BODY["browse_id"])
    await app._run_yt_download_job(video, "mp3", "HIGH", str(tmp_path))
    await app._run_yt_album_download_job(album, "mp3", "HIGH", tmp_path)
    assert video["status"] == album["status"] == "failed"
    assert video["error"].startswith("YouTube download failed: RuntimeError: timeout")
    assert album["error"].startswith("Album download failed: RuntimeError: timeout")
    assert video["video_id"] in str(record.call_args_list)
    assert album["browse_id"] in str(record.call_args_list)
    listed = await client.get("/yt/downloads")
    assert marker not in listed.text
    assert marker not in str(record.call_args_list)
    assert len(record.call_args_list) == 2
    assert all("timeout" in str(row) for row in record.call_args_list)
    assert all(not row.kwargs.get("exc_info") for row in record.call_args_list)


@pytest.mark.parametrize("endpoint", [VIDEO, ALBUM, SONG])
async def test_worker_exception_settles_its_job(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, endpoint: str
) -> None:
    import app

    _paths(tmp_path, monkeypatch)
    started = asyncio.Event()

    async def broken(*_args: Any) -> None:
        started.set()
        raise RuntimeError("private-provider-marker")

    record = Mock()
    monkeypatch.setattr(app.log, "error", record)
    monkeypatch.setattr(app, "_run_yt_download_job", broken)
    monkeypatch.setattr(app, "_run_yt_album_download_job", broken)
    monkeypatch.setattr(app, "_run_yt_song_download_job", broken)
    result = await client.post(endpoint, json=BODIES[endpoint])
    await asyncio.wait_for(started.wait(), 2)
    await app.shutdown()
    status = await client.get(f"{endpoint}/{result.json()['job_id']}")
    assert status.json()["status"] == "failed"
    assert "private-provider-marker" not in status.text
    assert record.called
    assert "private-provider-marker" not in str(record.call_args_list)


@pytest.mark.parametrize("endpoint", [VIDEO, ALBUM, SONG])
async def test_shutdown_cancels_a_late_worker_at_the_drain_deadline(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, endpoint: str
) -> None:
    import app

    _paths(tmp_path, monkeypatch)
    entered = asyncio.Event()
    retired = asyncio.Event()
    release = asyncio.Event()
    tasks: list[asyncio.Task[Any]] = []

    async def wait_for_work(job: dict[str, Any], *_args: Any) -> None:
        task = asyncio.current_task()
        assert task
        tasks.append(task)
        job["status"] = "downloading"
        entered.set()
        try:
            await release.wait()
        finally:
            retired.set()

    monkeypatch.setattr(app, "DOWNLOAD_DRAIN_SECONDS", 0.05, raising=False)
    monkeypatch.setattr(app, "_run_yt_download_job", wait_for_work)
    monkeypatch.setattr(app, "_run_yt_album_download_job", wait_for_work)
    monkeypatch.setattr(app, "_run_yt_song_download_job", wait_for_work)
    result = await client.post(endpoint, json=BODIES[endpoint])
    await asyncio.wait_for(entered.wait(), 2)
    try:
        await asyncio.wait_for(app.shutdown(), 2)
        assert retired.is_set()
        assert tasks[0].cancelled()
        status = await client.get(f"{endpoint}/{result.json()['job_id']}")
        assert status.json()["status"] == "cancelled"
    finally:
        release.set()
        await asyncio.gather(*tasks, return_exceptions=True)


async def test_waiting_worker_does_not_start_during_shutdown(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import app

    _paths(tmp_path, monkeypatch)
    invoked = Mock()

    async def queued(*args: Any) -> None:
        invoked()

    monkeypatch.setattr(app, "_run_yt_album_download_job", queued)
    accepted = await app.yt_album_download(app.YtAlbumDownloadRequest(browse_id="MPREtest"))
    await app.shutdown()
    invoked.assert_not_called()
    assert (await client.get(f"{ALBUM}/{accepted['job_id']}")).json()["status"] == "cancelled"


async def test_late_track_error_logs_redacted_reason(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import app

    async def album(_id: str) -> dict[str, Any]:
        return {"tracks": [{"videoId": "vid00000001", "title": "One"}]}

    record = Mock()
    monkeypatch.setattr(app.log, "error", record)
    monkeypatch.setattr(app, "get_public_album_metadata", album)
    monkeypatch.setattr(
        app,
        "_download_album_track_sync",
        Mock(side_effect=RuntimeError("broken sig=private-marker")),
    )
    job = app._new_yt_album_download_job("MPREtest")
    await app._run_yt_album_download_job(job, "mp3", "HIGH", tmp_path)
    assert job["failed"] == 1
    assert "broken" in str(record.call_args_list)
    assert "private-marker" not in str(job)
    assert record.called
    assert "private-marker" not in str(record.call_args_list)
    assert not record.call_args.kwargs.get("exc_info")


async def test_album_cancel_during_tagging_never_installs_output(
    client: AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    _paths(tmp_path, monkeypatch)
    tagging = threading.Event()
    release = threading.Event()

    async def album(_id: str) -> dict[str, Any]:
        return {"tracks": [{"videoId": "vid00000001", "title": "One"}]}

    def tag(temp: Path, *_args: Any) -> None:
        temp.write_bytes(b"fixture")
        tagging.set()
        if not release.wait(3):
            raise TimeoutError

    monkeypatch.setattr(app, "get_public_album_metadata", album)
    monkeypatch.setattr(app, "_extract_album_track", Mock())
    monkeypatch.setattr(app, "_tag_album_track", tag)
    accepted = await client.post(ALBUM, json=ALBUM_BODY)
    path = f"{ALBUM}/{accepted.json()['job_id']}"
    try:
        assert await asyncio.to_thread(tagging.wait, 2)
        assert (await client.delete(path)).status_code == 200
    finally:
        release.set()
        await asyncio.wait_for(app.shutdown(), 2)

    def installed_files() -> list[Path]:
        return [file for file in tmp_path.rglob("*") if file.is_file()]

    assert not await asyncio.to_thread(installed_files)
    result = (await client.get(path)).json()
    assert result["status"] == "cancelled"
    assert result["downloaded"] == result["failed"] == 0


async def test_late_empty_album_metadata_preserves_cancellation(
    client: AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    _paths(tmp_path, monkeypatch)
    entered = asyncio.Event()
    release = asyncio.Event()

    async def album(_id: str) -> dict[str, Any]:
        entered.set()
        await release.wait()
        return {"tracks": []}

    monkeypatch.setattr(app, "get_public_album_metadata", album)
    accepted = await client.post(ALBUM, json=ALBUM_BODY)
    path = f"{ALBUM}/{accepted.json()['job_id']}"
    try:
        await asyncio.wait_for(entered.wait(), 2)
        assert (await client.delete(path)).status_code == 200
    finally:
        release.set()
        await asyncio.wait_for(app.shutdown(), 2)
    result = (await client.get(path)).json()
    assert result["status"] == "cancelled"
    assert result["error"] is None


@pytest.mark.parametrize("endpoint", [VIDEO, ALBUM, SONG])
async def test_shutdown_closes_every_native_executor(endpoint: str) -> None:
    import app

    pools = {
        VIDEO: app._yt_download_executor,
        ALBUM: app._yt_album_download_executor,
        SONG: app._yt_song_download_executor,
    }
    await app.shutdown()
    with pytest.raises(RuntimeError, match="shutdown"):
        pools[endpoint].submit(int)


@pytest.mark.parametrize("endpoint", [VIDEO, ALBUM, SONG])
async def test_scheduler_failure_does_not_leave_a_queued_job(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, endpoint: str
) -> None:
    import app
    from fastapi import HTTPException

    _paths(tmp_path, monkeypatch)
    starts: dict[str, tuple[dict[str, Any], Callable[[], Awaitable[Any]]]] = {
        VIDEO: (
            app._yt_download_jobs,
            lambda: app.yt_download(app.YtDownloadRequest(**VIDEO_BODY)),
        ),
        ALBUM: (
            app._yt_album_download_jobs,
            lambda: app.yt_album_download(app.YtAlbumDownloadRequest(**ALBUM_BODY)),
        ),
        SONG: (
            app._yt_song_download_jobs,
            lambda: app.yt_song_download(app.YtSongDownloadRequest(**SONG_BODY)),
        ),
    }
    jobs, start = starts[endpoint]

    def refuse(_coro: Any) -> None:
        raise RuntimeError("private-scheduler-marker")

    with monkeypatch.context() as patch:
        patch.setattr(asyncio, "create_task", refuse)
        with pytest.raises(HTTPException) as failure:
            await start()
    assert failure.value.status_code == 503
    assert "private-scheduler-marker" not in str(failure.value.detail)
    assert [job["status"] for job in jobs.values()] == ["failed"]


async def test_late_native_download_cannot_reopen_a_retired_job(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import app
    import yt_dlp

    _paths(tmp_path, monkeypatch)
    started = threading.Event()
    release = threading.Event()
    returned = threading.Event()
    monkeypatch.setattr(app, "DOWNLOAD_DRAIN_SECONDS", 0.025, raising=False)
    monkeypatch.setattr(app, "_extract_pacer", Mock())
    finish = Mock()
    monkeypatch.setattr(app, "_complete_yt_download", finish)
    fake = Mock()

    def stalled(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
        started.set()
        release.wait(3)
        return {"title": "synthetic"}

    fake.extract_info.side_effect = stalled
    monkeypatch.setattr(yt_dlp, "YoutubeDL", Mock(return_value=nullcontext(fake)))
    original = app._yt_download_sync

    def observed(*args: Any) -> None:
        try:
            original(*args)
        finally:
            returned.set()

    monkeypatch.setattr(app, "_yt_download_sync", observed)
    result = await client.post(VIDEO, json=VIDEO_BODY)
    try:
        assert await asyncio.to_thread(started.wait, 2)
        await asyncio.wait_for(app.shutdown(), 2)
    finally:
        release.set()
        assert await asyncio.to_thread(returned.wait, 2)
    finish.assert_not_called()
    assert (await client.get(f"{VIDEO}/{result.json()['job_id']}")).json()["status"] == "cancelled"


@pytest.mark.parametrize("raise_error", [True, False])
def test_ffmpeg_errors_omit_media_paths_and_stderr(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, raise_error: bool
) -> None:

    import app

    path = tmp_path / "private-media-marker.mp3"
    run = Mock(return_value=subprocess.CompletedProcess([], 1, stderr="private-stderr-marker"))
    if raise_error:
        run.side_effect = OSError("private-io-marker")
    monkeypatch.setattr(subprocess, "run", run)
    record = Mock()
    app._stamp_audio_tags(str(path), {"artist": "fixture"}, record)
    assert record.warning.call_count == 1
    assert "private-" not in str(record.warning.call_args)
    assert run.call_args.kwargs["timeout"] == 120
    assert run.call_args.kwargs.get("stderr") == subprocess.DEVNULL
    assert run.call_args.kwargs.get("stdout") == subprocess.DEVNULL


def test_temp_cleanup_warning_omits_local_details(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    path = tmp_path / "private-media-marker.mp3"
    path.touch()
    record = Mock()
    monkeypatch.setattr(app.log, "warning", record)
    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", Mock(side_effect=OSError("private-storage-marker")))
        app._cleanup_album_track_temp(path)
    assert record.called
    assert "private-" not in str(record.call_args_list)


def test_failed_tag_cleanup_is_observable_without_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    path = tmp_path / "private-song.mp3"
    path.with_suffix(".tagtmp.mp3").touch()
    record = Mock()
    monkeypatch.setattr(subprocess, "run", Mock(side_effect=OSError("private-disk")))
    with monkeypatch.context() as patch:
        patch.setattr(os, "remove", Mock(side_effect=OSError("private-cleanup")))
        app._stamp_audio_tags(str(path), {"artist": "fixture"}, record)
    assert record.warning.call_count == 2
    assert "private-" not in str(record.warning.call_args_list)


async def test_shutdown_wins_when_metadata_is_already_ready(
    client: AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    _paths(tmp_path, monkeypatch)
    entered = asyncio.Event()
    ready = asyncio.Event()

    async def album(_id: str) -> dict[str, Any]:
        entered.set()
        await ready.wait()
        return {"tracks": [{"videoId": "vid00000001", "title": "One"}] * 2}

    monkeypatch.setattr(app, "get_public_album_metadata", album)
    submit = Mock(side_effect=RuntimeError("unexpected submission"))
    monkeypatch.setattr(app._yt_album_download_executor, "submit", submit)
    result = await client.post(ALBUM, json=ALBUM_BODY)
    await asyncio.wait_for(entered.wait(), 2)
    # The album continuation is ahead of call_soon callbacks set up during shutdown.
    ready.set()
    await app.shutdown()
    submit.assert_not_called()
    status = (await client.get(f"{ALBUM}/{result.json()['job_id']}")).json()
    assert status["status"] == "cancelled"
    assert status["failed"] == 0
    assert not status["errors"]


def test_installer_rechecks_cancellation_after_destination_stat(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from concurrent.futures import CancelledError

    import app

    source = tmp_path / "owned.mp3"
    source.write_bytes(b"temporary")
    target = tmp_path / "output.mp3"
    job = {"cancel_requested": False}

    def cancel_during_stat(_path: Path) -> bool:
        job["cancel_requested"] = True
        return False

    monkeypatch.setattr(app, "_resolve_album_track_path", Mock(return_value=target))
    with monkeypatch.context() as patch:
        patch.setattr(Path, "is_file", cancel_during_stat)
        with pytest.raises(CancelledError):
            app._install_album_track(job, source, target, tmp_path, "vid00000001")
    assert source.exists()
    assert not target.exists()


def test_downloader_errors_never_reach_process_streams(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], caplog: pytest.LogCaptureFixture
) -> None:
    import app
    import yt_dlp

    marker = "private-extractor-marker"
    options = app.build_audio_download_opts(str(tmp_path / "output.mp3"), "mp3", "HIGH", "test", 5)
    with (
        yt_dlp.YoutubeDL(options, auto_init=False) as downloader,
        pytest.raises(yt_dlp.utils.DownloadError),
    ):
        downloader.report_warning("warning token=" + marker)
        downloader.report_error("broken signature=" + marker)
    assert not caplog.records
    output = capsys.readouterr()
    assert marker not in output.err
    assert marker not in output.out
    assert marker not in caplog.text


async def test_empty_album_retains_metadata(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from unittest.mock import AsyncMock

    import app

    album = {"title": "Empty", "artist": "Artist", "tracks": []}
    monkeypatch.setattr(app, "get_public_album_metadata", AsyncMock(return_value=album))
    job = app._new_yt_album_download_job("MPREtest")
    await app._run_yt_album_download_job(job, "mp3", "HIGH", tmp_path)
    assert job["status"] == "failed" and "no track list" in job["error"]
    assert (job["album_title"], job["album_artist"], job["total_tracks"]) == ("Empty", "Artist", 0)
