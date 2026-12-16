"""Use the installed tiddl client with synthetic HTTP responses and an isolated cache."""

from __future__ import annotations

import asyncio
import sys
import threading
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import httpx
import pytest
import requests
from urllib3 import HTTPConnectionPool
from urllib3.exceptions import ReadTimeoutError

pytestmark = pytest.mark.anyio


@pytest.fixture()
async def sdk(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> AsyncIterator[tuple[Any, httpx.AsyncClient]]:
    """Load the installed dependency only for these contract tests."""
    monkeypatch.setenv("TIDDL_PATH", str(tmp_path))
    monkeypatch.setenv("TIDDL_AUTH", "test-client;test-credential")

    def offline(*_args: Any, **_kwargs: Any) -> None:
        pytest.fail("Unexpected network request")

    monkeypatch.setattr("requests.adapters.HTTPAdapter.send", offline)
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", offline)
    with patch.dict(sys.modules):
        for name in tuple(sys.modules):
            if name == "tiddl" or name.startswith("tiddl."):
                del sys.modules[name]
        import app

        transport = httpx.ASGITransport(app=app.app)
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://test",
            headers={"x-internal-secret": "test-internal-secret-value"},
        ) as client:
            yield app, client


def _session() -> dict[str, Any]:
    return {
        "sessionId": "fixture",
        "userId": 42,
        "countryCode": "US",
        "channelId": 1,
        "partnerId": 2,
        "client": {
            "id": 3,
            "name": "example",
            "authorizedForOffline": False,
            "authorizedForOfflineDate": None,
        },
    }


def _invalid_json() -> None:
    raise requests.exceptions.JSONDecodeError("Bad reply", "invalid-marker", 0)


def _direct_timeout(*_args: Any, **_kwargs: Any) -> None:
    raise requests.exceptions.ReadTimeout("private-marker")


def _body_timeout(*_args: Any, **_kwargs: Any) -> None:
    class StalledBody:
        def stream(self, *_args: Any, **_kwargs: Any) -> None:
            raise ReadTimeoutError(HTTPConnectionPool("example.invalid"), "/", "private-marker")

    response = requests.Response()
    response.status_code = 200
    response.raw = StalledBody()
    _ = response.content


async def test_primary_session_requests_have_socket_timeouts(
    sdk: tuple[Any, httpx.AsyncClient], monkeypatch: pytest.MonkeyPatch
) -> None:
    _app, client = sdk
    timeouts: list[float | None] = []

    def send(_self: Any, _method: str, _url: str, **kwargs: Any) -> Any:
        timeouts.append(kwargs.get("timeout"))
        return SimpleNamespace(status_code=200, from_cache=False, json=_session)

    monkeypatch.setattr("requests_cache.CachedSession.request", send)
    response = await client.post(
        "/auth/session", json={"access_token": "fixture", "user_id": "42", "country_code": "US"}
    )
    assert response.status_code == 200
    assert len(timeouts) == 1
    assert timeouts[0] is not None and 0 < timeouts[0] <= 30


async def test_retired_validation_does_not_start_more_http_retries(
    sdk: tuple[Any, httpx.AsyncClient], monkeypatch: pytest.MonkeyPatch
) -> None:
    app, client = sdk
    started = threading.Event()
    release = threading.Event()
    finished = threading.Event()
    calls: list[str] = []

    def send(_self: Any, method: str, _url: str, **_kwargs: Any) -> Any:
        calls.append(method)
        return SimpleNamespace(status_code=200, from_cache=False, json=_invalid_json)

    def pause(_seconds: float) -> None:
        started.set()
        assert release.wait(3)

    def read() -> Any:
        try:
            return provider.get_session()
        finally:
            finished.set()

    monkeypatch.setattr("requests_cache.CachedSession.request", send)
    monkeypatch.setattr("tiddl.core.api.client.sleep", pause)
    provider = app._build_api("fixture", "42", "US")
    app._store_user_session(
        "listener", SimpleNamespace(get_session=read), "fixture", "refresh", "42", "US"
    )

    def expired(*_args: Any) -> Any:
        request = httpx.Request("GET", "https://example.invalid")
        httpx.Response(401, json={"subStatus": 11003}, request=request).raise_for_status()

    monkeypatch.setattr(app, "_build_browse_session", expired)
    monkeypatch.setattr(app, "_BROWSE_TIMEOUT_SECONDS", 0.2, raising=False)
    try:
        response = await client.get("/user/browse/home?user_id=listener")
        assert started.is_set()
        assert response.status_code == 504
    finally:
        release.set()
    assert await asyncio.to_thread(finished.wait, 3)
    assert calls == ["GET"]
    assert app._user_auth_state["listener"]["tidal_user_id"] == "42"


