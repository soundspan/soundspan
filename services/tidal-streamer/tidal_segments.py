"""Bounded downloads of TIDAL audio segments and cover art for one song."""

import time
from typing import BinaryIO

import httpx

_READ_TIMEOUT_SECONDS = 30.0
_CONNECT_TIMEOUT_SECONDS = 10.0
# Stay below the backend's five-minute request timeout, so a retry never overlaps.
_DOWNLOAD_DEADLINE_SECONDS = 240.0
# One retry follows each delay.
_RETRY_DELAYS = (0.5, 2.0)
# Artwork is optional, so it gets one short attempt. TIDAL covers are at most 1280 pixels wide.
_COVER_DEADLINE_SECONDS = 15.0
_COVER_MAX_BYTES = 10 * 1024 * 1024
_JPEG_MAGIC = b"\xff\xd8"
_TRANSIENT_STATUSES = frozenset({408, 425, 429, 500, 502, 503, 504})


class SegmentDownloadError(Exception):
    """An audio segment could not be fetched completely."""


class CoverDownloadError(Exception):
    """Cover art could not be fetched as a JPEG within its limits."""


class _TransientSegmentError(SegmentDownloadError):
    """A segment failure that another attempt can fix."""


def write_audio_segments(urls: list[str], output: BinaryIO) -> None:
    """Write all segments to a seekable output, or raise when any part is missing."""
    if not urls:
        raise SegmentDownloadError("The audio stream has no segments")
    deadline = time.monotonic() + _DOWNLOAD_DEADLINE_SECONDS
    with httpx.Client(follow_redirects=True, headers={"Accept-Encoding": "identity"}) as client:
        for number, url in enumerate(urls, start=1):
            try:
                _write_with_retries(client, url, output, deadline)
            except SegmentDownloadError as error:
                # Signed URLs are credentials, so name the segment by its position.
                raise SegmentDownloadError(
                    f"Audio segment {number} of {len(urls)} failed: {error}"
                ) from error


def _write_with_retries(client: httpx.Client, url: str, output: BinaryIO, deadline: float) -> None:
    """Write one segment, repeating only failures that can pass."""
    start = output.tell()
    for delay in (*_RETRY_DELAYS, None):
        try:
            _write_segment(client, url, output, deadline)
            return
        except _TransientSegmentError:
            if delay is None:
                raise
            time.sleep(min(delay, _time_left(deadline)))
            # Drop what the failed attempt stored.
            output.seek(start)
            output.truncate()


def _write_segment(client: httpx.Client, url: str, output: BinaryIO, deadline: float) -> None:
    """Stream one segment to the output once and check its status and length."""
    start = output.tell()
    try:
        with client.stream("GET", url, timeout=_request_timeout(_time_left(deadline))) as response:
            _require_success(response.status_code)
            for chunk in response.iter_bytes():
                _time_left(deadline)
                output.write(chunk)
            declared = response.headers.get("Content-Length")
            received = response.num_bytes_downloaded
    except httpx.TransportError as error:
        raise _TransientSegmentError(type(error).__name__) from None
    except (httpx.HTTPError, httpx.InvalidURL) as error:
        raise SegmentDownloadError(type(error).__name__) from None
    # A compressed answer can have a wire length and still hold no audio.
    if output.tell() == start or (declared is not None and declared != str(received)):
        raise _TransientSegmentError("incomplete body")


def fetch_cover(url: str) -> bytes:
    """Download one JPEG cover in a single attempt, or raise CoverDownloadError."""
    deadline = time.monotonic() + _COVER_DEADLINE_SECONDS
    image = bytearray()
    try:
        with httpx.stream(
            "GET", url, timeout=_request_timeout(_COVER_DEADLINE_SECONDS), follow_redirects=True
        ) as response:
            if response.status_code != 200:
                raise CoverDownloadError(f"HTTP {response.status_code}")
            for chunk in response.iter_bytes():
                image += chunk
                if len(image) > _COVER_MAX_BYTES or time.monotonic() >= deadline:
                    raise CoverDownloadError("the size or time limit was exceeded")
    except (httpx.HTTPError, httpx.InvalidURL) as error:
        raise CoverDownloadError(type(error).__name__) from None
    if not image.startswith(_JPEG_MAGIC):
        raise CoverDownloadError("the answer is not a JPEG image")
    return bytes(image)


def _request_timeout(left: float) -> httpx.Timeout:
    """Cap the connect and read timeouts to the time that is left."""
    return httpx.Timeout(
        min(_READ_TIMEOUT_SECONDS, left), connect=min(_CONNECT_TIMEOUT_SECONDS, left)
    )


def _require_success(status: int) -> None:
    """Accept only a complete response, and mark the statuses worth another attempt."""
    if status in _TRANSIENT_STATUSES:
        raise _TransientSegmentError(f"HTTP {status}")
    if status != 200:
        raise SegmentDownloadError(f"HTTP {status}")


def _time_left(deadline: float) -> float:
    """Return the remaining seconds, or fail the download when none are left."""
    left = deadline - time.monotonic()
    if left <= 0:
        raise SegmentDownloadError("the download deadline passed")
    return left
