"""Behavioral coverage for complete, bounded TIDAL audio segment downloads."""

from __future__ import annotations

import threading
import time
import types
from base64 import b64encode
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

# A scripted status for an answer that never sends its headers.
_STALL = 0


class _SegmentServer:
    """Serve each path's scripted answers in order, repeating the last one."""

    def __init__(self) -> None:
        self.answers: dict[str, list[tuple[int, bytes, int | None]]] = {}
        self.requests: list[str] = []
        self.closing = threading.Event()
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                script = owner.answers[self.path]
                owner.requests.append(self.path)
                status, body, declared = script.pop(0) if len(script) > 1 else script[0]
                if status == _STALL:
                    owner.closing.wait(10)
                    return
                self.send_response(status)
                self.send_header("Content-Length", str(len(body) if declared is None else declared))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:
                return

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def url(self, path: str) -> str:
        return f"http://127.0.0.1:{self._server.server_port}{path}"

    def close(self) -> None:
        self.closing.set()
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


@pytest.fixture()
def server(monkeypatch: pytest.MonkeyPatch) -> Iterator[_SegmentServer]:
    import tidal_segments

    monkeypatch.setattr(tidal_segments, "_RETRY_DELAYS", (0.0, 0.0))
    segment_server = _SegmentServer()
    yield segment_server
    segment_server.close()


def test_segments_are_joined_in_order(server: _SegmentServer) -> None:
    from tidal_segments import fetch_audio_segments

    server.answers = {"/0": [(200, b"init-", None)], "/1": [(200, b"media", None)]}

    assert fetch_audio_segments([server.url("/0"), server.url("/1")]) == b"init-media"


@pytest.mark.parametrize(
    "transient",
    [
        pytest.param((503, b"Service Unavailable", None), id="unavailable"),
        pytest.param((429, b"", None), id="rate-limited"),
        pytest.param((200, b"med", 5), id="incomplete-body"),
        pytest.param((200, b"", None), id="empty-body"),
    ],
)
def test_a_transient_segment_failure_is_retried(
    server: _SegmentServer, transient: tuple[int, bytes, int | None]
) -> None:
    from tidal_segments import fetch_audio_segments

    server.answers = {"/0": [(200, b"init-", None)], "/1": [transient, (200, b"media", None)]}

    assert fetch_audio_segments([server.url("/0"), server.url("/1")]) == b"init-media"
    assert server.requests == ["/0", "/1", "/1"]


@pytest.mark.parametrize(
    ("answer", "attempts"),
    [
        pytest.param((503, b"Service Unavailable", None), 3, id="outage"),
        pytest.param((200, b"med", 5), 3, id="always-incomplete"),
        pytest.param((403, b"expired", None), 1, id="expired-url"),
        pytest.param((404, b"missing", None), 1, id="missing"),
        pytest.param((206, b"part", None), 1, id="partial-content"),
    ],
)
def test_a_failed_last_segment_fails_the_download(
    server: _SegmentServer, answer: tuple[int, bytes, int | None], attempts: int
) -> None:
    from tidal_segments import SegmentDownloadError, fetch_audio_segments

    server.answers = {"/0": [(200, b"init-", None)], "/signed-secret": [answer]}

    with pytest.raises(SegmentDownloadError, match="segment 2 of 2") as failure:
        fetch_audio_segments([server.url("/0"), server.url("/signed-secret")])

    assert server.requests == ["/0", *["/signed-secret"] * attempts]
    assert "signed-secret" not in str(failure.value)


def test_a_download_stops_at_its_overall_deadline(
    server: _SegmentServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    import tidal_segments

    monkeypatch.setattr(tidal_segments, "_DOWNLOAD_DEADLINE_SECONDS", 0.0)
    server.answers = {"/0": [(200, b"audio", None)]}

    with pytest.raises(tidal_segments.SegmentDownloadError, match="deadline"):
        tidal_segments.fetch_audio_segments([server.url("/0")])

    assert server.requests == []


@pytest.mark.parametrize("answer", [(_STALL, b"", None), (503, b"", None)], ids=["stall", "retry"])
def test_attempts_and_backoff_stay_inside_the_deadline(
    server: _SegmentServer, monkeypatch: pytest.MonkeyPatch, answer: tuple[int, bytes, int | None]
) -> None:
    """A segment that starts late must not outlive the backend's own timeout."""
    import tidal_segments

    monkeypatch.setattr(tidal_segments, "_DOWNLOAD_DEADLINE_SECONDS", 0.3)
    monkeypatch.setattr(tidal_segments, "_RETRY_DELAYS", (20.0, 20.0))
    server.answers = {"/0": [answer]}
    started = time.monotonic()

    with pytest.raises(tidal_segments.SegmentDownloadError, match="deadline"):
        tidal_segments.fetch_audio_segments([server.url("/0")])

    assert time.monotonic() - started < 5
    assert server.requests == ["/0"]


def test_a_stream_without_segments_is_rejected() -> None:
    from tidal_segments import SegmentDownloadError, fetch_audio_segments

    with pytest.raises(SegmentDownloadError):
        fetch_audio_segments([])


@pytest.mark.parametrize(
    ("start_number", "init", "expected"),
    [
        pytest.param("1", "0", ["0", "1", "2", "3"], id="init-is-number-zero"),
        pytest.param("0", "init", ["init", "0", "1", "2"], id="zero-based"),
        pytest.param("1", "init", ["init", "1", "2", "3"], id="separate-init"),
        pytest.param(None, "init", ["init", "1", "2", "3"], id="default-start"),
    ],
)
def test_dash_segments_match_the_manifest(
    start_number: str | None, init: str, expected: list[str]
) -> None:
    """tiddl always lists one number too many, which a strict download cannot fetch."""
    import tidal_song_downloads

    start = f' startNumber="{start_number}"' if start_number is not None else ""
    manifest = f"""<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period><AdaptationSet>
<Representation codecs="flac"><SegmentTemplate initialization="https://cdn/{init}"
media="https://cdn/$Number$"{start}><SegmentTimeline><S d="9" r="1"/><S d="4"/></SegmentTimeline>
</SegmentTemplate></Representation></AdaptationSet></Period></MPD>"""
    stream = types.SimpleNamespace(
        manifestMimeType="application/dash+xml",
        manifest=b64encode(manifest.encode()).decode(),
    )
    parsed = [f"https://cdn/{init}", *(f"https://cdn/{n}" for n in range(4))]

    urls = tidal_song_downloads._listed_segment_urls(stream, parsed)

    assert urls == [f"https://cdn/{name}" for name in expected]
