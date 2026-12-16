"""Protect authenticated browse calls across expiry, reconnect and logout."""

from types import SimpleNamespace
from typing import Any

import httpx
import pytest

pytestmark = pytest.mark.anyio


class _Response(httpx.Response):
    """Use HTTPX test replies with the success flag required by tidalapi."""

    @property
    def ok(self) -> bool:
        return self.is_success


class _Provider:
    """Run the installed SDK against an in-memory HTTP boundary."""

    def __init__(self, owner: int, expired_path: str | None) -> None:
        self.owner = owner
        self.profile: int | None = None
        self.profiles = 0
        self.expired_path = expired_path
        self.exchanges = 0
        self.deadlines: list[float | None] = []

    def request(self, method: str, url: str, **kwargs: Any) -> _Response:
        self.deadlines.append(kwargs.get("timeout"))
        request = httpx.Request(method, url)
        if method.upper() == "POST":
            self.exchanges += 1
            self.owner = 43
            data = {"access_token": "changed", "token_type": "Bearer", "expires_in": 300}
            return _Response(200, json=data, request=request)
        headers = kwargs.get("headers", {})
        if (
            self.expired_path
            and url.endswith(self.expired_path)
            and headers.get("authorization") == "Bearer first"
        ):
            return _Response(401, json={"userMessage": "The token has expired."}, request=request)
        if "/pages/" in url:
            return _Response(200, json={"items": []}, request=request)
        if url.endswith("/sessions"):
            result = {"sessionId": "fixture", "countryCode": "US", "userId": self.owner}
        else:
            self.profiles += 1
            result = {
                "id": self.profile or self.owner,
                "firstName": "Sample",
                "lastName": "Listener",
            }
        return _Response(200, json=result, request=request)


def _use_provider(monkeypatch: pytest.MonkeyPatch, app: Any, provider: _Provider) -> None:
    def home(session: Any) -> Any:
        session.request.request("GET", "fixture-home")
        return SimpleNamespace(categories=[])

    def expired() -> None:
        error = app.ApiError("token has expired")
        error.status = 401
        raise error

    monkeypatch.setattr("requests.sessions.Session.request", provider.request)
    monkeypatch.setattr(app.Session, "home", home)
    api = SimpleNamespace(get_session=expired)
    app._store_user_session("listener", api, "first", "private-refresh", "42", "US")


def _renew(monkeypatch: pytest.MonkeyPatch, app: Any, owner: int) -> list[str]:
    exchanges = []

    def exchange(_token: str) -> Any:
        exchanges.append("renew")
        return SimpleNamespace(
            access_token="renewed", user=SimpleNamespace(userId=owner, countryCode="US")
        )

    fresh = SimpleNamespace(get_session=lambda: SimpleNamespace(userId=owner))
    monkeypatch.setattr(app, "AuthAPI", lambda: SimpleNamespace(refresh_token=exchange))
    monkeypatch.setattr(app, "_build_api", lambda *_args: fresh)
    return exchanges


@pytest.mark.parametrize(("session_id", "profile_id"), [(43, 43), (43, 42), (42, 43)])
async def test_rejects_wrong_browse_owner_before_publishing(
    monkeypatch: pytest.MonkeyPatch, client: httpx.AsyncClient, session_id: int, profile_id: int
) -> None:
    import app

    provider = _Provider(session_id, None)
    provider.profile = profile_id
    _use_provider(monkeypatch, app, provider)
    response = await client.get("/user/browse/home?user_id=listener")
    assert response.status_code == 401
    assert not app._browse_sessions
    assert app._user_auth_state["listener"]["tidal_user_id"] == "42"
    assert provider.profiles == int(session_id == 42)


