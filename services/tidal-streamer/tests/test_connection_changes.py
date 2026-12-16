"""Listener-scoped TIDAL connection changes with controlled provider replies."""

from __future__ import annotations

import asyncio
import threading
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import HTTPException
from httpx import AsyncClient

pytestmark = pytest.mark.anyio


class _Verification:
    """Pause only the first selected provider call while another request wins."""

    def __init__(self) -> None:
        self.started = asyncio.Event()
        self.resume = asyncio.Event()

    async def run(self, func: Any, *args: Any, **kwargs: Any) -> Any:
        if not self.started.is_set():
            self.started.set()
            async with asyncio.timeout(3):
                await self.resume.wait()
        return func(*args, **kwargs)


def _provider(monkeypatch: pytest.MonkeyPatch, app: Any, *, expired: bool = False) -> None:
    def build_api(access: str, *_args: Any) -> Any:
        def check() -> Any:
            if expired and access == "first":
                error = app.ApiError("expired-marker")
                error.status = 401
                raise error
            return SimpleNamespace(userId="42")

        return SimpleNamespace(get_session=check, label=access)

    monkeypatch.setattr(app, "_build_api", build_api)
    refreshed = SimpleNamespace(
        access_token="refreshed", user=SimpleNamespace(userId="42", countryCode="US")
    )
    monkeypatch.setattr(
        app, "AuthAPI", lambda: SimpleNamespace(refresh_token=lambda _token: refreshed)
    )


async def _restore(client: AsyncClient, label: str) -> Any:
    return await client.post(
        "/user/auth/restore?user_id=listener",
        json={
            "access_token": label,
            "refresh_token": "fixture",
            "user_id": "42",
            "country_code": "US",
        },
    )


@pytest.mark.parametrize("expired", [False, True])
@pytest.mark.parametrize("action", ["clear", "restore"])
async def test_late_restore_loses_to_subsequent_connection_change(
    expired: bool, action: str, monkeypatch: pytest.MonkeyPatch, client: AsyncClient
) -> None:
    import app

    _provider(monkeypatch, app, expired=expired)
    pause = _Verification()
    monkeypatch.setattr(app.asyncio, "to_thread", pause.run)
    async with asyncio.timeout(4), asyncio.TaskGroup() as group:
        original = group.create_task(_restore(client, "first"))
        await pause.started.wait()
        if action == "clear":
            result = await client.post("/user/auth/clear?user_id=listener")
        else:
            result = await _restore(client, "next")
        pause.resume.set()

    assert result.status_code == 200
    assert original.result().status_code == 409
    status = await client.get("/user/auth/status?user_id=listener")
    assert status.json()["authenticated"] is (action == "restore")
    if action == "restore":
        assert app._get_user_api("listener").label == "next"


@pytest.mark.parametrize("success", [False, True])
async def test_old_refresh_cannot_clear_or_claim_replacement(
    success: bool,
    monkeypatch: pytest.MonkeyPatch,
    client: AsyncClient,
    caplog: pytest.LogCaptureFixture,
) -> None:
    import app

    _provider(monkeypatch, app)
    if not success:

        def reject(_token: str) -> Any:
            raise RuntimeError("private-provider-marker")

        monkeypatch.setattr(app, "AuthAPI", lambda: SimpleNamespace(refresh_token=reject))
    app._user_auth_state["listener"] = {"refresh_token": "fixture"}
    pause = _Verification()
    monkeypatch.setattr(app.asyncio, "to_thread", pause.run)
    async with asyncio.timeout(4):
        refresh = asyncio.create_task(app._refresh_user_api("listener"))
        await pause.started.wait()
        result = await _restore(client, "next")
        pause.resume.set()
        with pytest.raises(HTTPException) as caught:
            await refresh

    assert caught.value.status_code == 409
    assert result.status_code == 200
    assert app._get_user_api("listener").label == "next"
    assert "private-provider-marker" not in caplog.text


async def test_active_api_verification_cannot_return_after_replacement(
    monkeypatch: pytest.MonkeyPatch, client: AsyncClient
) -> None:
    import app

    _provider(monkeypatch, app)
    assert (await _restore(client, "first")).status_code == 200
    pause = _Verification()
    monkeypatch.setattr(app.asyncio, "to_thread", pause.run)
    async with asyncio.timeout(4):
        refresh = asyncio.create_task(app._refresh_user_api("listener"))
        await pause.started.wait()
        result = await _restore(client, "next")
        pause.resume.set()
        with pytest.raises(HTTPException) as caught:
            await refresh

    assert caught.value.status_code == 409
    assert result.status_code == 200
    assert app._get_user_api("listener").label == "next"


