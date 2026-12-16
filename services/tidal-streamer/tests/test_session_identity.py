"""Verify provider identity at the point where a listener can acquire a session."""

from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import HTTPException
from httpx import AsyncClient

pytestmark = pytest.mark.anyio


def _install_provider(
    monkeypatch: pytest.MonkeyPatch, app: Any, saved: Any, token: Any, renewed: Any
) -> None:
    def build(access: str, account: str, _country: str) -> Any:
        def session() -> Any:
            if access == "initial" and saved == "expired":
                error = app.ApiError("expired")
                error.status = 401
                raise error
            return SimpleNamespace(userId=saved if access == "initial" else renewed)

        return SimpleNamespace(get_session=session, owner=account)

    response = SimpleNamespace(
        access_token="private-renewed", user=SimpleNamespace(userId=token, countryCode="US")
    )
    monkeypatch.setattr(app, "_build_api", build)
    monkeypatch.setattr(app, "AuthAPI", lambda: SimpleNamespace(refresh_token=lambda _: response))


async def _restore(client: AsyncClient, *, legacy: bool = False) -> Any:
    body = {
        "access_token": "initial",
        "refresh_token": "private-refresh",
        "user_id": "legacy" if legacy else "42",
        "country_code": "US",
    }
    if not legacy:
        body["expected_user_id"] = "42"
    return await client.post("/user/auth/restore?user_id=listener", json=body)


@pytest.mark.parametrize(
    ("saved", "token", "renewed"),
    [
        (43, 42, 42),
        (None, 42, 42),
        (True, 42, 42),
        ("", 42, 42),
        ("expired", 43, 43),
        ("expired", 42, 43),
        ("expired", 43, 42),
    ],
)
async def test_mismatch_cannot_publish_another_account(
    monkeypatch: pytest.MonkeyPatch,
    client: AsyncClient,
    caplog: pytest.LogCaptureFixture,
    saved: Any,
    token: Any,
    renewed: Any,
) -> None:
    import app

    _install_provider(monkeypatch, app, saved, token, renewed)
    response = await _restore(client)
    status = await client.get("/user/auth/status?user_id=listener")
    assert response.status_code == 401
    assert status.json() == {"authenticated": False, "user_id": "listener"}
    assert "private-" not in response.text + status.text + caplog.text
    assert "listener" not in app._user_auth_state


@pytest.mark.parametrize("saved", [42, "expired"])
@pytest.mark.parametrize("legacy", [True, False])
async def test_session_uses_the_verified_provider_id(
    monkeypatch: pytest.MonkeyPatch, client: AsyncClient, saved: Any, legacy: bool
) -> None:
    import app

    _install_provider(monkeypatch, app, saved, 42, 42)
    response = await _restore(client, legacy=legacy)
    assert response.status_code == 200
    assert response.json()["user_id"] == "42"
    assert app._get_user_api("listener").owner == "42"
    status = await client.get("/user/auth/status?user_id=listener")
    assert status.json() == {"authenticated": True, "user_id": "listener", "tidal_user_id": "42"}


@pytest.mark.parametrize("saved", [43, "expired"])
async def test_rejected_restore_preserves_an_existing_connection(
    monkeypatch: pytest.MonkeyPatch, client: AsyncClient, saved: Any
) -> None:
    import app

    _install_provider(monkeypatch, app, 42, 42, 42)
    assert (await _restore(client)).status_code == 200
    original = app._get_user_api("listener")
    _install_provider(monkeypatch, app, saved, 43, 43)
    assert (await _restore(client)).status_code == 401
    assert app._get_user_api("listener") is original


@pytest.mark.parametrize(("token", "renewed"), [(43, 43), (42, 43), (43, 42)])
async def test_renewal_cannot_switch_to_another_provider_account(
    monkeypatch: pytest.MonkeyPatch, client: AsyncClient, token: int, renewed: int
) -> None:
    import app

    _install_provider(monkeypatch, app, 42, 42, 42)
    assert (await _restore(client)).status_code == 200
    _install_provider(monkeypatch, app, "expired", token, renewed)
    app._user_apis.pop("listener")
    with pytest.raises(HTTPException) as rejected:
        await app._refresh_user_api("listener")
    assert rejected.value.status_code == 401
    assert "listener" not in app._user_apis
    assert "listener" not in app._user_auth_state


async def test_session_recheck_cannot_validate_a_different_account(
    monkeypatch: pytest.MonkeyPatch,
    client: AsyncClient,
) -> None:
    import app

    _install_provider(monkeypatch, app, 42, 42, 42)
    assert (await _restore(client)).status_code == 200
    app._get_user_api("listener").get_session = lambda: SimpleNamespace(userId=43)
    with pytest.raises(HTTPException) as rejected:
        await app._refresh_user_api("listener")
    assert rejected.value.status_code == 401
    assert "listener" not in app._user_apis
