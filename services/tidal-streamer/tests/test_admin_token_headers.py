"""Future admin endpoint contract for TIDAL credentials in request headers."""

from __future__ import annotations

import logging
import types
from typing import Any

import pytest
from httpx import AsyncClient


def _stub_api() -> types.SimpleNamespace:
    """Return the minimal TIDAL API surface exercised by these tests."""
    return types.SimpleNamespace(
        get_search=lambda q: types.SimpleNamespace(
            tracks=types.SimpleNamespace(items=[]),
            albums=types.SimpleNamespace(items=[]),
            artists=types.SimpleNamespace(items=[]),
        ),
        get_album=lambda album_id: types.SimpleNamespace(
            title="Album",
            artist=types.SimpleNamespace(name="Artist"),
            cover=None,
        ),
        get_album_items=lambda album_id, limit=100, offset=0: types.SimpleNamespace(
            items=[], limit=100, totalNumberOfItems=0
        ),
    )


@pytest.fixture()
def api_recorder(monkeypatch: pytest.MonkeyPatch) -> Any:
    """Record credentials passed to the TIDAL API factory and stub downloads."""
    import app

    calls: list[tuple[str, str, str]] = []

    def build_api(access_token: str, user_id: str, country_code: str) -> types.SimpleNamespace:
        calls.append((access_token, user_id, country_code))
        return _stub_api()

    monkeypatch.setattr(app, "_build_api", build_api)
    monkeypatch.setattr(
        app,
        "_download_track_sync",
        lambda **kwargs: {
            "track_id": 1,
            "title": "t",
            "artist": "a",
            "album": "al",
            "quality": "HIGH",
            "file_path": "/x",
            "relative_path": "x",
            "file_size": 1,
        },
    )
    yield calls


@pytest.mark.anyio
async def test_search_accepts_bearer_header(client: AsyncClient, api_recorder: Any) -> None:
    """Search accepts a bearer token and optional TIDAL identity headers."""
    resp = await client.post(
        "/search",
        json={"query": "q"},
        headers={
            "Authorization": "Bearer tok-header",
            "x-tidal-user-id": "u1",
            "x-tidal-country-code": "DE",
        },
    )

    assert resp.status_code == 200
    assert api_recorder[-1] == ("tok-header", "u1", "DE")


@pytest.mark.anyio
async def test_search_legacy_query_params_warn_deprecated(
    client: AsyncClient, api_recorder: Any, caplog: pytest.LogCaptureFixture
) -> None:
    """Legacy search credential query parameters work with a warning."""
    with caplog.at_level(logging.WARNING):
        resp = await client.post(
            "/search?access_token=tok-q&user_id=u2&country_code=FR",
            json={"query": "q"},
        )

    assert resp.status_code == 200
    assert api_recorder[-1] == ("tok-q", "u2", "FR")
    assert "deprecated" in caplog.text.lower()


@pytest.mark.anyio
async def test_search_header_wins_over_query(client: AsyncClient, api_recorder: Any) -> None:
    """Search header credentials take precedence over legacy query values."""
    resp = await client.post(
        "/search?access_token=tok-q&user_id=u-query&country_code=FR",
        json={"query": "q"},
        headers={
            "Authorization": "Bearer tok-header",
            "x-tidal-user-id": "u-header",
            "x-tidal-country-code": "DE",
        },
    )

    assert resp.status_code == 200
    assert api_recorder[-1] == ("tok-header", "u-header", "DE")


@pytest.mark.anyio
async def test_search_missing_token_rejected(client: AsyncClient, api_recorder: Any) -> None:
    """Search rejects requests that provide no token in either location."""
    resp = await client.post("/search", json={"query": "q"})

    assert resp.status_code == 401
    assert resp.json()["error"] == "access_token required"


@pytest.mark.anyio
async def test_download_track_accepts_bearer_header(client: AsyncClient, api_recorder: Any) -> None:
    """Track download accepts a bearer token header."""
    resp = await client.post(
        "/download/track",
        json={"track_id": 1},
        headers={"Authorization": "Bearer tok-header"},
    )

    assert resp.status_code == 200
    assert api_recorder[-1][0] == "tok-header"


@pytest.mark.anyio
async def test_download_track_missing_token_rejected(
    client: AsyncClient, api_recorder: Any
) -> None:
    """Track download rejects requests with no token."""
    resp = await client.post("/download/track", json={"track_id": 1})

    assert resp.status_code == 401
    assert resp.json()["error"] == "access_token required"


@pytest.mark.anyio
async def test_download_song_missing_token_rejected(client: AsyncClient, api_recorder: Any) -> None:
    """Song download rejects requests with no token."""
    resp = await client.post("/download/song", json={"track_id": 1})

    assert resp.status_code == 401
    assert resp.json()["error"] == "access_token required"


@pytest.mark.anyio
async def test_download_album_accepts_bearer_header(client: AsyncClient, api_recorder: Any) -> None:
    """Album download accepts a bearer token header."""
    resp = await client.post(
        "/download/album",
        json={"album_id": 2},
        headers={"Authorization": "Bearer tok-header"},
    )

    assert resp.status_code == 200
    assert resp.json()["downloaded"] == 0
    assert api_recorder[-1][0] == "tok-header"


@pytest.mark.anyio
async def test_download_album_missing_token_rejected(
    client: AsyncClient, api_recorder: Any
) -> None:
    """Album download rejects requests with no token."""
    resp = await client.post("/download/album", json={"album_id": 2})

    assert resp.status_code == 401
    assert resp.json()["error"] == "access_token required"


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("kind", "id_field"), [("track", "track_id"), ("album", "album_id"), ("song", "track_id")]
)
@pytest.mark.parametrize(("provider_status", "expected_status"), [(401, 401), (403, 400)])
async def test_download_reports_only_an_expired_token_as_401(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    kind: str,
    id_field: str,
    provider_status: int,
    expected_status: int,
) -> None:
    """The backend refreshes the admin token and retries only after a 401."""
    import app

    def reject(_item_id: int) -> None:
        error = app.ApiError("rejected")
        error.status = provider_status
        raise error

    monkeypatch.setattr(
        app,
        "_build_api",
        lambda *_args: types.SimpleNamespace(get_track=reject, get_album=reject),
    )

    response = await client.post(
        f"/download/{kind}",
        json={id_field: 1},
        headers={"Authorization": "Bearer token"},
    )

    assert response.status_code == expected_status
    assert response.json() == {"error": "TIDAL API error"}
