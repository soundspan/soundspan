"""Keep provider and listener data out of device and credential diagnostics."""

import asyncio
import json
import logging
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from httpx import AsyncClient

pytestmark = pytest.mark.anyio
_MARKER = "private-marker"
_START = {"client_id": "client-fixture", "client_secret": "fixture"}
_POLL = {**_START, "device_code": "fixture"}


def _check_logs(caplog: pytest.LogCaptureFixture, operation: str) -> None:
    records = [record for record in caplog.records if record.name == "ytmusic-streamer"]
    assert any(operation in record.getMessage() for record in records)
    for record in records:
        assert record.exc_info is None
        assert _MARKER not in record.getMessage() + repr(record.args)
    assert all(_MARKER not in repr(vars(record)) for record in caplog.records)


@pytest.mark.parametrize("existing", [True, False])
async def test_exchange_leaves_credentials_unchanged_until_backend_save(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
    existing: bool,
) -> None:
    import app

    monkeypatch.setattr(app, "DATA_PATH", tmp_path)
    caplog.set_level(logging.INFO, logger="ytmusic-streamer")
    previous = (
        {"oauth_listener.json": "previous", "client_creds_listener.json": "unchanged"}
        if existing
        else {}
    )
    for name, data in previous.items():
        await asyncio.to_thread((tmp_path / name).write_text, data)
    token = {"access_token": _MARKER, "refresh_token": "synthetic"}
    oauth = SimpleNamespace(token_from_code=lambda _code: token)
    monkeypatch.setattr(app, "OAuthCredentials", lambda **_kwargs: oauth)

    response = await client.post("/auth/device-code/exchange", json=_POLL)
    assert response.status_code == 200
    assert response.json()["status"] == "success"
    assert json.loads(response.json()["oauth_json"]) == token
    assert (
        await asyncio.to_thread(
            lambda: {path.name: path.read_text() for path in tmp_path.iterdir()}
        )
        == previous
    )
    assert all(_MARKER not in repr(vars(record)) for record in caplog.records)


@pytest.mark.parametrize(
    ("outcome", "status"),
    [
        ("slow_down", "pending"),
        ("authorization_pending", "pending"),
        ("access_denied", "error"),
        ("blank", "error"),
        ("too_large", "error"),
        ("large_client", "error"),
        ("not_json", "error"),
    ],
)
async def test_exchange_preserves_delays_and_rejects_unusable_grants(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    outcome: str,
    status: str,
) -> None:
    import app

    monkeypatch.setattr(app, "DATA_PATH", tmp_path)
    request = {**_POLL}
    token: dict[str, object] = {"error": outcome}
    if outcome == "blank":
        token = {"access_token": " "}
    elif outcome == "too_large":
        token = {"access_token": "x" * 1_048_576}
    elif outcome == "large_client":
        token = {"access_token": _MARKER}
        request["client_secret"] = "x" * 1_048_576
    elif outcome == "not_json":
        token = {"access_token": _MARKER, "extra": float("nan")}
    oauth = SimpleNamespace(token_from_code=lambda _code: token)
    monkeypatch.setattr(app, "OAuthCredentials", lambda **_kwargs: oauth)

    response = await client.post("/auth/device-code/exchange", json=request)
    assert response.status_code == 200
    assert response.json()["status"] == status
    if status == "pending":
        assert response.json()["error"] == outcome
    assert "oauth_json" not in response.json()
    assert not await asyncio.to_thread(lambda: list(tmp_path.iterdir()))


