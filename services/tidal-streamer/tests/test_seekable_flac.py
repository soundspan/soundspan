"""Tests for serving segmented Hi-Res FLAC as one seekable file."""

from __future__ import annotations

import re
import struct
from collections.abc import Callable
from io import BytesIO
from typing import Any

import httpx
import pytest
from httpx import AsyncClient
from mutagen.flac import FLAC
from starlette.requests import ClientDisconnect

RATE = 96000
BLOCK = 4096
FRAMES_PER_SEGMENT = 94
SEGMENT_SAMPLES = FRAMES_PER_SEGMENT * BLOCK
CDN = "https://cdn.example"


def _box(kind: bytes, body: bytes) -> bytes:
    return struct.pack(">I4s", len(body) + 8, kind) + body


def _stream_info(total_samples: int = 0) -> bytes:
    packed = RATE << 44 | 1 << 41 | 23 << 36 | total_samples
    return struct.pack(">HH", BLOCK, BLOCK) + bytes(6) + packed.to_bytes(8, "big") + b"m" * 16


def _init(total_samples: int = 0) -> bytes:
    config = _box(b"dfLa", bytes(4) + b"\x80\x00\x00\x22" + _stream_info(total_samples))
    return _box(b"ftyp", b"iso6") + _box(b"moov", config)


def _coded(number: int) -> bytes:
    """Encode a frame number. FLAC extends UTF-8 to longer values."""
    return chr(number).encode()


def _payload(frame_number: int, size: int = 500) -> bytes:
    header = b"\xff\xf8\xcb\x1c" + _coded(frame_number)
    return header + bytes(index % 251 for index in range(size + frame_number % 7))


def _segment(payload: bytes, *, prefix: bytes = b"", suffix: bytes = b"") -> bytes:
    return prefix + _box(b"moof", b"x" * 40) + _box(b"mdat", payload) + suffix


def _layout(init: bytes, files: list[bytes], duration: tuple[int, int]) -> Any:
    from tidal_flac_layout import SegmentHead, build_flac_layout

    heads = [SegmentHead(f"{CDN}/{i}", data[:16384], len(data)) for i, data in enumerate(files, 1)]
    return build_flac_layout(init, heads, duration)


PAYLOADS = [_payload(index * FRAMES_PER_SEGMENT) for index in range(4)]
DURATION = (SEGMENT_SAMPLES * 4, RATE)


def test_layout_header_describes_the_track_and_every_segment() -> None:
    layout = _layout(_init(), [_segment(p) for p in PAYLOADS], DURATION)

    header = layout.header
    assert header[:8] == b"fLaC\x00\x00\x00\x22"
    packed = int.from_bytes(header[18:26], "big")
    assert packed >> 44 == RATE
    assert packed & ((1 << 36) - 1) == SEGMENT_SAMPLES * 4
    assert header[26:42] == b"m" * 16
    assert header[42:46] == bytes([0x83]) + (18 * 4).to_bytes(3, "big")
    points = list(struct.iter_unpack(">QQH", header[46:]))
    offsets = [sum(map(len, PAYLOADS[:index])) for index in range(4)]
    assert points == [(i * SEGMENT_SAMPLES, offsets[i], BLOCK) for i in range(4)]
    assert layout.size == len(header) + sum(map(len, PAYLOADS))


def test_layout_header_is_readable_by_a_flac_parser() -> None:
    layout = _layout(_init(), [_segment(p) for p in PAYLOADS], DURATION)
    parsed = FLAC(BytesIO(layout.header + b"".join(PAYLOADS)))
    assert parsed.info.sample_rate == RATE
    assert parsed.info.bits_per_sample == 24
    assert parsed.info.length == SEGMENT_SAMPLES * 4 / RATE
    assert [point.first_sample for point in parsed.seektable.seekpoints] == [
        index * SEGMENT_SAMPLES for index in range(4)
    ]


def test_layout_prefers_the_encoder_sample_count() -> None:
    total = SEGMENT_SAMPLES * 4 - 100
    layout = _layout(_init(total), [_segment(p) for p in PAYLOADS], DURATION)
    assert int.from_bytes(layout.header[18:26], "big") & ((1 << 36) - 1) == total


@pytest.mark.parametrize(
    ("code", "extra", "samples"),
    [(1, b"", 192), (3, b"", 1152), (6, b"\x7f", 128), (7, b"\x01\xff", 512), (12, b"", 4096)],
)
def test_seek_point_uses_the_block_size_of_its_frame(code: int, extra: bytes, samples: int) -> None:
    last = b"\xff\xf8" + bytes([code << 4 | 0xB, 0x1C]) + _coded(FRAMES_PER_SEGMENT) + extra
    layout = _layout(_init(), [_segment(PAYLOADS[0]), _segment(last + bytes(40))], DURATION)
    points = list(struct.iter_unpack(">QQH", layout.header[46:]))
    assert points[1] == (SEGMENT_SAMPLES, len(PAYLOADS[0]), samples)


