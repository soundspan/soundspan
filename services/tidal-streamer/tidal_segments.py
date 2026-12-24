"""Fetch every audio segment of a TIDAL stream completely, or fail the download."""

import time

import httpx

_READ_TIMEOUT_SECONDS = 30.0
_CONNECT_TIMEOUT_SECONDS = 10.0
# Stay below the backend's five-minute request timeout, so a retry never overlaps.
_DOWNLOAD_DEADLINE_SECONDS = 240.0
# One retry follows each delay.
_RETRY_DELAYS = (0.5, 2.0)
_TRANSIENT_STATUSES = frozenset({408, 425, 429, 500, 502, 503, 504})


class SegmentDownloadError(Exception):
    """An audio segment could not be fetched completely."""


class _TransientSegmentError(SegmentDownloadError):
    """A segment failure that another attempt can fix."""


def fetch_audio_segments(urls: list[str]) -> bytes:
    """Download and join all segments, never returning audio with a missing part."""
    if not urls:
        raise SegmentDownloadError("The audio stream has no segments")
    deadline = time.monotonic() + _DOWNLOAD_DEADLINE_SECONDS
    segments: list[bytes] = []
    with httpx.Client(follow_redirects=True, headers={"Accept-Encoding": "identity"}) as client:
        for number, url in enumerate(urls, start=1):
            try:
                segments.append(_fetch_with_retries(client, url, deadline))
            except SegmentDownloadError as error:
                # Signed URLs are credentials, so name the segment by its position.
                raise SegmentDownloadError(
                    f"Audio segment {number} of {len(urls)} failed: {error}"
                ) from error
    return b"".join(segments)


def _fetch_with_retries(client: httpx.Client, url: str, deadline: float) -> bytes:
    """Fetch one segment, repeating only failures that can pass."""
    for delay in (*_RETRY_DELAYS, None):
        try:
            return _fetch_segment(client, url, deadline)
        except _TransientSegmentError:
            if delay is None:
                raise
            time.sleep(min(delay, _time_left(deadline)))
    raise AssertionError("unreachable: the last attempt returns or raises")


def _fetch_segment(client: httpx.Client, url: str, deadline: float) -> bytes:
    """Fetch one segment once and check its status and length."""
    body = bytearray()
    left = _time_left(deadline)
    timeout = httpx.Timeout(
        min(_READ_TIMEOUT_SECONDS, left), connect=min(_CONNECT_TIMEOUT_SECONDS, left)
    )
    try:
        with client.stream("GET", url, timeout=timeout) as response:
            _require_success(response.status_code)
            for chunk in response.iter_bytes():
                _time_left(deadline)
                body += chunk
            declared = response.headers.get("Content-Length")
            received = response.num_bytes_downloaded
    except httpx.TransportError as error:
        raise _TransientSegmentError(type(error).__name__) from None
    except (httpx.HTTPError, httpx.InvalidURL) as error:
        raise SegmentDownloadError(type(error).__name__) from None
    if not body or (declared is not None and declared != str(received)):
        raise _TransientSegmentError("incomplete body")
    return bytes(body)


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