@pytest.mark.parametrize("unavailable", [_direct_timeout, _body_timeout])
@pytest.mark.parametrize(
    "path",
    [
        "/user/browse/home?user_id=listener",
        "/user/browse/mix/a?user_id=listener",
        "/browse/playlist/public",
    ],
)
async def test_browse_socket_timeout_reports_a_deadline(
    sdk: tuple[Any, httpx.AsyncClient],
    monkeypatch: pytest.MonkeyPatch,
    path: str,
    unavailable: Callable[..., None],
) -> None:
    app, client = sdk

    monkeypatch.setattr("requests.sessions.Session.request", unavailable)
    app._store_user_session("listener", object(), "first", "second", "42", "US")
    result = await client.get(path)
    assert result.status_code == 504
    assert "private-marker" not in result.text
    assert app._user_auth_state["listener"]["tidal_user_id"] == "42"


def _token() -> dict[str, Any]:
    profile = dict.fromkeys(
        [
            "fullName",
            "firstName",
            "lastName",
            "nickname",
            "address",
            "city",
            "postalcode",
            "usState",
            "phoneNumber",
            "birthday",
        ]
    )
    user = dict(
        profile,
        userId=42,
        countryCode="US",
        username="listener",
        email="fixture@example.invalid",
        created=1,
        updated=2,
        accountLinkCreated=False,
        emailVerified=True,
        newUser=False,
        channelId=1,
        parentId=1,
        acceptedEULA=True,
    )
    return {
        "user": user,
        "scope": "r_usr",
        "clientName": "fixture",
        "token_type": "Bearer",
        "access_token": "new-access",
        "expires_in": 60,
        "user_id": 42,
        "refresh_token": "new-refresh",
    }


class _OAuth:
    """Collect only synthetic transport parameters, never a raw credential."""

    def __init__(self, status: int = 200) -> None:
        self.status = status
        self.timeouts: list[float | None] = []
        self.forms: list[dict[str, str]] = []
        self.auth: list[bool] = []

    def response(self, request: httpx.Request) -> httpx.Response:
        self.forms.append(dict(httpx.QueryParams(request.content)))
        self.auth.append("authorization" in request.headers)
        data: dict[str, Any]
        if self.status != 200:
            data = {
                "error": "authorization_pending",
                "sub_status": "1002",
                "error_description": "provider-marker",
            }
        elif request.url.path.endswith("/device_authorization"):
            data = {
                "deviceCode": "device",
                "userCode": "user",
                "verificationUri": "tidal.com",
                "verificationUriComplete": "tidal.com/go",
                "expiresIn": 60,
                "interval": 5,
            }
        else:
            data = _token()
        return httpx.Response(self.status, json=data, request=request)

    def install(self, monkeypatch: pytest.MonkeyPatch) -> None:
        def old(_client: Any, method: str, url: str, **kwargs: Any) -> httpx.Response:
            self.timeouts.append(kwargs.get("timeout"))
            return self.response(httpx.Request(method, url, data=kwargs["data"]))

        def send(_transport: Any, request: httpx.Request) -> httpx.Response:
            self.timeouts.append(request.extensions["timeout"]["read"])
            return self.response(request)

        monkeypatch.setattr("requests.sessions.Session.request", old)
        monkeypatch.setattr(httpx.HTTPTransport, "handle_request", send)


@pytest.mark.parametrize(
    ("path", "body", "grant"),
    [
        ("device", {}, None),
        ("token", {"device_code": "fixture"}, "urn:ietf:params:oauth:grant-type:device_code"),
        ("refresh", {"refresh_token": "fixture"}, "refresh_token"),
    ],
)
async def test_oauth_posts_are_bounded_without_changing_grants(
    sdk: tuple[Any, httpx.AsyncClient],
    monkeypatch: pytest.MonkeyPatch,
    path: str,
    body: dict[str, str],
    grant: str | None,
) -> None:
    _app, client = sdk
    provider = _OAuth()
    provider.install(monkeypatch)
    response = await client.post(f"/auth/{path}", json=body)
    assert response.status_code == 200
    assert len(provider.timeouts) == 1
    assert provider.timeouts[0] is not None and 0 < provider.timeouts[0] <= 30
    expected = {"client_id": "test-client", "scope": "r_usr+w_usr+w_sub", **body}
    if grant:
        expected["grant_type"] = grant
    assert provider.forms == [expected]
    assert provider.auth == [bool(grant)]
    result = response.json()
    if path == "device":
        assert result["user_code"] == "user"
    else:
        assert result["user_id"] == "42"