async def test_only_the_caller_receives_codes(
    client: AsyncClient,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import app

    caplog.set_level(logging.INFO, logger="ytmusic-streamer")
    data = {
        "device_code": _MARKER,
        "user_code": _MARKER,
        "verification_url": "https://www.google.com/device",
    }
    oauth = SimpleNamespace(get_code=lambda: data)
    monkeypatch.setattr(app, "OAuthCredentials", lambda **_kwargs: oauth)
    response = await client.post("/auth/device-code", json=_START)
    assert response.status_code == 200
    assert response.json()["user_code"] == _MARKER
    assert response.json()["device_code"] == _MARKER
    _check_logs(caplog, "Device code flow initiated")


@pytest.mark.parametrize(
    ("code", "message"),
    [
        (_MARKER, "Authorization failed. Please try again."),
        (
            "access_denied",
            "Access was denied. Please try again and click 'Allow' on the Google page.",
        ),
    ],
)
async def test_poll_returns_only_known_messages(
    client: AsyncClient,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
    code: str,
    message: str,
) -> None:
    import app

    oauth = SimpleNamespace(
        token_from_code=lambda _code: {"error": code, "error_description": _MARKER}
    )
    monkeypatch.setattr(app, "OAuthCredentials", lambda **_kwargs: oauth)
    response = await client.post("/auth/device-code/poll?user_id=listener", json=_POLL)
    assert response.status_code == 200
    assert response.json() == {"status": "error", "error": message}
    _check_logs(caplog, "Device code poll rejected")


@pytest.mark.parametrize("outcome", ["authorization_pending", "slow_down"])
async def test_known_poll_delays_are_preserved(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    outcome: str,
) -> None:
    import app

    oauth = SimpleNamespace(token_from_code=lambda _code: {"error": outcome})
    monkeypatch.setattr(app, "OAuthCredentials", lambda **_kwargs: oauth)
    response = await client.post("/auth/device-code/poll?user_id=listener", json=_POLL)
    assert response.json() == {"status": "pending", "error": outcome}


async def test_client_creation_failure_logs_safe_cause(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    import app

    monkeypatch.setattr(app, "DATA_PATH", tmp_path)
    (tmp_path / "oauth_listener.json").write_text("{}", encoding="utf-8")
    closes = []
    session = SimpleNamespace(close=lambda: closes.append(True))
    monkeypatch.setattr(app, "_build_ytmusic_requests_session", lambda: session)

    def fail(*_args: Any, **_kwargs: Any) -> None:
        raise ValueError(_MARKER)

    monkeypatch.setattr(app, "YTMusic", fail)
    response = await client.get("/auth/status?user_id=listener")
    assert response.json() == {
        "authenticated": False,
        "reason": "Stored credentials failed to load",
    }
    assert closes == [True]
    assert len([record for record in caplog.records if record.name == "ytmusic-streamer"]) == 1
    assert "ValueError" in caplog.text
    _check_logs(caplog, "Stored credentials failed to load")
    assert "user_id=listener" in caplog.text


class _Expired(RuntimeError):
    status_code = 401


async def test_retry_does_not_log_raw_provider_error(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    import app

    clients = iter(["old", "new"])
    monkeypatch.setattr(app, "_get_ytmusic", lambda _listener: next(clients))

    def use_client(client: str) -> str:
        if client == "old":
            raise _Expired(_MARKER)
        return client

    assert app._run_ytmusic_with_auth_retry(_MARKER, _MARKER, use_client) == "new"
    _check_logs(caplog, "retrying once")
    assert "_Expired" in caplog.text and "status=401" in caplog.text


async def test_late_failure_observed_without_the_worker_exception(
    caplog: pytest.LogCaptureFixture,
) -> None:
    import ytmusic_auth as auth

    async def fail() -> None:
        raise OSError(_MARKER)

    task = asyncio.create_task(fail())
    await asyncio.wait({task})
    auth._retained_credential_mutation_contexts[task] = 3
    auth._late_credential_mutation_tasks.add(task)
    auth._consume_retained_credential_mutation_task(task)
    assert task not in auth._retained_credential_mutation_contexts
    _check_logs(caplog, "failed after timeout")
    assert "OSError" in caplog.text


async def test_cancelled_write_logs_only_the_event(
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import ytmusic_auth as auth

    async def fail() -> None:
        raise OSError(_MARKER)

    task = asyncio.create_task(fail())
    await asyncio.wait({task})

    async def cancelled(_task: asyncio.Task[None]) -> asyncio.CancelledError:
        return asyncio.CancelledError()

    monkeypatch.setattr(auth, "_wait_for_retained_task", cancelled)
    with pytest.raises(asyncio.CancelledError):
        await auth._await_retained_task(task, "Credential write cancelled")
    _check_logs(caplog, "Credential write cancelled")
    assert "OSError" in caplog.text


@pytest.mark.parametrize("mode", ["native", "auto"])
async def test_only_auto_can_retry_the_tv_client(
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
    mode: str,
) -> None:
    import app

    monkeypatch.setattr(app, "SEARCH_MODE", mode)
    clients = iter(["native", "tv"])
    monkeypatch.setattr(app, "_get_ytmusic", lambda _listener: next(clients))

    def use_client(client: str) -> str:
        if client == "native":

            class Rejected(RuntimeError):
                response = SimpleNamespace(status_code=400, text="invalid argument")

            raise Rejected(_MARKER)
        return client

    if mode == "auto":
        assert app._run_ytmusic_with_auth_retry(_MARKER, _MARKER, use_client) == "tv"
        assert _MARKER in app._ytmusic_auto_tv_fallback_users
        _check_logs(caplog, "TV fallback")
        assert "Rejected" in caplog.text
    else:
        with pytest.raises(RuntimeError, match=_MARKER):
            app._run_ytmusic_with_auth_retry(_MARKER, _MARKER, use_client)
        assert _MARKER not in app._ytmusic_auto_tv_fallback_users


async def test_second_auth_failure_is_terminal(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    import app
    from fastapi import HTTPException

    attempts = []
    monkeypatch.setattr(app, "_get_ytmusic", lambda _listener: object())

    def fail(_client: Any) -> None:
        attempts.append(True)
        raise _Expired(_MARKER)

    with pytest.raises(HTTPException) as error:
        app._run_ytmusic_with_auth_retry(_MARKER, _MARKER, fail)
    assert error.value.status_code == 401
    assert len(attempts) == 2
    _check_logs(caplog, "retrying once")
    assert "_Expired" in caplog.text and "status=401" in caplog.text


@pytest.mark.parametrize(
    "token",
    [
        None,
        [_MARKER],
        {},
        {"access_token": None},
        {"access_token": " "},
        {"access_token": [_MARKER]},
        {"error_description": _MARKER},
        {"access_token": _MARKER, "malformed": object()},
        {"access_token": _MARKER, "expires_in": float("nan")},
    ],
)
async def test_partial_poll_cannot_replace_credentials(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    tmp_path: Path,
    token: object,
) -> None:
    import app

    monkeypatch.setattr(app, "DATA_PATH", tmp_path)
    stored = tmp_path / "oauth_listener.json"
    stored.write_text("previous")
    oauth = SimpleNamespace(token_from_code=lambda _code: token)
    monkeypatch.setattr(app, "OAuthCredentials", lambda **_kwargs: oauth)
    response = await client.post("/auth/device-code/poll?user_id=listener", json=_POLL)
    assert response.status_code == 200
    assert response.json() == {
        "status": "error",
        "error": "Authorization failed. Please try again.",
    }
    assert stored.read_text() == "previous"
    assert not (tmp_path / "client_creds_listener.json").exists()
    _check_logs(caplog, "Device code poll rejected")


@pytest.mark.parametrize("indeterminate", [True, False])
async def test_storage_failure_stops_polling_unless_mutation_is_unsettled(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    tmp_path: Path,
    indeterminate: bool,
) -> None:
    import app
    from fastapi import HTTPException

    monkeypatch.setattr(app, "DATA_PATH", tmp_path)
    oauth = SimpleNamespace(token_from_code=lambda _code: {"access_token": _MARKER})
    monkeypatch.setattr(app, "OAuthCredentials", lambda **_kwargs: oauth)

    def fail(*_args: Any) -> None:
        if indeterminate:
            raise HTTPException(status_code=503, detail="Credential update temporarily unavailable")
        raise OSError(_MARKER)

    monkeypatch.setattr(app, "_write_credential_files", fail)
    response = await client.post("/auth/device-code/poll?user_id=listener", json=_POLL)
    assert _MARKER not in response.text + caplog.text
    assert not await asyncio.to_thread(lambda: list(tmp_path.iterdir()))
    if indeterminate:
        assert response.status_code == 503
    else:
        assert response.status_code == 200
        assert response.json() == {
            "status": "error",
            "error": "Authorization failed. Please try again.",
        }
        _check_logs(caplog, "Device code poll rejected")
        assert "OSError" in caplog.text


async def test_delayed_exchange_can_signal_backoff_by_exception(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    import app

    def fail(_code: str) -> None:
        raise RuntimeError("slow_down")

    monkeypatch.setattr(
        app, "OAuthCredentials", lambda **_kwargs: SimpleNamespace(token_from_code=fail)
    )
    response = await client.post("/auth/device-code/poll?user_id=listener", json=_POLL)
    assert response.json() == {"status": "pending", "error": "slow_down"}
    _check_logs(caplog, "RuntimeError")
    assert all("slow_down" not in repr(vars(record)) for record in caplog.records)
    assert _MARKER not in response.text + caplog.text


@pytest.mark.parametrize("reason", ["access_denied", "invalid_grant", _MARKER])
async def test_poll_logs_exception_class_and_maps_known_errors(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    reason: str,
) -> None:
    import app

    def fail(_code: str) -> None:
        raise RuntimeError(reason)

    monkeypatch.setattr(
        app, "OAuthCredentials", lambda **_kwargs: SimpleNamespace(token_from_code=fail)
    )
    response = await client.post("/auth/device-code/poll?user_id=listener", json=_POLL)
    assert _MARKER not in response.text + caplog.text
    assert "RuntimeError" in caplog.text
    assert all(reason not in repr(vars(record)) for record in caplog.records)
    if reason == _MARKER:
        assert response.status_code == 500
        _check_logs(caplog, "Failed to poll device code")
    else:
        assert response.status_code == 200
        assert response.json().get("status") == "error"
        _check_logs(caplog, "Device code poll rejected")


async def test_invalid_grant_text_retries_once(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    from unittest.mock import Mock

    import app
    from fastapi import HTTPException

    monkeypatch.setattr(app, "_get_ytmusic", lambda _listener: object())
    fail = Mock(side_effect=RuntimeError("invalid_grant"))
    with pytest.raises(HTTPException) as error:
        app._run_ytmusic_with_auth_retry("listener", "library", fail)
    assert error.value.status_code == 401 and fail.call_count == 2
    _check_logs(caplog, "retrying once")
    assert "RuntimeError" in caplog.text
    assert all("invalid_grant" not in repr(vars(record)) for record in caplog.records)