@pytest.mark.parametrize("expired", [False, True])
async def test_late_api_call_does_not_publish_or_retry_as_another_connection(
    expired: bool, monkeypatch: pytest.MonkeyPatch, client: AsyncClient
) -> None:
    import app

    _provider(monkeypatch, app)
    assert (await _restore(client, "first")).status_code == 200
    seen = []

    def run(api: Any) -> str:
        seen.append(api.label)
        if expired and api.label == "first":
            error = app.ApiError("token has expired")
            error.status = 401
            raise error
        return str(api.label)

    pause = _Verification()
    monkeypatch.setattr(app.asyncio, "to_thread", pause.run)
    async with asyncio.timeout(4):
        task = asyncio.create_task(app._run_user_api_call("listener", run, "search"))
        await pause.started.wait()
        assert (await _restore(client, "next")).status_code == 200
        pause.resume.set()
        with pytest.raises(HTTPException) as caught:
            await task

    assert caught.value.status_code == 409
    assert seen == ["first"]
    assert app._get_user_api("listener").label == "next"


async def test_same_connection_shares_verification_and_retires_idle_work(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    _provider(monkeypatch, app)
    assert (await _restore(client, "first")).status_code == 200
    pause = _Verification()
    count = 0

    async def count_calls(func: Any, *args: Any) -> Any:
        nonlocal count
        count += 1
        return await pause.run(func, *args)

    monkeypatch.setattr(app.asyncio, "to_thread", count_calls)
    async with asyncio.timeout(4), asyncio.TaskGroup() as group:
        leader = group.create_task(app._refresh_user_api("listener"))
        await pause.started.wait()
        follower = group.create_task(app._refresh_user_api("listener"))
        await asyncio.sleep(0)
        pause.resume.set()

    assert follower.result() is leader.result()
    assert count == 1
    assert not app._pending_refreshes


async def test_cancelled_refresh_does_not_strand_followers(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    _provider(monkeypatch, app)
    assert (await _restore(client, "first")).status_code == 200
    pause = _Verification()
    monkeypatch.setattr(app.asyncio, "to_thread", pause.run)
    async with asyncio.timeout(4):
        leader = asyncio.create_task(app._refresh_user_api("listener"))
        await pause.started.wait()
        follower = asyncio.create_task(app._refresh_user_api("listener"))
        await asyncio.sleep(0)
        leader.cancel()
        with pytest.raises(asyncio.CancelledError):
            await leader
        with pytest.raises(HTTPException) as caught:
            await follower

    assert caught.value.status_code == 503
    assert not app._pending_refreshes
    assert await app._refresh_user_api("listener") is app._get_user_api("listener")


@pytest.mark.parametrize("operation", ["restore", "refresh"])
async def test_verification_deadline_preserves_previous_connection(
    operation: str, client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    _provider(monkeypatch, app)
    assert (await _restore(client, "first")).status_code == 200
    pause = _Verification()
    monkeypatch.setattr(app.asyncio, "to_thread", pause.run)
    monkeypatch.setattr(app, "_AUTH_TIMEOUT_SECONDS", 0.01, raising=False)
    async with asyncio.timeout(1):
        if operation == "restore":
            response = await _restore(client, "next")
            assert response.status_code == 504
        else:
            with pytest.raises(HTTPException) as caught:
                await app._refresh_user_api("listener")
            assert caught.value.status_code == 504
    assert app._get_user_api("listener").label == "first"
    assert not app._pending_refreshes
    assert not app._pending_restores


async def test_failed_current_refresh_is_private_and_retires_session(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    import app

    def reject(_token: str) -> Any:
        raise RuntimeError("private-provider-marker")

    app._user_auth_state["listener"] = {"refresh_token": "fixture"}
    monkeypatch.setattr(app, "AuthAPI", lambda: SimpleNamespace(refresh_token=reject))
    with pytest.raises(HTTPException) as caught:
        await app._refresh_user_api("listener")
    assert caught.value.status_code == 401
    assert not app._user_auth_state
    assert "private-provider-marker" not in caplog.text
    assert "TIDAL credential refresh failed" in caplog.text


async def test_restore_failure_redacts_provider_errors(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    import app

    def fail(*_args: Any) -> Any:
        raise ValueError("private-provider-marker")

    monkeypatch.setattr(app, "_build_api", fail)
    result = await _restore(client, "first")
    assert result.status_code == 500
    assert "private-provider-marker" not in caplog.text
    assert "private-provider-marker" not in result.text
    assert not app._pending_restores


async def test_cleared_restore_does_not_start_another_exchange(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    _provider(monkeypatch, app, expired=True)
    exchanges = []
    monkeypatch.setattr(
        app, "AuthAPI", lambda: SimpleNamespace(refresh_token=lambda _: exchanges.append(1))
    )
    pause = _Verification()
    monkeypatch.setattr(app.asyncio, "to_thread", pause.run)
    async with asyncio.timeout(4), asyncio.TaskGroup() as group:
        original = group.create_task(_restore(client, "first"))
        await pause.started.wait()
        await client.post("/user/auth/clear?user_id=listener")
        pause.resume.set()

    assert exchanges == []
    assert original.result().status_code == 409
    assert not app._pending_restores


async def test_cancelled_clear_retires_its_refresh(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    _provider(monkeypatch, app)
    app._user_auth_state["listener"] = {"refresh_token": "fixture"}
    pause = _Verification()
    monkeypatch.setattr(app.asyncio, "to_thread", pause.run)
    async with asyncio.timeout(4):
        refresh = asyncio.create_task(app._refresh_user_api("listener"))
        await pause.started.wait()
        clear = asyncio.create_task(app.user_auth_clear("listener"))
        await asyncio.sleep(0)
        clear.cancel()
        with pytest.raises(asyncio.CancelledError):
            await clear
        pause.resume.set()
        with pytest.raises(HTTPException) as caught:
            await refresh
    assert caught.value.status_code == 401
    assert not app._user_auth_state
    assert not app._pending_refreshes


async def test_replacement_during_clear_survives_retired_refresh(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    _provider(monkeypatch, app)
    app._user_auth_state["listener"] = {"refresh_token": "fixture"}
    pause = _Verification()
    monkeypatch.setattr(app.asyncio, "to_thread", pause.run)
    async with asyncio.timeout(4):
        refresh = asyncio.create_task(app._refresh_user_api("listener"))
        await pause.started.wait()
        clear = asyncio.create_task(app.user_auth_clear("listener"))
        await asyncio.sleep(0)
        assert (await _restore(client, "next")).status_code == 200
        pause.resume.set()
        with pytest.raises(HTTPException) as caught:
            await refresh
        assert await clear == {"success": True}
    assert caught.value.status_code == 409
    assert app._get_user_api("listener").label == "next"


@pytest.mark.parametrize("batch", [True, False])
async def test_search_refresh_keeps_query_and_provider_details_private(
    batch: bool, client: AsyncClient, caplog: pytest.LogCaptureFixture
) -> None:
    import app

    attempts = []

    def search(_query: str) -> Any:
        attempts.append(1)
        if len(attempts) == 1:
            error = app.ApiError("token has expired")
            error.status = 401
            raise error
        if batch:
            raise RuntimeError("provider-marker")
        empty = SimpleNamespace(items=[])
        return SimpleNamespace(tracks=empty, albums=empty, artists=empty)

    api = SimpleNamespace(get_session=lambda: SimpleNamespace(userId=42), get_search=search)
    app._store_user_session("listener", api, "a", "b", "42", "US")
    data = {"query": "query-marker"}
    path = "/user/search/batch" if batch else "/user/search"
    response = await client.post(path + "?user_id=listener", json=[data] if batch else data)
    assert response.status_code == 200
    assert len(attempts) == 2
    assert "query-marker" not in caplog.text
    assert "provider-marker" not in caplog.text
    assert "TIDAL token expired" in caplog.text


async def test_waiting_stream_work_cannot_borrow_new_login(
    monkeypatch: pytest.MonkeyPatch, client: AsyncClient
) -> None:
    import app

    requests = []

    def install(label: str) -> None:
        def get_track_stream(**_kwargs: Any) -> Any:
            requests.append(label)
            return SimpleNamespace(manifestMimeType="audio/mp4", audioQuality="HIGH")

        api = SimpleNamespace(get_track_stream=get_track_stream)
        app._store_user_session("listener", api, "a", "b", label, "US")

    install("first")
    pause = _Verification()
    monkeypatch.setattr(app.asyncio, "to_thread", pause.run)
    monkeypatch.setattr(app, "parse_track_stream", lambda _: (["fixture"], ".m4a"))
    async with asyncio.timeout(4), asyncio.TaskGroup() as group:
        original = group.create_task(client.get("/user/stream-info/7?user_id=listener"))
        await pause.started.wait()
        install("next")
        pause.resume.set()
    assert original.result().status_code == 409
    assert requests == []
    assert not app._stream_cache


async def test_delayed_expiry_retries_on_renewal_of_the_same_connection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import app

    _provider(monkeypatch, app)
    old = SimpleNamespace(label="old")
    app._store_user_session("listener", old, "first", "fixture", "42", "US")
    seen = []

    def run(api: Any) -> str:
        seen.append(api.label)
        if api is old:
            error = app.ApiError("token has expired")
            error.status = 401
            raise error
        return str(api.label)

    pause = _Verification()
    monkeypatch.setattr(app.asyncio, "to_thread", pause.run)
    async with asyncio.timeout(4):
        delayed = asyncio.create_task(app._run_user_api_call("listener", run, "search"))
        await pause.started.wait()
        credentials = app._user_auth_state["listener"]
        renewed = SimpleNamespace(label="renewed")
        app._commit_refreshed_session("listener", credentials, renewed, "renewed", "42", "US")
        pause.resume.set()
        assert await delayed == "renewed"
    assert seen == ["old", "renewed"]


async def test_exchange_stays_exclusive_until_blocking_call_returns(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import app

    _provider(monkeypatch, app)
    started = threading.Event()
    resume = threading.Event()
    finished = threading.Event()
    calls = []

    def exchange(_token: str) -> Any:
        calls.append(1)
        started.set()
        assert resume.wait(3)
        finished.set()
        return SimpleNamespace(
            access_token="late", user=SimpleNamespace(userId="42", countryCode="US")
        )

    app._user_auth_state["listener"] = {"refresh_token": "fixture"}
    monkeypatch.setattr(app, "AuthAPI", lambda: SimpleNamespace(refresh_token=exchange))
    monkeypatch.setattr(app, "_AUTH_TIMEOUT_SECONDS", 0.12)
    try:
        with pytest.raises(HTTPException) as timeout:
            await app._refresh_user_api("listener")
        assert timeout.value.status_code == 504
        assert started.is_set()
        with pytest.raises(HTTPException) as busy:
            await app._refresh_user_api("listener")
        assert busy.value.status_code == 503
        assert calls == [1]
        assert await app.user_auth_clear("listener") == {"success": True}
        app._store_user_session("listener", object(), "new", "other", "44", "US")
    finally:
        resume.set()
        assert await asyncio.to_thread(finished.wait, 2)
    assert app._user_auth_state["listener"]["access_token"] == "new"


async def test_restore_exchange_checks_ticket_on_the_worker(
    monkeypatch: pytest.MonkeyPatch, client: AsyncClient
) -> None:
    import app

    _provider(monkeypatch, app, expired=True)
    pause = _Verification()
    exchanges = []
    dispatched = 0

    async def hold_exchange(func: Any, *args: Any, **kwargs: Any) -> Any:
        nonlocal dispatched
        dispatched += 1
        if dispatched == 2:
            return await pause.run(func, *args, **kwargs)
        return func(*args, **kwargs)

    monkeypatch.setattr(
        app, "AuthAPI", lambda: SimpleNamespace(refresh_token=lambda _: exchanges.append(1))
    )
    monkeypatch.setattr(app.asyncio, "to_thread", hold_exchange)
    async with asyncio.timeout(4), asyncio.TaskGroup() as group:
        first = group.create_task(_restore(client, "first"))
        await pause.started.wait()
        await client.post("/user/auth/clear?user_id=listener")
        pause.resume.set()
    assert exchanges == []
    assert first.result().status_code == 409


async def test_timeout_retains_restore_exchange_until_worker_returns(
    monkeypatch: pytest.MonkeyPatch, client: AsyncClient
) -> None:
    import app

    _provider(monkeypatch, app, expired=True)
    resume = threading.Event()
    finished = threading.Event()
    calls = []

    def exchange(_token: str) -> Any:
        calls.append(1)
        assert resume.wait(3)
        finished.set()
        return SimpleNamespace(
            access_token="late", user=SimpleNamespace(userId="42", countryCode="US")
        )

    monkeypatch.setattr(app, "AuthAPI", lambda: SimpleNamespace(refresh_token=exchange))
    monkeypatch.setattr(app, "_AUTH_TIMEOUT_SECONDS", 0.12)
    try:
        assert (await _restore(client, "first")).status_code == 504
        assert (await _restore(client, "first")).status_code == 503
        assert calls == [1]
        assert (await _restore(client, "next")).status_code == 200
    finally:
        resume.set()
        assert await asyncio.to_thread(finished.wait, 2)
    assert app._get_user_api("listener").label == "next"