def test_variable_block_streams_number_samples() -> None:
    second = b"\xff\xf9\xcb\x1c" + _coded(5000) + bytes(40)
    first = b"\xff\xf9" + PAYLOADS[0][2:]
    layout = _layout(_init(), [_segment(first), _segment(second)], DURATION)
    assert struct.unpack(">QQH", layout.header[-18:])[0] == 5000


def test_layout_accepts_boxes_before_the_audio() -> None:
    prefix = _box(b"styp", b"msdh") + _box(b"sidx", b"y" * 24)
    layout = _layout(_init(), [_segment(PAYLOADS[0], prefix=prefix)], DURATION)
    assert layout.payloads[0].size == len(PAYLOADS[0])


@pytest.mark.parametrize(
    ("init", "files", "duration"),
    [
        pytest.param(b"no configuration", [_segment(PAYLOADS[0])], DURATION, id="no-dfla"),
        pytest.param(_init()[:-20], [_segment(PAYLOADS[0])], DURATION, id="short-dfla"),
        pytest.param(
            _init().replace(b"\x00\x00\x00\x32dfLa", b"\x00\x00\x00\x08dfLa"),
            [_segment(PAYLOADS[0])],
            DURATION,
            id="configuration-outside-its-box",
        ),
        pytest.param(_init(), [], DURATION, id="no-segments"),
        pytest.param(_init(), [_segment(b"\x00" * 40)], DURATION, id="not-flac-frames"),
        pytest.param(_init(), [_box(b"moof", b"x" * 40)], DURATION, id="no-mdat"),
        pytest.param(_init(), [bytes(64)], DURATION, id="zero-size-box"),
        pytest.param(
            _init(),
            [_segment(PAYLOADS[0], suffix=_box(b"moof", b""))],
            DURATION,
            id="two-fragments",
        ),
        pytest.param(_init(), [_segment(PAYLOADS[1])], DURATION, id="missing-start"),
        pytest.param(
            _init(), [_segment(PAYLOADS[0]), _segment(PAYLOADS[0])], DURATION, id="numbers-restart"
        ),
        pytest.param(
            _init(), [_segment(b"\xff\xf8\xcb\x1c\xc4\x00")], DURATION, id="bad-frame-number"
        ),
        pytest.param(_init(), [_segment(PAYLOADS[0])], (0, RATE), id="unknown-length"),
        pytest.param(
            _init(),
            [_segment(b"\xff\xf8\x7b\x1c\x00\xff\xff")],
            DURATION,
            id="forbidden-block-size",
        ),
        pytest.param(
            _init(),
            [_segment(b"\xff\xf9\xcb\x1c\x00"), _segment(b"\xff\xf9\xcb\x1c\x01")],
            DURATION,
            id="overlapping-frames",
        ),
    ],
)
def test_layout_rejects_unexpected_segments(
    init: bytes, files: list[bytes], duration: tuple[int, int]
) -> None:
    from tidal_flac_layout import UnsupportedLayoutError

    with pytest.raises(UnsupportedLayoutError):
        _layout(init, files, duration)


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (None, None),
        ("bytes=0-", (0, 100)),
        ("bytes=10-19", (10, 20)),
        ("bytes=90-500", (90, 100)),
        ("bytes=90-9223372036854775807", (90, 100)),
        ("bytes=90-18446744073709551615", (90, 100)),
        ("bytes=-30", (70, 100)),
        ("bytes=-500", (0, 100)),
        ("bytes=-", None),
        ("bytes=20-10", None),
        ("bytes=0-1,5-6", None),
        ("items=0-1", None),
    ],
)
def test_parse_byte_range(value: str | None, expected: tuple[int, int] | None) -> None:
    from tidal_flac_layout import parse_byte_range

    assert parse_byte_range(value, 100) == expected


@pytest.mark.parametrize("value", ["bytes=100-", "bytes=100-200", "bytes=-0"])
def test_parse_byte_range_rejects_a_start_after_the_file(value: str) -> None:
    from tidal_flac_layout import UnsatisfiableRangeError, parse_byte_range

    with pytest.raises(UnsatisfiableRangeError):
        parse_byte_range(value, 100)


