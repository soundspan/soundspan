"""Seekable delivery of segmented FLAC streams."""

import asyncio
import re
from collections.abc import AsyncGenerator, Sequence
from contextlib import aclosing
from typing import Any

import httpx
from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from starlette.types import Receive, Scope, Send
from tidal_flac_layout import (
    FilePart,
    FlacLayout,
    SegmentHead,
    UnsatisfiableRangeError,
    UnsupportedLayoutError,
    build_flac_layout,
    parse_byte_range,
    select_parts,
)
from tidal_runtime import JsonObject, log

from services.common.logging_utils import exception_diagnostics

# Holds the boxes before the audio of a four-second segment at 192 kHz.
_HEAD_BYTES = 16 * 1024
_MAX_SEGMENTS = 2000
_PROBE_CONCURRENCY = 16
_PROBE_TIMEOUT_SECONDS = 10
_LAYOUT_KEY = "flac_layout"
_CONTENT_RANGE = re.compile(r"bytes ([0-9]{1,18})-[0-9]{1,18}/([0-9]{1,18})")


class SegmentRejectedError(Exception):
    """TIDAL refused a segment URL, so the URL must be resolved again."""


class _OwningResponse(StreamingResponse):
    """A streaming response that closes its upstream resources in every case.

    A disconnect can leave the body generator suspended, or not started at all.
    Its own cleanup then does not run in time to release them.
    """

    def __init__(self, *args: Any, resources: Sequence[Any], **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._resources = resources

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Send the response, then close the upstream resources."""
        try:
            await super().__call__(scope, receive, send)
        finally:
            for resource in self._resources:
                await resource.aclose()


async def _open_span(client: httpx.AsyncClient, part: FilePart) -> tuple[httpx.Response, int]:
    """Open one byte span and return the response with the full file size."""
    headers = {"Range": f"bytes={part.start}-{part.end - 1}", "Accept-Encoding": "identity"}
    response = await client.send(
        client.build_request("GET", part.url, headers=headers), stream=True
    )
    if response.status_code in (401, 403):
        await response.aclose()
        raise SegmentRejectedError
    match = _CONTENT_RANGE.fullmatch(response.headers.get("content-range", ""))
    if response.status_code == 206 and match and int(match.group(1)) == part.start:
        return response, int(match.group(2))
    await response.aclose()
    if response.status_code < 400:
        raise UnsupportedLayoutError("TIDAL ignored a segment byte range")
    raise httpx.HTTPError(f"segment returned HTTP {response.status_code}")


async def _read_span(response: httpx.Response, size: int) -> AsyncGenerator[bytes, None]:
    """Yield at most ``size`` bytes and always close the response."""
    try:
        async for chunk in response.aiter_bytes(chunk_size=65536):
            yield chunk[:size]
            size -= len(chunk)
            if size <= 0:
                return
        raise httpx.HTTPError("segment ended early")
    finally:
        await response.aclose()


async def _fetch_head(client: httpx.AsyncClient, slots: asyncio.Semaphore, url: str) -> SegmentHead:
    """Read the first bytes and the full size of one upstream file."""
    async with slots:
        response, size = await _open_span(client, FilePart(url, 0, _HEAD_BYTES))
        chunks = [chunk async for chunk in _read_span(response, min(size, _HEAD_BYTES))]
        return SegmentHead(url, b"".join(chunks), size)


async def _fetch_heads(client: httpx.AsyncClient, urls: Sequence[str]) -> list[SegmentHead]:
    """Read all segment heads with bounded concurrency and one deadline."""
    slots = asyncio.Semaphore(_PROBE_CONCURRENCY)
    try:
        async with asyncio.timeout(_PROBE_TIMEOUT_SECONDS), asyncio.TaskGroup() as group:
            tasks = [group.create_task(_fetch_head(client, slots, url)) for url in urls]
    except ExceptionGroup as failures:
        rejected = (e for e in failures.exceptions if isinstance(e, SegmentRejectedError))
        raise next(rejected, failures.exceptions[0]) from None
    return [task.result() for task in tasks]


async def _load_layout(client: httpx.AsyncClient, info: JsonObject) -> FlacLayout:
    """Build the FLAC layout for one resolved stream."""
    urls = info["urls"]
    units, timescale, count = info["dash_timeline"]
    if not 0 < count <= _MAX_SEGMENTS or len(urls) != count + 1:
        raise UnsupportedLayoutError("manifest does not list one URL for each segment")
    init, *segments = await _fetch_heads(client, urls)
    return build_flac_layout(init.head, segments, (units, timescale))


async def _find_layout(
    client: httpx.AsyncClient, info: JsonObject, track_id: int
) -> FlacLayout | None:
    """Return the layout kept with the stream URLs, or None when seeking is impossible.

    The first outcome stays in use as long as the URLs are cached, also after a
    network failure. A player that received the joined MP4 must not get FLAC bytes
    for a later range, because the two files have different offsets.
    """
    if _LAYOUT_KEY not in info:
        layout = await _try_layout(client, info, track_id)
        # A request that ran at the same time may have stored its outcome first.
        info.setdefault(_LAYOUT_KEY, layout)
    stored: FlacLayout | None = info[_LAYOUT_KEY]
    return stored


async def _try_layout(
    client: httpx.AsyncClient, info: JsonObject, track_id: int
) -> FlacLayout | None:
    """Build the layout, or log why the song plays without seeking."""
    try:
        return await _load_layout(client, info)
    except UnsupportedLayoutError as error:
        log.warning("TIDAL track %s cannot be made seekable: %s", track_id, error)
    except (httpx.HTTPError, TimeoutError) as error:
        log.warning(
            "Could not read TIDAL segment sizes for track %s: %s: %s",
            track_id,
            *exception_diagnostics(error)[:2],
        )
    return None


async def _stream_parts(
    client: httpx.AsyncClient,
    parts: Sequence[bytes | FilePart],
    opened: httpx.Response | None,
    track_id: int,
) -> AsyncGenerator[bytes, None]:
    """Yield the selected spans in order. ``opened`` serves the first upstream span.

    The response closes this generator, the first upstream span and the client.
    """
    try:
        for part in parts:
            if isinstance(part, bytes):
                yield part
                continue
            if opened is None:
                opened, _size = await _open_span(client, part)
            async with aclosing(_read_span(opened, part.size)) as chunks:
                async for chunk in chunks:
                    yield chunk
            opened = None
    except (
        httpx.HTTPError,
        httpx.StreamError,
        SegmentRejectedError,
        UnsupportedLayoutError,
    ) as error:
        log.warning(
            "TIDAL segment read failed for track %s: %s: %s",
            track_id,
            *exception_diagnostics(error)[:2],
        )


def _select_range(layout: FlacLayout, range_header: str | None) -> tuple[int, int] | None:
    """Parse the client range, or answer 416 when it starts after the file."""
    try:
        return parse_byte_range(range_header, layout.size)
    except UnsatisfiableRangeError:
        raise HTTPException(
            status_code=416,
            detail="Requested range not satisfiable",
            headers={"Content-Range": f"bytes */{layout.size}"},
        ) from None


async def _open_first_span(
    client: httpx.AsyncClient, parts: Sequence[bytes | FilePart], track_id: int
) -> httpx.Response | None:
    """Open the first upstream span before the response status is committed."""
    first = next((part for part in parts if isinstance(part, FilePart)), None)
    if first is None:
        return None
    try:
        return (await _open_span(client, first))[0]
    except (httpx.HTTPError, UnsupportedLayoutError) as error:
        log.error(
            "TIDAL segment request failed for track %s: %s: %s",
            track_id,
            *exception_diagnostics(error)[:2],
        )
        raise HTTPException(status_code=502, detail="Failed to fetch TIDAL DASH stream") from error


async def _respond(
    client: httpx.AsyncClient, info: JsonObject, range_header: str | None, track_id: int
) -> StreamingResponse | None:
    """Answer one request from the FLAC layout. The response then owns the client."""
    layout = await _find_layout(client, info, track_id)
    if layout is None:
        return None
    selected = _select_range(layout, range_header)
    start, end = selected or (0, layout.size)
    parts = list(select_parts(layout, start, end))
    opened = await _open_first_span(client, parts, track_id)
    headers = {"Accept-Ranges": "bytes", "Cache-Control": "no-cache"}
    if selected:
        headers["Content-Range"] = f"bytes {start}-{end - 1}/{layout.size}"
    body = _stream_parts(client, parts, opened, track_id)
    return _OwningResponse(
        body,
        resources=[body, opened, client] if opened else [body, client],
        status_code=206 if selected else 200,
        media_type="audio/flac",
        headers=headers,
    )


def can_be_seekable(info: JsonObject) -> bool:
    """Report whether a resolved stream is segmented FLAC with a known timeline."""
    return bool(info.get("is_dash") and info.get("acodec") == "flac" and info.get("dash_timeline"))


async def open_seekable_flac(
    client: Any, info: JsonObject, range_header: str | None, track_id: int
) -> StreamingResponse | None:
    """Serve segmented FLAC as one seekable file, or return None when that is impossible.

    Raises SegmentRejectedError when the stream URLs must be resolved again. The
    client is closed unless a response is returned.
    """
    response = None
    try:
        response = await _respond(client, info, range_header, track_id)
        return response
    finally:
        if response is None:
            await client.aclose()
