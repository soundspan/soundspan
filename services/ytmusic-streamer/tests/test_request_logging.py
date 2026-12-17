"""Protect shared sidecar application, server and HTTP client logs with synthetic requests."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import AsyncIterator

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from uvicorn.logging import AccessFormatter

MARKER = "synthetic-private-marker"
LOGGERS = ("uvicorn.access", "uvicorn.error", "httpx", "uvicorn.asgi")
APP_LOG = logging.getLogger("sidecar-test")


@pytest.fixture
def app(monkeypatch: pytest.MonkeyPatch) -> FastAPI:
    """Install the same shared handlers as the streamers with isolated logger state."""
    from services.common.sidecar_runtime_utils import register_error_handlers

    for name in LOGGERS:
        logger = logging.getLogger(name)
        monkeypatch.setattr(logger, "filters", [])
        monkeypatch.setattr(logger, "handlers", [])
        monkeypatch.setattr(logger, "propagate", True)
        monkeypatch.setattr(logger, "level", logging.INFO)
    transport = logging.getLogger("httpcore")
    monkeypatch.setattr(transport, "level", logging.NOTSET)
    instance = FastAPI()
    register_error_handlers(instance, APP_LOG)
    register_error_handlers(instance, APP_LOG)
    return instance


def assert_private(records: list[logging.LogRecord]) -> None:
    """Check raw records as well as formatted output."""
    for record in records:
        assert record.exc_info is None
        assert MARKER not in repr(vars(record))
        assert MARKER not in record.getMessage()


def test_unhandled_error_logs_redacted_frames_once(
    app: FastAPI, caplog: pytest.LogCaptureFixture
) -> None:
    """Starlette sends a safe response and re-raises unexpected exceptions to the ASGI server."""

    @app.get("/item/{item}")
    async def fail(item: str) -> None:
        try:
            raise ValueError(item)
        except ValueError as cause:
            raise RuntimeError("broken device_code=" + item) from cause

    async def request() -> None:
        url = f"https://example.invalid/item/{MARKER}?value={MARKER}"
        transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport) as client:
            response = await client.get(url)
        assert response.status_code == 500
        assert response.json() == {"error": "Internal Server Error"}
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app)) as client:
            try:
                await client.get(url)
            except RuntimeError:
                logging.getLogger("uvicorn.error").exception("Exception in ASGI application")
            else:
                pytest.fail("Starlette did not propagate the error")

    caplog.set_level(logging.INFO)
    asyncio.run(request())
    assert_private(caplog.records)
    assert "broken" in caplog.text and "RuntimeError" in caplog.text and "in fail" in caplog.text
    assert "raise RuntimeError" not in caplog.text
    assert len([r for r in caplog.records if r.levelno == logging.ERROR]) == 1


def test_safe_http_response_keeps_headers(app: FastAPI, caplog: pytest.LogCaptureFixture) -> None:
    """Explicit HTTP responses preserve transport metadata and validation stays generic."""

    @app.get("/limit")
    async def limited(amount: int) -> None:
        raise HTTPException(
            status_code=429, detail={"error": "limited"}, headers={"Retry-After": "5"}
        )

    async def request() -> None:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app)) as client:
            url = "https://example.invalid/limit"
            response = await client.get(url, params={"amount": 1})
            assert response.status_code == 429
            assert response.headers["Retry-After"] == "5"
            assert response.json() == {"error": "limited"}
            invalid = await client.get(url, params={"amount": MARKER})
            assert invalid.status_code == 422
            assert invalid.json() == {"error": "Invalid request parameters"}

    caplog.set_level(logging.INFO)
    asyncio.run(request())
    records = [r for r in caplog.records if r.name == "httpx"]
    assert len(records) == 2
    assert "429" in records[0].getMessage()
    assert "422" in records[1].getMessage()
    assert_private(caplog.records)


def test_server_preserves_method_and_status(app: FastAPI, caplog: pytest.LogCaptureFixture) -> None:
    """AccessFormatter must still accept the sanitized arguments."""
    formatter = AccessFormatter(fmt="%(request_line)s %(status_code)s", use_colors=False)
    server = logging.getLogger("uvicorn.access")
    server.info('%s - "%s %s HTTP/%s" %d', MARKER, "POST", "/item/42?q=" + MARKER, "1.1", 202)
    assert len(caplog.records) == 1
    record = caplog.records[0]
    assert_private([record])
    formatted = formatter.format(record)
    assert "POST /item/42 HTTP/1.1" in formatted and "202" in formatted
    assert MARKER not in formatted


def test_server_rejects_unknown_request_fields(
    app: FastAPI, caplog: pytest.LogCaptureFixture
) -> None:
    """Do not pass raw fields through a different access log shape."""
    access = logging.getLogger("uvicorn.access")
    access.info(MARKER)
    access.info("%s %s %s %s %d", MARKER, MARKER, MARKER, MARKER, 204)
    logging.getLogger("httpx").info("changed format: %s", MARKER)
    logging.getLogger("uvicorn.asgi").info("scope: %s", MARKER)
    assert_private(caplog.records)


def test_unrelated_lifecycle_messages_survive(
    app: FastAPI, caplog: pytest.LogCaptureFixture
) -> None:
    """Keep server lifecycle events available without stacking log filters."""
    logging.getLogger("uvicorn.error").info("Server started")
    assert [record.getMessage() for record in caplog.records] == ["Server started"]
    assert all(len(logging.getLogger(name).filters) == 1 for name in LOGGERS)


@pytest.mark.anyio
@pytest.mark.parametrize("ranged", [True, False])
async def test_stream_diagnostics_hide_context_and_transport_error(
    ranged: bool, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """The proxy closes the connection and retains a safe, actionable failure category."""
    from services.common import sidecar_runtime_utils as runtime

    class BrokenStream(httpx.AsyncByteStream):
        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield b"a" * 65536
            raise httpx.ReadError(MARKER)

    def upstream(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(206 if ranged else 200, stream=BrokenStream())

    client = httpx.AsyncClient(transport=httpx.MockTransport(upstream))
    monkeypatch.setattr(runtime, "build_stream_proxy_client", lambda **_options: client)
    headers: dict[str, str] = {}
    args = ("https://example.invalid/" + MARKER, headers, "audio/mpeg", "example", APP_LOG, MARKER)
    if ranged:
        response = await runtime.build_range_proxy_response(*args)
    else:
        response = runtime.build_full_proxy_response(*args)
    assert response.status_code == (206 if ranged else 200)
    assert [len(part) async for part in response.body_iterator] == [65536]
    assert client.is_closed
    records = [record for record in caplog.records if record.name == APP_LOG.name]
    assert len(records) == 1 and "stream" in records[0].getMessage().lower()
    assert_private(records)


def test_server_clears_formatted_exception(app: FastAPI, caplog: pytest.LogCaptureFixture) -> None:
    """Log handlers must not inherit a traceback or already formatted message."""
    server = logging.getLogger("uvicorn.error")
    record = server.makeRecord(server.name, logging.ERROR, "", 1, "crash token=" + MARKER, (), None)
    record.message = MARKER
    record.exc_text = MARKER
    record.stack_info = "stack cookie=" + MARKER
    server.handle(record)
    assert len(caplog.records) == 1
    assert_private(caplog.records)


@pytest.mark.parametrize("outcome", ["403", "[accepted]", "closed"])
def test_upgrade_events_do_not_include_addresses(
    app: FastAPI, caplog: pytest.LogCaptureFixture, outcome: str
) -> None:
    """Uvicorn uses its error logger at INFO for WebSocket requests."""
    server = logging.getLogger("uvicorn.error")
    template = '%s - "WebSocket %s" ' + outcome
    server.info(template, MARKER, "/" + MARKER + "?q=" + MARKER, extra={"color_message": MARKER})
    assert_private(caplog.records)


def test_server_protects_unstructured_errors(
    app: FastAPI, caplog: pytest.LogCaptureFixture
) -> None:
    """Unexpected templates must not bypass the request filter."""
    server = logging.getLogger("uvicorn.error")
    server.info("Started server process [%d]", 1234, extra={"color_message": MARKER})
    server.warning("unknown message %s", MARKER)
    server.error("failure password=%s", MARKER)
    assert "failure" in caplog.text
    assert [r.levelno for r in caplog.records] == [logging.INFO, logging.WARNING, logging.ERROR]
    assert "Started server process" in caplog.records[0].getMessage()
    assert_private(caplog.records)


def test_transport_traces_stay_private(app: FastAPI, caplog: pytest.LogCaptureFixture) -> None:
    """Debug service logs must not enable HTTP Core connection or redirect dumps."""
    caplog.set_level(logging.DEBUG)
    logging.getLogger("httpcore.connection").debug("connect %s", MARKER)
    logging.getLogger("httpcore.http11").debug("headers %r", {"Location": MARKER})
    logging.getLogger("httpcore.http2").debug("headers %r", {"Location": MARKER})
    APP_LOG.debug("service diagnostic")
    assert_private(caplog.records)
    assert any(r.getMessage() == "service diagnostic" for r in caplog.records)


def test_diagnostic_redaction() -> None:
    from services.common.logging_utils import redact_diagnostic

    for key in [
        "token",
        "access_token",
        "refresh_token",
        "secret",
        "password",
        "authorization",
        "cookie",
        "device_code",
        "user_code",
        "key",
        "signature",
        "sig",
        "expire",
    ]:
        assert "SECRET" not in redact_diagnostic(f'{key}=SECRET "{key}": "SECRET text"')
    assert (
        redact_diagnostic("bad\n https://x.test/a?access_token=SECRET#more")
        == "bad https://x.test/a"
    )
    assert "SECRET" not in redact_diagnostic("Authorization: Bearer SECRET")
    assert "SECRET" not in redact_diagnostic("Cookie: a=1; b=SECRET")
    assert "SECRET" not in redact_diagnostic("https://user:SECRET@x.test/a#fragment")
    assert "SECRET" not in redact_diagnostic("Bearer SECRET")
    assert "SECRET" not in redact_diagnostic("wss://example.test/a?q=SECRET")
    assert len(redact_diagnostic("a" * 400)) == 300


def test_warning_diagnostics(caplog: pytest.LogCaptureFixture) -> None:
    from services.common.sidecar_runtime_utils import sanitized_http_error

    error = RuntimeError("https://x.test/a?access_token=SECRET")
    result = sanitized_http_error(APP_LOG, "lookup", error, 403, "Denied")
    assert result.detail == "Denied"
    assert caplog.records[-1].levelno == logging.WARNING
    assert "lookup" in caplog.text and "RuntimeError: https://x.test/a" in caplog.text
    assert "SECRET" not in caplog.text and "?access_token" not in caplog.text


def test_asgi_frames_only(app: FastAPI, caplog: pytest.LogCaptureFixture) -> None:
    try:
        raise ValueError("password=SECRET")
    except ValueError:
        logging.getLogger("uvicorn.asgi").exception("handler failed", stack_info=True)
    assert "handler failed" in caplog.text and "ValueError" in caplog.text
    assert "in test_asgi_frames_only" in caplog.text
    assert "SECRET" not in caplog.text and caplog.records[-1].stack_info


def test_redact_unquoted_search() -> None:
    from services.common.logging_utils import redact_diagnostic

    assert "SECRET" not in redact_diagnostic("search query=private SECRET")


@pytest.mark.parametrize(
    "key",
    [
        "accessToken",
        "refreshToken",
        "clientSecret",
        "apiKey",
        "poToken",
        "visitorData",
        "sessionId",
        "deviceCode",
        "userCode",
        "id_token",
        "api_key",
        "po_token",
        "cookies",
        "authCode",
        "authorizationCode",
        "auth_code",
        "authorization_code",
        "passwd",
        "visitor_data",
        "session_id",
        "mySignature",
        "lsig",
    ],
)
@pytest.mark.parametrize("pattern", ["{}=SECRET", "{}: SECRET", '{{"{}": "SECRET"}}'])
def test_sensitive_keys(key: str, pattern: str) -> None:
    from services.common.logging_utils import redact_diagnostic

    assert "SECRET" not in redact_diagnostic(pattern.format(key))


@pytest.mark.parametrize(
    "message",
    [
        "https://manifest.googlevideo.com/ip/203.0.113.9/sig/SECRET/lsig/SECRET/pot/SECRET/end",
        "rr1---sn-abc.googlevideo.com/videoplayback?expire=1&ip=203.0.113.9&lsig=S&pot=SECRET",
        "https://x.test/login%3Fnext%3D%2F%26token%3DS34",
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SECRET",
        "SAPISIDHASH SECRET",
        "token\uff1aSECRET",
        "https://user:SEC@RET33@proxy",
        "token: Bearer SECRET",
        "X-Goog-Visitor-Id: SECRET",
        "X-Api-Key: SECRET",
    ],
)
def test_sensitive_values(message: str) -> None:
    from services.common.logging_utils import redact_diagnostic

    result = redact_diagnostic(message)
    assert all(value not in result for value in ("SECRET", "203.0.113.9", "S34", "RET33", "?"))


@pytest.mark.parametrize(
    "message",
    [
        "HTTP status code: 403",
        "Error code: 4005",
        "exit code=1",
        "/music/Some Artist/Private Album/01 Track.m4a.part",
        "/music/Artist/#1.flac",
    ],
)
def test_readable_diagnostics(message: str) -> None:
    from services.common.logging_utils import redact_diagnostic

    assert redact_diagnostic(message) == message
    assert redact_diagnostic("user@example.com") == "[email]"


@pytest.mark.parametrize("access", [True, False])
def test_bounded_logging(access: bool) -> None:
    from services.common.logging_utils import _access_summary, redact_diagnostic

    record = logging.LogRecord(
        "uvicorn.access", 20, "", 1, "", ("-", "GET", "/" + ".-/" * 21845, "1.1", 404), None
    )
    start = time.perf_counter()
    if access:
        assert _access_summary(record) and isinstance(record.args, tuple)
        result = record.args[2]
    else:
        result = redact_diagnostic("+/" * 40000)
    assert time.perf_counter() - start < 0.1
    assert isinstance(result, str)
    assert 0 < len(result) <= 300


def test_malformed_record(app: FastAPI, caplog: pytest.LogCaptureFixture) -> None:
    class Broken(Exception):
        def __str__(self) -> str:
            raise ValueError(MARKER)

    logging.getLogger("uvicorn.error").error("%d", MARKER, exc_info=Broken())
    assert "unavailable" in caplog.text
    assert MARKER not in repr(vars(caplog.records[-1]))


@pytest.mark.parametrize("chain", ["__context__", "__cause__"])
def test_private_cause(chain: str) -> None:
    from services.common.logging_utils import exception_diagnostics

    error = PermissionError(13, MARKER)
    setattr(error, chain, ValueError(MARKER))
    result = " ".join(exception_diagnostics(error, class_only=True))
    assert "PermissionError" in result and "ValueError" in result
    assert "errno=13" in result and MARKER not in result


def test_private_provider_status() -> None:
    from services.common.logging_utils import exception_diagnostics

    class ProviderError(Exception):
        status = 403
        subStatus = "4005"

    result = " ".join(exception_diagnostics(ProviderError(MARKER), class_only=True))
    assert "status=403" in result and "subStatus=4005" in result
    assert MARKER not in result