class _Cdn:
    """A range-capable CDN that serves the segments and records requests."""

    def __init__(self, files: dict[str, bytes]) -> None:
        self.files = files
        self.requests: list[tuple[str, str]] = []
        self.intercept: Callable[[httpx.Request], httpx.Response | None] = lambda _request: None

    def handle(self, request: httpx.Request) -> httpx.Response:
        requested = request.headers.get("range", "")
        self.requests.append((str(request.url), requested))
        replacement = self.intercept(request)
        if replacement is not None:
            return replacement
        data = self.files[str(request.url)]
        match = re.fullmatch(r"bytes=(\d+)-(\d+)", requested)
        if match is None:
            return httpx.Response(200, content=data)
        start, end = int(match[1]), min(int(match[2]) + 1, len(data))
        headers = {"Content-Range": f"bytes {start}-{end - 1}/{len(data)}"}
        return httpx.Response(206, content=data[start:end], headers=headers)

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(self.handle))


def _info(host: str = CDN) -> dict[str, Any]:
    return {
        "is_dash": True,
        "acodec": "flac",
        "content_type": "audio/mp4",
        "urls": [f"{host}/{index}" for index in range(5)],
        "dash_timeline": (*DURATION, 4),
    }


def _files(host: str = CDN) -> dict[str, bytes]:
    segments = [_init(), *(_segment(payload) for payload in PAYLOADS)]
    return {f"{host}/{index}": data for index, data in enumerate(segments)}


@pytest.fixture
def cdn(monkeypatch: pytest.MonkeyPatch) -> _Cdn:
    """Serve one Hi-Res track whose resolved URLs stay cached."""
    import app as app_module

    server = _Cdn(_files())
    info = _info()

    async def resolve(*_args: Any, **_kwargs: Any) -> Any:
        return info

    monkeypatch.setattr(app_module, "_run_user_api_call", resolve)
    monkeypatch.setattr(app_module, "build_stream_proxy_client", server.client)
    return server


async def _get(client: AsyncClient, byte_range: str | None = None) -> httpx.Response:
    return await client.get(
        "/user/stream/42",
        params={"user_id": "user-1", "quality": "HI_RES_LOSSLESS"},
        headers={"Range": byte_range} if byte_range else {},
    )


@pytest.mark.anyio
async def test_whole_file_is_flac(client: AsyncClient, cdn: _Cdn) -> None:
    response = await _get(client)

    assert response.status_code == 200
    assert response.headers["content-type"] == "audio/flac"
    assert response.headers["accept-ranges"] == "bytes"
    assert response.content[:4] == b"fLaC"
    assert response.content.endswith(b"".join(PAYLOADS))


@pytest.mark.anyio
async def test_ranges_return_the_same_bytes_as_the_whole_file(
    client: AsyncClient, cdn: _Cdn
) -> None:
    whole = (await _get(client)).content
    size = len(whole)
    header = size - sum(map(len, PAYLOADS))
    seam = header + len(PAYLOADS[0])
    spans = [(0, 10), (header - 3, header + 3), (seam - 2, seam + 900), (seam, seam + 1)]

    for start, end in [*spans, (size - 5, size)]:
        response = await _get(client, f"bytes={start}-{end - 1}")
        assert response.status_code == 206
        assert response.headers["content-range"] == f"bytes {start}-{end - 1}/{size}"
        assert response.content == whole[start:end]


@pytest.mark.anyio
async def test_seek_reads_only_the_needed_segment(client: AsyncClient, cdn: _Cdn) -> None:
    size = len((await _get(client)).content)
    cdn.requests.clear()

    response = await _get(client, f"bytes={size - 10}-")

    assert response.content == PAYLOADS[-1][-10:]
    assert [url for url, _range in cdn.requests] == [f"{CDN}/4"]


@pytest.mark.anyio
async def test_range_after_the_file_answers_416(client: AsyncClient, cdn: _Cdn) -> None:
    size = len((await _get(client)).content)
    response = await _get(client, f"bytes={size}-")
    assert response.status_code == 416
    assert response.headers["content-range"] == f"bytes */{size}"


@pytest.mark.anyio
async def test_unsupported_layout_falls_back_and_is_remembered(
    client: AsyncClient, cdn: _Cdn
) -> None:
    cdn.files[f"{CDN}/2"] = _segment(PAYLOADS[0])
    expected = b"".join(cdn.files.values())

    first = await _get(client, "bytes=0-")
    cdn.requests.clear()
    second = await _get(client, "bytes=0-")

    assert first.status_code == second.status_code == 200
    assert first.headers["content-type"] == "audio/mp4"
    assert first.content == second.content == expected
    assert [requested for _url, requested in cdn.requests] == [""] * 5