async def test_pending_poll_does_not_return_provider_descriptions(
    sdk: tuple[Any, httpx.AsyncClient],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    _app, client = sdk
    provider = _OAuth(400)
    provider.install(monkeypatch)
    response = await client.post("/auth/token", json={"device_code": "fixture"})
    assert response.status_code == 428
    assert "provider-marker" not in response.text + caplog.text
    assert len(provider.timeouts) == 1


@pytest.mark.parametrize(
    ("path", "body"),
    [
        ("device", {}),
        ("token", {"device_code": "sample"}),
        ("refresh", {"refresh_token": "sample"}),
    ],
)
async def test_invalid_grant_payload_does_not_reach_logs(
    sdk: tuple[Any, httpx.AsyncClient],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    path: str,
    body: dict[str, str],
) -> None:
    _app, client = sdk
    provider = _OAuth()
    monkeypatch.setattr(
        provider,
        "response",
        lambda req: httpx.Response(200, json={"access_token": "private-marker"}, request=req),
    )
    provider.install(monkeypatch)
    response = await client.post(f"/auth/{path}", json=body)
    assert response.status_code == 500
    assert "private-marker" not in caplog.text + response.text
    assert "TIDAL" in caplog.text


async def test_session_failures_keep_provider_body_out_of_logs(
    sdk: tuple[Any, httpx.AsyncClient],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    _app, client = sdk

    def send(*_args: Any, **_kwargs: Any) -> Any:
        data = {"status": 401, "subStatus": "11003", "userMessage": "private-marker"}
        return SimpleNamespace(status_code=401, from_cache=False, json=lambda: data)

    monkeypatch.setattr("requests_cache.CachedSession.request", send)
    response = await client.post(
        "/auth/session", json={"access_token": "test", "country_code": "US", "user_id": "42"}
    )
    assert response.status_code == 401
    assert "private-marker" not in caplog.text + response.text


@pytest.mark.parametrize(
    ("status", "substatus", "message", "expired"),
    [
        (401, "11003", "private-marker", True),
        (401, 0, "Token has expired, private-marker", True),
        (401, "other", "expired on time private-marker", True),
        (401, "0", "private-marker", False),
        (403, "11003", "private-marker", False),
    ],
)
async def test_expiry_classification_survives_redaction(
    sdk: tuple[Any, httpx.AsyncClient],
    monkeypatch: pytest.MonkeyPatch,
    status: int,
    substatus: str | int,
    message: str,
    expired: bool,
) -> None:
    app, _client = sdk

    def send(*_args: Any, **_kwargs: Any) -> Any:
        data = {"status": status, "subStatus": substatus, "userMessage": message}
        return SimpleNamespace(status_code=status, from_cache=False, json=lambda: data)

    monkeypatch.setattr("requests_cache.CachedSession.request", send)
    api = app._build_api("fixture", "42", "US")
    with pytest.raises(app.ApiError) as raised:
        await asyncio.to_thread(api.get_session)
    assert raised.value.status == status
    assert app._is_token_expired_error(raised.value) is expired
    assert "private-marker" not in str(raised.value)


@pytest.mark.parametrize("unavailable", [_direct_timeout, _body_timeout])
async def test_verification_timeout_does_not_clear_a_renewing_listener(
    sdk: tuple[Any, httpx.AsyncClient],
    monkeypatch: pytest.MonkeyPatch,
    unavailable: Callable[..., None],
) -> None:
    from fastapi import HTTPException

    app, _client = sdk
    provider = _OAuth()
    provider.install(monkeypatch)

    monkeypatch.setattr("requests_cache.CachedSession.request", unavailable)
    app._store_user_session("listener", object(), "first", "second", "42", "US")
    app._user_apis.pop("listener")
    with pytest.raises(HTTPException) as error:
        await app._refresh_user_api("listener")
    assert error.value.status_code == 504
    assert app._user_auth_state["listener"]["tidal_user_id"] == "42"


@pytest.mark.parametrize("status", [403, 429, 503])
async def test_non_oauth_http_error_is_not_device_approval_pending(
    sdk: tuple[Any, httpx.AsyncClient], monkeypatch: pytest.MonkeyPatch, status: int
) -> None:
    _app, client = sdk
    provider = _OAuth()
    monkeypatch.setattr(
        provider, "response", lambda req: httpx.Response(status, text="unavailable", request=req)
    )
    provider.install(monkeypatch)
    response = await client.post("/auth/token", json={"device_code": "fixture"})
    assert response.status_code == 500
    assert len(provider.timeouts) == 1


def _saved() -> dict[str, str]:
    return {"access_token": "fixture", "user_id": "42", "country_code": "US"}


async def _restore(client: httpx.AsyncClient) -> httpx.Response:
    return await client.post(
        "/user/auth/restore?user_id=listener", json={**_saved(), "refresh_token": "fixture"}
    )


async def test_retired_restore_cannot_retry_provider_calls(
    sdk: tuple[Any, httpx.AsyncClient], monkeypatch: pytest.MonkeyPatch
) -> None:
    app, client = sdk
    started, release = threading.Event(), threading.Event()
    calls: list[str] = []

    def send(_self: Any, method: str, _url: str, **_kwargs: Any) -> Any:
        calls.append(method)
        return SimpleNamespace(status_code=200, from_cache=False, json=_invalid_json)

    def pause(_seconds: float) -> None:
        started.set()
        assert release.wait(3)

    monkeypatch.setattr("requests_cache.CachedSession.request", send)
    monkeypatch.setattr("tiddl.core.api.client.sleep", pause)
    async with asyncio.timeout(5), asyncio.TaskGroup() as group:
        pending = group.create_task(_restore(client))
        try:
            assert await asyncio.to_thread(started.wait, 3)
            assert (await client.post("/user/auth/clear?user_id=listener")).status_code == 200
        finally:
            release.set()
    assert calls == ["GET"]
    assert pending.result().status_code == 409
    assert not app._user_auth_state


@pytest.mark.parametrize("status", [403, 429, 503])
async def test_non_auth_session_failures_do_not_use_refresh_credentials(
    sdk: tuple[Any, httpx.AsyncClient],
    monkeypatch: pytest.MonkeyPatch,
    status: int,
    caplog: pytest.LogCaptureFixture,
) -> None:
    app, client = sdk
    provider = _OAuth()
    provider.install(monkeypatch)

    def send(*_args: Any, **_kwargs: Any) -> Any:
        return SimpleNamespace(
            status_code=status, from_cache=False, json=lambda: {"error": "private-marker"}
        )

    monkeypatch.setattr("requests_cache.CachedSession.request", send)
    restored = await _restore(client)
    checked = await client.post("/auth/session", json=_saved())
    assert not provider.timeouts
    assert restored.status_code == checked.status_code == 502
    assert not app._user_auth_state
    assert "private-marker" not in restored.text + checked.text + caplog.text


@pytest.mark.parametrize("stage", ["session", "grant", "connection"])
async def test_outage_does_not_clear_a_renewing_listener(
    sdk: tuple[Any, httpx.AsyncClient], monkeypatch: pytest.MonkeyPatch, stage: str
) -> None:
    from fastapi import HTTPException

    app, _client = sdk
    provider = _OAuth(503 if stage == "grant" else 200)
    provider.install(monkeypatch)

    def send(*_args: Any, **_kwargs: Any) -> Any:
        if stage == "connection":
            raise requests.exceptions.ConnectionError("fixture")
        return SimpleNamespace(
            status_code=503, from_cache=False, json=lambda: {"error": "unavailable"}
        )

    monkeypatch.setattr("requests_cache.CachedSession.request", send)
    app._store_user_session("listener", object(), "first", "second", "42", "US")
    app._user_apis.pop("listener")
    with pytest.raises(HTTPException) as error:
        await app._refresh_user_api("listener")
    assert error.value.status_code == 502
    assert app._user_auth_state["listener"]["tidal_user_id"] == "42"


@pytest.mark.parametrize(
    ("reason", "status", "public_code"),
    [
        ("authorization_pending", 428, "authorization_pending"),
        ("slow_down", 428, "slow_down"),
        ("access_denied", 400, "authorization_failed"),
        ("expired_token", 400, "authorization_failed"),
        ("invalid_client", 400, "authorization_failed"),
        ("rate_limited", 400, "authorization_failed"),
        ("private-marker", 400, "authorization_failed"),
    ],
)
async def test_only_pending_and_slow_down_allow_another_device_poll(
    sdk: tuple[Any, httpx.AsyncClient],
    monkeypatch: pytest.MonkeyPatch,
    reason: str,
    status: int,
    public_code: str,
    caplog: pytest.LogCaptureFixture,
) -> None:
    _app, client = sdk
    provider = _OAuth()
    code = 429 if reason == "rate_limited" else 400
    payload = {"error": reason, "error_description": "private-marker"}
    monkeypatch.setattr(
        provider, "response", lambda req: httpx.Response(code, json=payload, request=req)
    )
    provider.install(monkeypatch)
    response = await client.post("/auth/token", json={"device_code": "fixture"})
    assert response.status_code == status
    assert response.json() == {"error": public_code}
    assert "private-marker" not in response.text + caplog.text
    assert len(provider.timeouts) == 1
