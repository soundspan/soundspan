"""Prove that late TIDAL worker results cannot outlive a connection."""

from __future__ import annotations

import threading
from collections.abc import Callable, Iterator
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import HTTPException
from httpx import AsyncClient


class _Pause:
    """Hold one simulated provider call until the main thread changes the session."""

    def __init__(self) -> None:
        self.started = threading.Event()
        self.resume = threading.Event()

    def wait(self, **_kwargs: Any) -> bool:
        self.started.set()
        assert self.resume.wait(3), "provider call did not resume"
        return True

    @contextmanager
    def during(self, operation: Callable[[], Any]) -> Iterator[Future[Any]]:
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(operation)
            try:
                assert self.started.wait(3), "provider call did not start"
                yield pending
            finally:
                self.resume.set()


def _install(app: Any, api: Any) -> None:
    app._store_user_session("listener", api, "first", "second", "42", "US")


def _change_connection(app: Any, change: str) -> None:
    if change == "clear":
        app._invalidate_user_api("listener")
    elif change == "restore":
        # Equal input values still represent a different connection.
        _install(app, object())
    else:
        captured = app._user_auth_state["listener"]
        api = object()
        assert app._commit_refreshed_session("listener", captured, api, "third", "42", "US") is api


def _assert_retired(result: Future[Any], change: str) -> None:
    with pytest.raises(HTTPException) as rejected:
        result.result(timeout=3)
    assert rejected.value.status_code == (401 if change == "clear" else 409)


@pytest.mark.parametrize("change", ["clear", "restore", "refresh"])
def test_late_browse_session_cannot_return_or_publish(
    change: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    _install(app, object())
    pause = _Pause()
    monkeypatch.setattr(
        app,
        "_new_browse_session",
        lambda _, _account: SimpleNamespace(load_oauth_session=pause.wait),
    )

    with pause.during(lambda: app._build_browse_session("listener")) as pending:
        _change_connection(app, change)

    _assert_retired(pending, change)
    assert not app._browse_sessions


def test_concurrent_browse_completion_preserves_cached_session_and_other_users(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import app

    _install(app, object())
    pause = _Pause()
    other = object()
    app._browse_sessions["other:HIGH"] = other
    winning = SimpleNamespace(
        load_oauth_session=lambda **_kwargs: True, user=SimpleNamespace(id=42)
    )
    sessions = iter(
        [SimpleNamespace(load_oauth_session=pause.wait, user=SimpleNamespace(id=42)), winning]
    )
    monkeypatch.setattr(app, "_new_browse_session", lambda _, _account: next(sessions))
    monkeypatch.setattr(app, "_BROWSE_SESSION_MAX", 2)

    with pause.during(lambda: app._build_browse_session("listener")) as pending:
        assert app._build_browse_session("listener") is winning

    assert pending.result(timeout=3) is winning
    assert app._build_browse_session("listener") is winning
    assert app._browse_sessions["other:HIGH"] is other


@pytest.mark.anyio
async def test_rejected_oauth_load_does_not_publish_or_read_home(
    monkeypatch: pytest.MonkeyPatch, client: AsyncClient
) -> None:
    import app

    _install(app, object())
    session = SimpleNamespace(
        load_oauth_session=lambda **_kwargs: False,
        home=lambda: pytest.fail("read home with rejected credentials"),
    )
    monkeypatch.setattr(app, "_new_browse_session", lambda _, _account: session)
    response = await client.get("/user/browse/home?user_id=listener")

    assert response.status_code == 401
    assert not app._browse_sessions


def _stream_api(url: str, pause: _Pause | None = None) -> Any:
    def get_track_stream(**_kwargs: Any) -> Any:
        if pause:
            pause.wait()
        return SimpleNamespace(manifestMimeType="audio/mp4", audioQuality="HIGH", url=url)

    return SimpleNamespace(get_track_stream=get_track_stream)


@pytest.mark.parametrize("change", ["clear", "restore", "refresh"])
def test_late_stream_cannot_return_or_publish(change: str, monkeypatch: pytest.MonkeyPatch) -> None:
    import app

    pause = _Pause()
    _install(app, _stream_api("retired", pause))
    monkeypatch.setattr(app, "parse_track_stream", lambda stream: ([stream.url], ".m4a"))

    with pause.during(lambda: app._get_stream_url_sync("listener", 7)) as pending:
        _change_connection(app, change)

    _assert_retired(pending, change)
    assert not app._stream_cache


@pytest.mark.anyio
@pytest.mark.parametrize("endpoint", ["stream-info", "stream"])
@pytest.mark.parametrize("change", ["clear", "restore"])
async def test_stream_reports_missing_auth_only_after_clear(
    endpoint: str, change: str, monkeypatch: pytest.MonkeyPatch, client: AsyncClient
) -> None:
    import app

    _install(app, _stream_api("retired"))

    def parse(stream: Any) -> tuple[list[str], str]:
        if change == "clear":
            app._invalidate_user_api("listener")
        elif stream.url == "retired":
            _install(app, _stream_api("replacement"))
        return [stream.url], ".m4a"

    monkeypatch.setattr(app, "parse_track_stream", parse)
    conflict = await client.get(f"/user/{endpoint}/7?user_id=listener")
    assert conflict.status_code == (401 if change == "clear" else 409)
    assert "retired" not in conflict.text
    assert not app._stream_cache
    retry = await client.get("/user/stream-info/7?user_id=listener")
    if change == "clear":
        assert retry.status_code == 401
        return
    assert retry.status_code == 200
    assert app._stream_cache[("listener", 7, "HIGH")]["url"] == "replacement"


def test_restoring_replaces_cached_stream_for_only_that_user(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import app

    monkeypatch.setattr(app, "parse_track_stream", lambda stream: ([stream.url], ".m4a"))
    _install(app, _stream_api("retired"))
    app._store_user_session("other", _stream_api("independent"), "a", "b", "8", "GB")
    other = app._get_stream_url_sync("other", 7)
    assert app._get_stream_url_sync("listener", 7)["url"] == "retired"

    _install(app, _stream_api("replacement"))

    assert app._get_stream_url_sync("other", 7) is other
    assert app._get_stream_url_sync("listener", 7)["url"] == "replacement"


def test_session_clear_respects_complete_listener_identity() -> None:
    import app

    app._browse_sessions["listener:guest:HIGH"] = object()
    app._browse_sessions["listener:HIGH"] = object()
    app._invalidate_user_api("listener")
    assert set(app._browse_sessions) == {"listener:guest:HIGH"}


def test_orphaned_caches_cannot_grant_access() -> None:
    import app

    app._browse_sessions[f"listener:{app.TIDALAPI_DEFAULT_QUALITY.value}"] = object()
    app._stream_cache[("listener", 7, "HIGH")] = {"expires_at": float("inf")}
    with pytest.raises(HTTPException) as browse:
        app._build_browse_session("listener")
    with pytest.raises(HTTPException) as stream:
        app._get_stream_url_sync("listener", 7)
    assert browse.value.status_code == stream.value.status_code == 401
