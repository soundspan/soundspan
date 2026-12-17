"""Protect HTTP errors and service logs from provider data."""

from __future__ import annotations

import logging
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import HTTPException
from httpx import AsyncClient

MARKER = "sekrit-yt-abc123"
LOGGER_NAME = "ytmusic-streamer"


def test_shared_http_error_logs_redacted_cause(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Keep the cause and operation without exposing credentials."""
    import app  # noqa: F401 -- the runtime bootstraps the shared module path

    from services.common.sidecar_runtime_utils import sanitized_http_error

    logger = logging.getLogger("ytmusic-shared-error-test")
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
    """Install the shared throttle in YouTube Music and suppress repeated warnings."""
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


def test_shared_pool_warning_filter_installs_once() -> None:
    """Repeated installs (module reimports) must not stack duplicate filters."""
    from services.common.sidecar_runtime_utils import (
        _ThrottlePoolFullWarning,
        install_urllib3_pool_warning_throttle,
    )

    pool_logger = logging.getLogger("urllib3.connectionpool")
    previous_filters = list(pool_logger.filters)
    pool_logger.filters.clear()
    try:
        install_urllib3_pool_warning_throttle()
        install_urllib3_pool_warning_throttle()
        throttle_filters = [
            f for f in pool_logger.filters if isinstance(f, _ThrottlePoolFullWarning)
        ]
        assert len(throttle_filters) == 1
    finally:
        pool_logger.filters[:] = previous_filters


@pytest.mark.anyio
async def test_auth_status_reason_sanitized(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Auth status reports the failure without printing credentials."""
    import app

    monkeypatch.setattr(app, "DATA_PATH", tmp_path)
    (tmp_path / "oauth_u1.json").write_text("{}", encoding="utf-8")

    def raise_internal_error(user_id: Any) -> Any:
        """Simulate credential initialization exposing sensitive detail."""
        raise Exception(MARKER)

    monkeypatch.setattr(app, "_get_ytmusic", raise_internal_error)
    caplog.set_level(logging.WARNING, logger=LOGGER_NAME)

    response = await client.get("/auth/status?user_id=u1")

    assert response.status_code == 200
    assert response.json()["authenticated"] is False
    assert MARKER not in response.text
    assert_clean_error(caplog, "Stored credentials failed to load")
    assert "user_id=u1" in caplog.text


def assert_clean_error(caplog: pytest.LogCaptureFixture, reason: str) -> None:
    """Check the log event as well as its formatted output."""
    assert all(MARKER not in repr(vars(record)) for record in caplog.records)
    assert "Exception" in caplog.text
    assert any(
        record.name == LOGGER_NAME
        and record.levelno >= logging.WARNING
        and reason in record.getMessage()
        and record.exc_info is None
        and MARKER not in repr(record.args)
        for record in caplog.records
    )


@pytest.mark.anyio
async def test_device_code_init_error_sanitized(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Device-code failures keep internal details out of logs and responses."""
    import app

    class FailingOAuthCredentials:
        """Raise sensitive detail while constructing OAuth credentials."""

        def __init__(self, client_id: Any, client_secret: Any) -> None:
            raise Exception(MARKER)

    monkeypatch.setattr(app, "OAuthCredentials", FailingOAuthCredentials)
    caplog.set_level(logging.WARNING, logger=LOGGER_NAME)

    response = await client.post(
        "/auth/device-code",
        json={"client_id": "c", "client_secret": "s"},
    )

    assert response.status_code == 500
    assert MARKER not in response.text
    assert_clean_error(caplog, "Failed to initiate device code flow")


@pytest.mark.anyio
async def test_search_error_sanitized(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Search failures keep the query and provider details private."""
    import app

    def raise_internal_error(
        user_id: Any, query: Any, filter_: Any, limit: Any, use_unauth_client: bool = True
    ) -> Any:
        """Simulate a search implementation failure with sensitive detail."""
        raise Exception(MARKER)

    monkeypatch.setattr(app, "_search_with_mode_fallback", raise_internal_error)
    caplog.set_level(logging.WARNING, logger=LOGGER_NAME)

    response = await client.post("/search?user_id=u1", json={"query": MARKER})

    assert response.status_code == 500
    assert MARKER not in response.text
    assert_clean_error(caplog, "Search failed")


@pytest.mark.anyio
async def test_home_error_sanitized(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Home failures expose only safe context."""
    import app

    def raise_internal_error(mode: Any) -> Any:
        """Simulate public YTMusic client creation failing with sensitive detail."""
        raise Exception("provider unavailable token=" + MARKER)

    monkeypatch.setattr(app, "_get_public_ytmusic", raise_internal_error)
    caplog.set_level(logging.WARNING, logger=LOGGER_NAME)

    response = await client.get("/home?user_id=u1")

    assert response.status_code == 500
    assert MARKER not in response.text
    assert_clean_error(caplog, "Failed to load home")
    assert "provider unavailable" in caplog.text


def test_stream_extraction_error_sanitized(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Stream extraction reports an opaque failure with a 502."""
    import app

    class FailingYoutubeDL:
        """Minimal yt-dlp context manager that fails during extraction."""

        def __init__(self, options: Any) -> None:
            self.options = options

        def __enter__(self) -> Any:
            return self

        def __exit__(self, exc_type: Any, exc_value: Any, traceback: Any) -> Any:
            return False

        def extract_info(self, url: Any, download: Any) -> Any:
            raise Exception("provider unavailable token=" + MARKER)

    yt_dlp_stub = SimpleNamespace(YoutubeDL=FailingYoutubeDL)
    monkeypatch.setitem(sys.modules, "yt_dlp", yt_dlp_stub)
    monkeypatch.setattr(app._extract_pacer, "wait", lambda: 0.0)
    app._stream_cache.clear()
    caplog.set_level(logging.WARNING, logger=LOGGER_NAME)

    with pytest.raises(HTTPException) as excinfo:
        app._get_yt_stream_url_sync("dQw4w9WgXcQ", "HIGH")

    assert excinfo.value.status_code == 502
    assert MARKER not in str(excinfo.value.detail)
    assert_clean_error(caplog, "Failed to extract stream")
    assert "provider unavailable" in caplog.text


@pytest.mark.anyio
async def test_batch_failure(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    from unittest.mock import Mock

    import ytmusic_search

    monkeypatch.setattr(
        ytmusic_search, "_search_with_mode_fallback", Mock(side_effect=Exception(MARKER))
    )
    await client.post("/search/batch?user_id=u1", json={"queries": [{"query": "q"}]})
    assert_clean_error(caplog, "Batch search item failed")


def test_age_restriction(caplog: pytest.LogCaptureFixture) -> None:
    import ytmusic_stream as stream

    try:
        raise ValueError("Sign in to confirm your age token=" + MARKER)
    except ValueError as error:
        result = stream._stream_extraction_http_error("abcdefghijk", "extract", error)
    assert result.status_code == 451 and "in test_age_restriction" in caplog.text
    assert "Sign in to confirm" in caplog.text
    assert all(MARKER not in repr(vars(record)) for record in caplog.records)


@pytest.mark.anyio
@pytest.mark.parametrize("site", ["video", "music", "spool", "info", "playlist"])
async def test_stream_logger(
    site: str, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    from unittest.mock import Mock

    import ytmusic_stream as stream

    video = "abcdefghijk"

    def report(options: Any) -> None:
        options["logger"].error("unavailable token=" + MARKER)
        raise RuntimeError("failure")

    monkeypatch.setitem(sys.modules, "yt_dlp", SimpleNamespace(YoutubeDL=report))
    monkeypatch.setattr(stream._extract_pacer, "wait", lambda: 0.0)
    stream._stream_cache.clear()
    with pytest.raises((RuntimeError, HTTPException)):
        if site == "video":
            stream._get_yt_stream_url_sync(video)
        elif site == "music":
            report(stream._build_ytmusic_info_options("ba", []))
        elif site == "spool":
            report(
                stream._build_ytmusic_spool_options(
                    video, "HIGH", match_filter=Mock(), progress_hook=Mock()
                )
            )
        elif site == "info":
            await stream.yt_video_info("https://www.youtube.com/watch?v=" + video)
        else:
            await stream.yt_playlist_info(
                "https://www.youtube.com/playlist?list=PL12345678901234567890"
            )
    assert "unavailable" in caplog.text
    assert all(MARKER not in repr(vars(record)) for record in caplog.records)
    if site in ("video", "info"):
        assert "video_id=" + video in caplog.text
    if site == "playlist":
        assert "playlist_id=PL12345678901234567890" in caplog.text


@pytest.mark.anyio
async def test_playlist_auth_fallback(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    from unittest.mock import Mock

    import ytmusic_browse as browse

    monkeypatch.setattr(
        browse, "_run_ytmusic_with_auth_retry", Mock(side_effect=ValueError(MARKER))
    )
    monkeypatch.setattr(
        browse, "_get_public_ytmusic", lambda _: Mock(get_playlist=Mock(return_value={}))
    )
    await browse.get_playlist("PL123", user_id="listener")
    assert "ValueError" in caplog.text and "user=listener" in caplog.text
    assert all(MARKER not in repr(vars(record)) for record in caplog.records)


def test_library_drain(monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture) -> None:
    from unittest.mock import Mock

    import ytmusic_library as library

    executor = Mock()
    executor.shutdown.side_effect = RuntimeError("busy token=" + MARKER)
    monkeypatch.setattr(library, "_library_playlist_provider_executor", executor)
    library._drain_library_playlist_provider_executor(Mock(), Mock())
    assert "RuntimeError" in caplog.text and "busy" in caplog.text
    assert all(
        record.exc_info is None and MARKER not in repr(vars(record)) for record in caplog.records
    )


@pytest.mark.parametrize("failures", [0, 1, 2])
def test_extraction_levels(
    failures: int, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    from unittest.mock import MagicMock

    import ytmusic_js_fallback
    import ytmusic_stream as stream

    attempts = 0

    def provider(options: Any) -> Any:
        nonlocal attempts
        attempts += 1
        adapter = options["logger"]
        adapter.warning("SABR token=" + MARKER)
        if attempts <= failures:
            adapter.error("retry token=" + MARKER)
            raise RuntimeError("unavailable")
        session = MagicMock()
        session.__enter__.return_value.extract_info.return_value = {"url": "audio"}
        return session

    monkeypatch.setattr(ytmusic_js_fallback, "JS_CLIENT_FALLBACK_ENABLED", True)
    monkeypatch.setitem(sys.modules, "yt_dlp", SimpleNamespace(YoutubeDL=provider))
    monkeypatch.setattr(stream._extract_pacer, "wait", lambda: 0.0)
    monkeypatch.setattr(stream, "_stream_cache", {})
    caplog.set_level(logging.DEBUG, logger=LOGGER_NAME)
    if failures == 2:
        with pytest.raises(HTTPException):
            stream._get_stream_url_sync("listener", "abcdefghijk")
    else:
        assert stream._get_stream_url_sync("listener", "abcdefghijk")["url"] == "audio"
    assert sum(r.levelno >= logging.ERROR for r in caplog.records) == int(failures == 2)
    assert failures or all(r.levelno < logging.WARNING for r in caplog.records)
    assert all(MARKER not in repr(vars(r)) for r in caplog.records)
    assert any("SABR" in r.getMessage() and r.levelno == logging.DEBUG for r in caplog.records)


def test_download_callbacks_remain_silent(caplog: pytest.LogCaptureFixture) -> None:
    from yt_download import build_audio_download_opts

    logger = build_audio_download_opts("file", "mp3", "HIGH", "agent", 10)["logger"]
    caplog.set_level(logging.DEBUG, logger=LOGGER_NAME)
    logger.warning("warning")
    logger.error("failure")
    assert not caplog.records
