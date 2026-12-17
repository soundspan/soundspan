"""Protect HTTP errors and service logs from provider data."""

from __future__ import annotations

import logging
import types
from typing import Any

import pytest
from httpx import AsyncClient

MARKER = "sekrit-token-abc123"


def test_shared_http_error_logs_redacted_cause(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Keep the cause and operation without exposing credentials."""
    from services.common.sidecar_runtime_utils import sanitized_http_error

    logger = logging.getLogger("tidal-shared-error-test")
    with caplog.at_level(logging.ERROR, logger=logger.name):
        try:
            raise RuntimeError("https://x.test/a?access_token=" + MARKER)
        except RuntimeError as error:
            result = sanitized_http_error(
                logger, "shared operation token=" + MARKER, error, 502, "Safe detail"
            )

    assert result.status_code == 502
    assert result.detail == "Safe detail"
    records = [record for record in caplog.records if record.name == logger.name]
    assert len(records) == 1
    assert "Safe detail" in records[0].getMessage()
    assert "502" in records[0].getMessage()
    assert MARKER not in caplog.text + repr(records[0].args)
    assert "shared operation" in caplog.text
    assert "RuntimeError: https://x.test/a" in caplog.text
    assert "?access_token" not in caplog.text
    assert records[0].exc_info is None


def test_shared_pool_warning_filter_throttles_repeated_warnings(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Install the shared throttle in TIDAL and suppress repeated warnings."""
    pool_logger = logging.getLogger("urllib3.connectionpool")
    previous_filters = list(pool_logger.filters)
    pool_logger.filters.clear()
    try:
        import app  # noqa: F401 -- importing the runtime installs the shared filter

        with caplog.at_level(logging.WARNING, logger=pool_logger.name):
            pool_logger.warning("Connection pool is full, discarding connection: one")
            pool_logger.warning("Connection pool is full, discarding connection: two")
    finally:
        pool_logger.filters[:] = previous_filters

    messages = [record.getMessage() for record in caplog.records if record.name == pool_logger.name]
    assert messages == [
        "urllib3 connection pool saturated; suppressing repeated pool-full warnings for 300s. "
        "Increase upstream pool size if this persists."
    ]


@pytest.mark.anyio
async def test_auth_device_error_sanitized(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Device-auth failures are logged without exposing internal details."""
    import app

    class FailingAuthAPI:
        def get_device_auth(self) -> Any:
            raise Exception(MARKER)

    monkeypatch.setattr(app, "AuthAPI", FailingAuthAPI)

    with caplog.at_level(logging.ERROR, logger="tidal-streamer"):
        resp = await client.post("/auth/device")

    assert resp.status_code == 500
    assert MARKER not in resp.text
    assert "Exception" in caplog.text
    assert all(MARKER not in repr(vars(record)) for record in caplog.records)
    assert "TIDAL" in caplog.text


@pytest.mark.anyio
async def test_auth_session_api_error_sanitized(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Session API errors are logged without exposing internal details."""
    import app

    def _raise_api_error(*_args: Any, **_kwargs: Any) -> Any:
        raise app.ApiError(MARKER)

    monkeypatch.setattr(app, "_build_api", _raise_api_error)

    with caplog.at_level(logging.ERROR, logger="tidal-streamer"):
        resp = await client.post(
            "/auth/session",
            json={"access_token": "a", "user_id": "u", "country_code": "US"},
        )

    assert resp.status_code == 401
    assert MARKER not in resp.text
    assert "ApiError" in caplog.text
    assert all(MARKER not in repr(vars(record)) for record in caplog.records)
    assert "TIDAL" in caplog.text


@pytest.mark.anyio
async def test_search_api_error_sanitized(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Search API errors are logged without exposing internal details."""
    import app

    def _raise_api_error(_query: Any) -> Any:
        raise app.ApiError(MARKER)

    monkeypatch.setattr(
        app,
        "_build_api",
        lambda *_args, **_kwargs: types.SimpleNamespace(get_search=_raise_api_error),
    )

    with caplog.at_level(logging.ERROR, logger="tidal-streamer"):
        resp = await client.post(
            "/search?access_token=t&user_id=u&country_code=US",
            json={"query": "q"},
        )

    assert resp.status_code == 500
    assert MARKER not in resp.text
    assert "ApiError" in caplog.text
    assert all(MARKER not in repr(vars(record)) for record in caplog.records)
    assert "TIDAL search failed" in caplog.text


@pytest.mark.anyio
async def test_user_auth_restore_failure_sanitized(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Credential restore failures expose neither session nor refresh details."""
    import app

    def _raise_api_error() -> Any:
        error = app.ApiError(MARKER)
        error.status = 401
        raise error

    class FailingAuthAPI:
        def refresh_token(self, _refresh_token: Any) -> Any:
            raise Exception("refresh-marker-xyz")

    monkeypatch.setattr(
        app,
        "_build_api",
        lambda *_args, **_kwargs: types.SimpleNamespace(get_session=_raise_api_error),
    )
    monkeypatch.setattr(app, "AuthAPI", FailingAuthAPI)

    with caplog.at_level(logging.WARNING, logger="tidal-streamer"):
        resp = await client.post(
            "/user/auth/restore?user_id=u1",
            json={
                "access_token": "a",
                "refresh_token": "r",
                "user_id": "tu",
                "country_code": "US",
            },
        )

    assert resp.status_code == 401
    assert MARKER not in resp.text
    assert "refresh-marker-xyz" not in resp.text
    assert "Exception" in caplog.text
    assert all(MARKER not in repr(vars(record)) for record in caplog.records)
    assert all("refresh-marker-xyz" not in repr(vars(record)) for record in caplog.records)
    assert "ApiError" in caplog.text and "status=401" in caplog.text
    assert "TIDAL credential refresh failed" in caplog.text


@pytest.mark.anyio
async def test_browse_home_error_sanitized(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Browse-home failures keep provider details out of replies and logs."""
    import app

    app._store_user_session("u1", object(), "first", "refresh", "42", "US")

    def _boom() -> Any:
        raise Exception(MARKER)

    monkeypatch.setattr(
        app,
        "_build_browse_session",
        lambda user_id, quality=None: types.SimpleNamespace(home=_boom),
    )

    with caplog.at_level(logging.ERROR, logger="tidal-streamer"):
        resp = await client.get("/user/browse/home?user_id=u1")

    assert resp.status_code == 500
    assert MARKER not in resp.text
    assert MARKER not in caplog.text
    assert "TIDAL browse home failed" in caplog.text


@pytest.mark.anyio
async def test_download_album_per_track_error_sanitized(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Per-track album failures are logged without exposing internal details."""
    import app

    api = types.SimpleNamespace(
        get_album=lambda album_id: types.SimpleNamespace(
            title="Album",
            artist=types.SimpleNamespace(name="Artist"),
            cover=None,
        ),
        get_album_items=lambda album_id, limit=100, offset=0: types.SimpleNamespace(
            items=[types.SimpleNamespace(item=types.SimpleNamespace(isrc="x", id=11, title="T"))],
            limit=100,
            totalNumberOfItems=1,
        ),
    )

    def _raise_download_error(**_kwargs: Any) -> Any:
        raise Exception("disk full token=" + MARKER)

    monkeypatch.setattr(app, "_build_api", lambda *_args, **_kwargs: api)
    monkeypatch.setattr(app, "_download_track_sync", _raise_download_error)

    with caplog.at_level(logging.ERROR, logger="tidal-streamer"):
        resp = await client.post(
            "/download/album?access_token=t&user_id=u",
            json={"album_id": 2},
        )

    assert resp.status_code == 200
    assert MARKER not in resp.json()["errors"][0]["error"]
    assert MARKER not in caplog.text
    assert "track_id=11" in caplog.text and "title=T" in caplog.text and "disk full" in caplog.text


@pytest.mark.parametrize("substatus, expected", [(4005, "4005"), (MARKER, "0")])
def test_provider_status_only(
    substatus: object, expected: str, caplog: pytest.LogCaptureFixture
) -> None:
    from types import SimpleNamespace

    import tidal_transport
    from tiddl.core.api import ApiError

    data = {"subStatus": substatus, "userMessage": MARKER}
    response = SimpleNamespace(status_code=403, json=lambda: data)
    with pytest.raises(ApiError) as caught:
        tidal_transport.primary_request(
            lambda *_a, **_kw: response, "GET", "https://x.test/v1/tracks/42?token=" + MARKER
        )
    message = f"TIDAL request failed (status 403, subStatus {expected})"
    assert message in caplog.text and "GET track_id=42" in caplog.text
    assert caplog.records[-1].levelno == logging.WARNING
    assert str(caught.value).count("403") == 1
    assert MARKER not in str(caught.value) + caplog.text


@pytest.mark.parametrize("site", ["unlink", "cover", "metadata"])
def test_track_warnings(
    site: str, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    from unittest.mock import Mock

    import tidal_downloads as downloads

    fail = Mock(side_effect=PermissionError(13, "denied token=" + MARKER))
    album = types.SimpleNamespace(cover="cover", releaseDate=None, artists=[])
    if site == "unlink":
        downloads._unlink_staged_path(Mock(unlink=fail), 42)
    elif site == "cover":
        monkeypatch.setattr(downloads, "Cover", fail)
        downloads._fetch_download_cover(album, 42)
    else:
        monkeypatch.setattr(downloads, "add_track_metadata", fail)
        downloads._embed_download_metadata(
            Mock(), types.SimpleNamespace(artists=[]), album, 42, None
        )
    assert "track_id=42" in caplog.text and "denied" in caplog.text
    assert "PermissionError" in caplog.text and "errno=13" in caplog.text
    assert all(MARKER not in repr(vars(record)) for record in caplog.records)


def test_expired_token_debug(caplog: pytest.LogCaptureFixture) -> None:
    import tidal_transport
    from tiddl.core.api import ApiError

    response = types.SimpleNamespace(status_code=401, json=lambda: {"subStatus": 11003})
    with (
        caplog.at_level(logging.DEBUG, logger="tidal-streamer"),
        pytest.raises(ApiError),
    ):
        tidal_transport.primary_request(
            lambda *_a, **_kw: response, "GET", "https://x.test/" + MARKER
        )
    assert caplog.records[-1].levelno == logging.DEBUG
    assert "GET" in caplog.text and MARKER not in caplog.text


@pytest.mark.anyio
async def test_batch_failure(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    from unittest.mock import AsyncMock

    import tidal_search

    monkeypatch.setattr(
        tidal_search, "_run_user_api_call", AsyncMock(side_effect=Exception(MARKER))
    )
    await client.post("/user/search/batch?user_id=u1", json=[{"query": "q"}])
    assert "Exception" in caplog.text and "batch search item failed" in caplog.text
    assert all(MARKER not in repr(vars(record)) for record in caplog.records)


@pytest.mark.parametrize("unsafe", [True, False])
def test_flac_warning(
    unsafe: bool, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    import sys
    from unittest.mock import Mock

    import tidal_downloads as downloads

    class FFmpegError(RuntimeError):
        pass

    kind = ValueError if unsafe else FFmpegError
    failure = kind("conversion token=" + MARKER + " " + "x" * 1000)
    ffmpeg = types.SimpleNamespace(
        FFmpegError=FFmpegError, extract_flac=Mock(side_effect=None if unsafe else failure)
    )
    monkeypatch.setitem(sys.modules, "tiddl.core.utils.ffmpeg", ffmpeg)
    monkeypatch.setattr(downloads, "_require_regular_converted_path", Mock(side_effect=failure))
    monkeypatch.setattr(downloads, "_fallback_flac_download", Mock())
    downloads._finalize_flac_download(Mock(), Mock(), Mock(), 42)
    assert kind.__name__ in caplog.text and "conversion" in caplog.text
    assert all(MARKER not in repr(vars(record)) for record in caplog.records)
    assert len(caplog.records[-1].getMessage()) < 450


@pytest.mark.anyio
@pytest.mark.parametrize("site", ["dash_open", "direct_open", "later", "first", "proxy"])
async def test_transport_failure(
    site: str, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    from unittest.mock import AsyncMock, Mock

    import httpx
    import tidal_stream as stream
    from fastapi import HTTPException

    error = httpx.ReadError("broken https://host/a?" + MARKER)
    client = AsyncMock()
    response = Mock(aiter_bytes=Mock(side_effect=error), aclose=AsyncMock())
    monkeypatch.setattr(stream, "build_stream_proxy_client", lambda: client)
    monkeypatch.setattr(stream, "_send_stream_request", AsyncMock(side_effect=error))
    if site.endswith("_open"):
        with pytest.raises(HTTPException):
            if site == "dash_open":
                await stream._open_dash_attempt(42, "url")
            else:
                await stream._open_direct_attempt(42, "url", {})
    else:
        if site == "later":
            chunks = stream._yield_later_dash_segments(client, ["a", "b"], 42)
        elif site == "first":
            chunks = stream._dash_concat_stream(client, response, ["a"], 42)
        else:
            chunks = stream._proxy_stream(client, response, 42)
        assert [chunk async for chunk in chunks] == []
    assert "ReadError" in caplog.text and "broken" in caplog.text
    assert all(MARKER not in repr(vars(record)) for record in caplog.records)