@pytest.mark.anyio
async def test_cdn_without_ranges_falls_back(client: AsyncClient, cdn: _Cdn) -> None:
    cdn.intercept = lambda request: httpx.Response(200, content=cdn.files[str(request.url)])
    response = await _get(client, "bytes=0-")
    assert response.status_code == 200
    assert response.content == b"".join(cdn.files.values())


@pytest.mark.anyio
async def test_format_stays_the_same_after_a_failed_size_lookup(
    client: AsyncClient, cdn: _Cdn, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app as app_module

    def fail_ranges(request: httpx.Request) -> httpx.Response | None:
        return httpx.Response(503) if "range" in request.headers else None

    cdn.intercept = fail_ranges
    assert (await _get(client, "bytes=0-")).headers["content-type"] == "audio/mp4"

    cdn.intercept = lambda _request: None
    later = await _get(client, "bytes=600-")
    assert later.status_code == 200
    assert later.headers["content-type"] == "audio/mp4"
    assert later.content == b"".join(cdn.files.values())

    async def resolve_again(*_args: Any, **_kwargs: Any) -> Any:
        return _info()

    monkeypatch.setattr(app_module, "_run_user_api_call", resolve_again)
    assert (await _get(client, "bytes=0-")).headers["content-type"] == "audio/flac"


@pytest.mark.anyio
async def test_slow_size_lookup_falls_back(
    client: AsyncClient, cdn: _Cdn, monkeypatch: pytest.MonkeyPatch
) -> None:
    import tidal_seekable

    monkeypatch.setattr(tidal_seekable, "_PROBE_TIMEOUT_SECONDS", 0)
    response = await _get(client)
    assert response.status_code == 200
    assert response.headers["content-type"] == "audio/mp4"


@pytest.mark.anyio
@pytest.mark.parametrize("status", [401, 403])
async def test_rejected_urls_are_resolved_again_once(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, status: int
) -> None:
    import app as app_module

    stale, fresh = "https://stale.example", CDN
    server = _Cdn(_files(fresh))
    server.intercept = lambda request: (
        httpx.Response(status) if str(request.url).startswith(stale) else None
    )
    infos = [_info(stale), _info(fresh)]

    async def resolve(*_args: Any, **_kwargs: Any) -> Any:
        return infos.pop(0)

    monkeypatch.setattr(app_module, "_run_user_api_call", resolve)
    monkeypatch.setattr(app_module, "build_stream_proxy_client", server.client)

    response = await _get(client, "bytes=0-")
    assert response.status_code == 206
    assert response.content.endswith(b"".join(PAYLOADS))
    assert infos == []


@pytest.mark.anyio
async def test_urls_rejected_twice_answer_502(client: AsyncClient, cdn: _Cdn) -> None:
    cdn.intercept = lambda _request: httpx.Response(403)
    assert (await _get(client)).status_code == 502


@pytest.mark.anyio
async def test_short_segment_ends_the_response(client: AsyncClient, cdn: _Cdn) -> None:
    whole = (await _get(client)).content
    header = len(whole) - sum(map(len, PAYLOADS))

    def truncate(request: httpx.Request) -> httpx.Response | None:
        if not str(request.url).endswith("/2"):
            return None
        headers = {"Content-Range": f"bytes 56-{55 + len(PAYLOADS[1])}/{len(PAYLOADS[1]) + 56}"}
        return httpx.Response(206, content=PAYLOADS[1][:100], headers=headers)

    cdn.intercept = truncate
    response = await _get(client)
    assert response.content == whole[: header + len(PAYLOADS[0]) + 100]


@pytest.mark.anyio
async def test_fallback_after_a_refresh_uses_the_new_urls(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app as app_module

    stale = "https://stale.example"
    server = _Cdn(_files())

    def respond(request: httpx.Request) -> httpx.Response | None:
        if str(request.url).startswith(stale):
            return httpx.Response(403)
        return httpx.Response(503) if "range" in request.headers else None

    server.intercept = respond
    infos = [_info(stale), _info()]

    async def resolve(*_args: Any, **_kwargs: Any) -> Any:
        return infos.pop(0)

    monkeypatch.setattr(app_module, "_run_user_api_call", resolve)
    monkeypatch.setattr(app_module, "build_stream_proxy_client", server.client)

    response = await _get(client)
    assert response.status_code == 200
    assert response.content == b"".join(server.files.values())
    assert infos == []


@pytest.mark.anyio
async def test_rejection_wins_over_an_earlier_failure(
    cdn: _Cdn, monkeypatch: pytest.MonkeyPatch
) -> None:
    import tidal_seekable

    order: list[str] = []

    async def fail(_client: Any, _slots: Any, url: str) -> Any:
        order.append(url)
        raise httpx.HTTPError("503") if url == "first" else tidal_seekable.SegmentRejectedError

    monkeypatch.setattr(tidal_seekable, "_fetch_head", fail)
    with pytest.raises(tidal_seekable.SegmentRejectedError):
        await tidal_seekable._fetch_heads(cdn.client(), ["first", "second"])
    assert order == ["first", "second"]


@pytest.mark.anyio
@pytest.mark.parametrize("first_is_seekable", [True, False])
async def test_concurrent_requests_use_the_first_outcome(
    cdn: _Cdn, monkeypatch: pytest.MonkeyPatch, first_is_seekable: bool
) -> None:
    import tidal_seekable
    from tidal_flac_layout import UnsupportedLayoutError

    info = _info()
    first = object() if first_is_seekable else None

    async def finish_second(*_args: Any) -> Any:
        info["flac_layout"] = first
        if first_is_seekable:
            raise UnsupportedLayoutError("ranges ignored")
        return object()

    monkeypatch.setattr(tidal_seekable, "_load_layout", finish_second)
    assert await tidal_seekable._find_layout(cdn.client(), info, 42) is first
    assert info["flac_layout"] is first


class _TrackedStream(httpx.AsyncByteStream):
    """An upstream body that stays open until the caller closes it."""

    def __init__(self, data: bytes) -> None:
        self.data = data
        self.closed = False

    async def __aiter__(self) -> Any:
        for start in range(0, len(self.data), 100):
            yield self.data[start : start + 100]

    async def aclose(self) -> None:
        self.closed = True


@pytest.mark.anyio
@pytest.mark.parametrize(("sent_before", "opened"), [(0, 1), (1, 1), (5, 2)])
async def test_disconnect_closes_every_upstream_response(
    cdn: _Cdn, sent_before: int, opened: int
) -> None:
    """Disconnect at the headers, in the first segment and in the second one.

    Each segment fills four chunks, so its upstream response is still open.
    """
    import tidal_seekable

    payloads = [_payload(index * FRAMES_PER_SEGMENT, size=200_000) for index in range(4)]
    cdn.files.update({f"{CDN}/{i}": _segment(p) for i, p in enumerate(payloads, 1)})
    info = _info()
    first = await tidal_seekable.open_seekable_flac(cdn.client(), info, "bytes=0-9", 42)
    assert first is not None
    bodies: list[_TrackedStream] = []
    serve = cdn.handle

    def tracked(request: httpx.Request) -> httpx.Response:
        answer = serve(request)
        bodies.append(_TrackedStream(answer.content))
        content_range = {"Content-Range": answer.headers["content-range"]}
        return httpx.Response(answer.status_code, headers=content_range, stream=bodies[-1])

    upstream = httpx.AsyncClient(transport=httpx.MockTransport(tracked))
    header = info["flac_layout"].header
    response = await tidal_seekable.open_seekable_flac(upstream, info, f"bytes={len(header)}-", 42)
    assert response is not None
    messages: list[Any] = []

    async def send(message: Any) -> None:
        if len(messages) == sent_before:
            raise OSError("client is gone")
        messages.append(message)

    async def receive() -> Any:
        return {"type": "http.disconnect"}

    scope = {"type": "http", "asgi": {"spec_version": "2.4"}}
    with pytest.raises(ClientDisconnect):
        await response(scope, receive, send)
    assert [body.closed for body in bodies] == [True] * opened
    assert upstream.is_closed


@pytest.mark.anyio
async def test_large_segments_are_not_downloaded_before_playback(
    client: AsyncClient, cdn: _Cdn
) -> None:
    payloads = [_payload(index * FRAMES_PER_SEGMENT, size=200_000) for index in range(4)]
    cdn.files.update({f"{CDN}/{i}": _segment(p) for i, p in enumerate(payloads, 1)})

    response = await _get(client, "bytes=0-9")

    assert response.content[:4] == b"fLaC"
    assert sorted(cdn.requests) == [(f"{CDN}/{index}", "bytes=0-16383") for index in range(5)]
    cdn.requests.clear()

    size = int(response.headers["content-range"].rpartition("/")[2])
    await _get(client, f"bytes={size - 100}-")
    end = len(cdn.files[f"{CDN}/4"])
    assert cdn.requests == [(f"{CDN}/4", f"bytes={end - 100}-{end - 1}")]