@pytest.mark.parametrize("path", ["genres/live", "genres/sessions"])
async def test_genre_page_names_do_not_trigger_session_validation(
    monkeypatch: pytest.MonkeyPatch, client: httpx.AsyncClient, path: str
) -> None:
    import app

    _use_provider(monkeypatch, app, _Provider(42, None))
    response = await client.get(
        "/user/browse/genre-playlists", params={"user_id": "listener", "path": path}
    )
    assert response.status_code == 200
    assert response.json() == {"playlists": []}


@pytest.mark.parametrize("expired_path", ["/sessions", "/fixture-home"])
@pytest.mark.parametrize("owner", [42, 43])
async def test_renewal_uses_verified_identity_even_for_cached_session(
    monkeypatch: pytest.MonkeyPatch, client: httpx.AsyncClient, owner: int, expired_path: str
) -> None:
    import app

    provider = _Provider(42, expired_path)
    _use_provider(monkeypatch, app, provider)
    exchanges = _renew(monkeypatch, app, owner)
    if expired_path == "/fixture-home":
        await app.asyncio.to_thread(app._build_browse_session, "listener")
    response = await client.get("/user/browse/home?user_id=listener")
    assert provider.exchanges == 0
    assert exchanges == ["renew"]
    if owner == 42:
        assert response.status_code == 200
        assert response.json() == {"shelves": []}
        active = next(iter(app._browse_sessions.values()))
        assert active.user.id == 42
        assert active.refresh_token is None
        assert provider.deadlines and all(t is not None and 0 < t <= 15 for t in provider.deadlines)
    else:
        assert response.status_code == 401
        assert not app._browse_sessions
        assert "listener" not in app._user_auth_state


_ROUTES = ["home", "explore", "genres", "moods", "mixes", "genre-playlists", "playlist/p", "mix/m"]

# Cross-runtime fixture for the listener and the provider-verified account 42.
_EXPECTED_BINDING = "account.WyJsaXN0ZW5lciIsIjQyIl0"
_BINDING_HEADER = "x-soundspan-tidal-binding"


async def test_account_binding_is_one_header_safe_tuple(
    monkeypatch: pytest.MonkeyPatch, client: httpx.AsyncClient, caplog: pytest.LogCaptureFixture
) -> None:
    import app

    app._store_user_session("lístener", object(), "first", "refresh", "42", "US")
    monkeypatch.setattr(app, "_build_browse_session", lambda *_args: _session_during(lambda: None))
    reply = await client.get("/user/browse/home", params={"user_id": "lístener"})
    assert reply.status_code == 200
    binding = "account.WyJsw61zdGVuZXIiLCI0MiJd"
    assert reply.headers.get(_BINDING_HEADER) == binding
    assert binding not in reply.text + caplog.text


@pytest.mark.parametrize("endpoint", _ROUTES)
async def test_personal_replies_identify_the_connection_that_served_the_read(
    monkeypatch: pytest.MonkeyPatch, client: httpx.AsyncClient, endpoint: str
) -> None:
    import app

    app._store_user_session("listener", object(), "first", "refresh", "42", "US")
    monkeypatch.setattr(app, "_build_browse_session", lambda *_args: _session_during(lambda: None))
    reply = await client.get(
        f"/user/browse/{endpoint}", params={"user_id": "listener", "path": "Pop"}
    )
    assert reply.status_code == 200
    assert reply.headers.get(_BINDING_HEADER) == _EXPECTED_BINDING
    assert _EXPECTED_BINDING not in reply.text
    assert reply.headers.get("cache-control") == "private, no-store"


@pytest.mark.parametrize("renewed", [True, False])
async def test_legacy_binding_is_only_used_until_the_verified_id_is_saved(
    monkeypatch: pytest.MonkeyPatch, client: httpx.AsyncClient, renewed: bool
) -> None:
    import app

    def build(token: str, *_args: Any) -> Any:
        def session() -> Any:
            if renewed and token == "initial":
                error = app.ApiError("expired")
                error.status = 401
                raise error
            return SimpleNamespace(userId=42)

        return SimpleNamespace(get_session=session)

    _renew(monkeypatch, app, 42)
    monkeypatch.setattr(app, "_build_api", build)
    monkeypatch.setattr(app, "_build_browse_session", lambda *_args: _session_during(lambda: None))
    body = {
        "access_token": "initial",
        "refresh_token": "fixture",
        "user_id": "hint",
        "country_code": "US",
        "legacy_revision": "a" * 64,
    }
    restored = await client.post("/user/auth/restore?user_id=listener", json=body)
    assert restored.status_code == 200
    result = await client.get("/user/browse/home?user_id=listener")
    assert result.status_code == 200
    assert result.headers.get(_BINDING_HEADER) == (_EXPECTED_BINDING if renewed else "a" * 64)


@pytest.mark.parametrize("invalid", ["", "a" * 65, "!" * 64, "legacy\\n"])
async def test_rejects_malformed_legacy_revisions(
    client: httpx.AsyncClient, invalid: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    def unavailable(*_args: Any) -> None:
        raise AssertionError("unexpected provider call")

    monkeypatch.setattr(app, "_build_api", unavailable)
    body = {
        "access_token": "initial",
        "refresh_token": "fixture",
        "user_id": "hint",
        "country_code": "US",
        "legacy_revision": invalid,
    }
    result = await client.post("/user/auth/restore?user_id=listener", json=body)
    assert result.status_code == 422
    assert _BINDING_HEADER not in result.headers


def _session_during(change: Any) -> Any:
    def page(*_args: Any) -> Any:
        change()
        return SimpleNamespace(categories=[])

    def tracks() -> list[Any]:
        change()
        return []

    return SimpleNamespace(
        home=page,
        explore=page,
        genres=page,
        moods=page,
        mixes=page,
        page=SimpleNamespace(get=page),
        playlist=lambda _id: SimpleNamespace(id="p", tracks=tracks),
        mix=lambda _id: SimpleNamespace(id="m", items=tracks),
    )


@pytest.mark.parametrize("endpoint", _ROUTES)
@pytest.mark.parametrize("action", ["clear", "replace", "fail"])
async def test_all_personal_reads_reject_retired_or_failed_results(
    monkeypatch: pytest.MonkeyPatch,
    client: httpx.AsyncClient,
    endpoint: str,
    action: str,
    caplog: pytest.LogCaptureFixture,
) -> None:
    import app

    def change() -> None:
        if action == "clear":
            app._invalidate_user_api("listener")
        elif action == "replace":
            app._store_user_session("listener", object(), "first", "refresh", "42", "US")
        else:
            raise RuntimeError("provider-marker")

    app._store_user_session("listener", object(), "first", "refresh", "42", "US")
    monkeypatch.setattr(app, "_build_browse_session", lambda *_args: _session_during(change))
    res = await client.get(
        f"/user/browse/{endpoint}", params={"user_id": "listener", "path": "Pop"}
    )
    if action == "fail":
        assert res.status_code in (404, 500, 502)
        assert "provider-marker" not in caplog.text + res.text
    else:
        assert res.status_code == (401 if action == "clear" else 409)
        assert "shelves" not in res.text and "tracks" not in res.text
    assert _BINDING_HEADER not in res.headers


@pytest.mark.parametrize("code,expires", [(429, True), (401, False), (401, True)])
async def test_limit_retries_to_one_for_valid_token_expiry(
    monkeypatch: pytest.MonkeyPatch, client: httpx.AsyncClient, code: int, expires: bool
) -> None:
    import app

    _use_provider(monkeypatch, app, _Provider(42, None))
    exchanges = _renew(monkeypatch, app, 42)
    calls: list[bool] = []

    def reject() -> None:
        calls.append(True)
        body = {"subStatus": 11003} if expires else {"error": "denied"}
        httpx.Response(
            code, json=body, request=httpx.Request("GET", "https://example.invalid/")
        ).raise_for_status()

    monkeypatch.setattr(app, "_build_browse_session", lambda *_args: _session_during(reject))
    res = await client.get("/user/browse/home?user_id=listener")
    retry = expires and code == 401
    assert len(calls) == (2 if retry else 1)
    assert len(exchanges) == int(retry)
    assert res.status_code != 200


@pytest.mark.parametrize("retry", [False, True])
@pytest.mark.parametrize("status", [401, 403, 404])
async def test_non_expiry_error_cannot_report_on_a_replaced_session(
    client: httpx.AsyncClient, caplog: pytest.LogCaptureFixture, retry: bool, status: int
) -> None:
    import app

    calls = []

    def search(_query: str) -> None:
        calls.append(1)
        if retry and len(calls) == 1:
            error = app.ApiError("token has expired")
            error.status = 401
            raise error
        app._store_user_session("listener", object(), "second", "fixture", "43", "US")
        error = app.ApiError("provider-marker")
        error.status = status
        raise error

    api = SimpleNamespace(get_search=search, get_session=lambda: SimpleNamespace(userId=42))
    app._store_user_session("listener", api, "first", "fixture", "42", "US")
    response = await client.post("/user/search?user_id=listener", json={"query": "example"})
    assert response.status_code == 409
    assert "provider-marker" not in caplog.text + response.text
    assert len(calls) == (2 if retry else 1)


@pytest.mark.parametrize("retry", [False, True])
async def test_stale_browse_failure_cannot_become_a_mix_miss(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch, retry: bool
) -> None:
    import app

    calls = []

    def reject() -> None:
        calls.append(1)
        if retry and len(calls) == 1:
            httpx.Response(
                401,
                json={"subStatus": 11003},
                request=httpx.Request("GET", "https://example.invalid"),
            ).raise_for_status()
        app._store_user_session("listener", object(), "second", "fixture", "43", "US")
        raise RuntimeError("Not found")

    api = SimpleNamespace(get_session=lambda: SimpleNamespace(userId=42))
    app._store_user_session("listener", api, "first", "fixture", "42", "US")
    monkeypatch.setattr(app, "_build_browse_session", lambda *_args: _session_during(reject))
    response = await client.get("/user/browse/mix/a?user_id=listener")
    assert response.status_code == 409
    assert len(calls) == (2 if retry else 1)


async def test_missing_account_does_not_disclose_the_listener(client: httpx.AsyncClient) -> None:
    response = await client.get("/user/browse/home?user_id=listener-marker")
    assert response.status_code == 401
    assert "listener-marker" not in response.text


async def test_public_playlist_error_omits_provider_details(
    monkeypatch: pytest.MonkeyPatch, client: httpx.AsyncClient, caplog: pytest.LogCaptureFixture
) -> None:
    import app

    def fail() -> None:
        raise RuntimeError("provider-marker")

    monkeypatch.setattr(app, "_build_public_browse_session", lambda *_args: _session_during(fail))
    res = await client.get("/browse/playlist/fixture")
    assert res.status_code == 502
    assert "provider-marker" not in res.text + caplog.text


@pytest.mark.parametrize("public", [True, False])
async def test_browse_deadline_includes_session_setup_and_retries(
    monkeypatch: pytest.MonkeyPatch, client: httpx.AsyncClient, public: bool
) -> None:
    import app
    import tidal_browse

    _use_provider(monkeypatch, app, _Provider(42, None))
    monkeypatch.setattr(tidal_browse, "_BROWSE_TIMEOUT_SECONDS", 0.0, raising=False)

    async def stalled(*_args: Any, **_kwargs: Any) -> Any:
        await app.asyncio.sleep(0.01)
        return SimpleNamespace(categories=[])

    monkeypatch.setattr(app.asyncio, "to_thread", stalled)
    path = "/browse/playlist/example" if public else "/user/browse/home?user_id=listener"
    result = await client.get(path)
    assert result.status_code == 504
    assert (
        "timeout" in result.json()["error"].lower() or "timed out" in result.json()["error"].lower()
    )
