"""Byte layout of a seekable FLAC file built from segmented FLAC-in-MP4 audio.

A FLAC-in-MP4 sample is one whole FLAC frame, so the ``mdat`` payloads of
consecutive segments join into the frames of a native FLAC file. Only a new
header is needed. The audio is never decoded or encoded.
"""

import re
import struct
from collections.abc import Iterator, Sequence
from dataclasses import dataclass

_STREAMINFO_LENGTH = 34
_STREAMINFO_BLOCK = 0
_SEEKTABLE_BLOCK = 3
_LAST_BLOCK_FLAG = 0x80
_MAX_BLOCK_SIZE = 0xFFFF
_TOTAL_SAMPLES_MASK = (1 << 36) - 1
# Some players send the largest 64-bit number, which has 20 digits, as the end.
_BYTE_RANGE = re.compile(r"bytes=([0-9]{0,20})-([0-9]{0,20})", re.IGNORECASE)


class UnsupportedLayoutError(ValueError):
    """The segments do not have the layout that a seekable FLAC file needs."""


class UnsatisfiableRangeError(ValueError):
    """The requested byte range starts after the end of the file."""


@dataclass(frozen=True)
class SegmentHead:
    """The first bytes of one upstream file and its full size."""

    url: str
    head: bytes
    size: int


@dataclass(frozen=True)
class FilePart:
    """A byte span of one upstream file. ``end`` is exclusive."""

    url: str
    start: int
    end: int

    @property
    def size(self) -> int:
        """Return the number of bytes in this span."""
        return self.end - self.start


@dataclass(frozen=True)
class FlacLayout:
    """A FLAC header followed by the frame payload of each segment."""

    header: bytes
    payloads: tuple[FilePart, ...]

    @property
    def size(self) -> int:
        """Return the size of the complete FLAC file."""
        return len(self.header) + sum(part.size for part in self.payloads)


@dataclass(frozen=True)
class _StreamInfo:
    """The STREAMINFO fields that locate frames in time."""

    block: bytes
    block_size: int
    sample_rate: int
    total_samples: int


def _read_stream_info(init: bytes) -> _StreamInfo:
    """Read STREAMINFO from the ``dfLa`` box of an MP4 initialization segment."""
    box = init.find(b"dfLa") - 4
    size = int.from_bytes(init[box : box + 4], "big") if box >= 0 else 0
    # Skip the box size and type, then one version byte and three flag bytes.
    config = init[box + 12 : box + size]
    header, block = config[:4], config[4 : 4 + _STREAMINFO_LENGTH]
    if len(block) != _STREAMINFO_LENGTH:
        raise UnsupportedLayoutError("initialization segment has no FLAC configuration")
    if header[0] & 0x7F != _STREAMINFO_BLOCK or header[1:] != b"\x00\x00\x22":
        raise UnsupportedLayoutError("FLAC configuration does not start with STREAMINFO")
    packed = int.from_bytes(block[10:18], "big")
    info = _StreamInfo(
        block=block,
        block_size=int.from_bytes(block[2:4], "big"),
        sample_rate=packed >> 44,
        total_samples=packed & _TOTAL_SAMPLES_MASK,
    )
    if not info.block_size or not info.sample_rate:
        raise UnsupportedLayoutError("STREAMINFO has no block size or sample rate")
    return info


def _locate_payload(segment: SegmentHead) -> int:
    """Return the offset of the frames in a segment whose last box is ``mdat``."""
    offset = 0
    while offset + 8 <= len(segment.head):
        size, kind = struct.unpack_from(">I4s", segment.head, offset)
        if kind == b"mdat":
            if offset + size != segment.size:
                raise UnsupportedLayoutError("segment has data after its audio frames")
            return offset + 8
        if size < 8:
            raise UnsupportedLayoutError("segment has a box with an unsupported size")
        offset += size
    raise UnsupportedLayoutError("segment audio frames were not found")


def _read_coded_number(data: bytes) -> tuple[int, int]:
    """Decode the variable-length number of a FLAC frame header and its length."""
    first = data[0] if data else 0xFF
    if first < 0x80:
        return first, 1
    length = 8 - (first ^ 0xFF).bit_length()
    following = data[1:length]
    if not 2 <= length <= 7 or len(following) != length - 1:
        raise UnsupportedLayoutError("FLAC frame number is invalid")
    value = first & (0x7F >> length)
    for byte in following:
        if byte & 0xC0 != 0x80:
            raise UnsupportedLayoutError("FLAC frame number is invalid")
        value = value << 6 | byte & 0x3F
    return value, length


def _read_block_size(code: int, extra: bytes) -> int:
    """Decode the block size of one frame (RFC 9639 section 9.1.1)."""
    if code == 1:
        return 192
    if 2 <= code <= 5:
        return 144 << code
    if code >= 8:
        return 1 << code
    size = {6: 1, 7: 2}.get(code, 0)
    if not size or len(extra) < size:
        raise UnsupportedLayoutError("FLAC frame has an unknown block size")
    samples = int.from_bytes(extra[:size], "big") + 1
    if samples > _MAX_BLOCK_SIZE:
        raise UnsupportedLayoutError("FLAC frame has a forbidden block size")
    return samples


def _read_frame_start(frame: bytes, stream_block_size: int) -> tuple[int, int]:
    """Return a frame's first sample in the whole track and its sample count."""
    if frame[:2] not in (b"\xff\xf8", b"\xff\xf9") or len(frame) < 5:
        raise UnsupportedLayoutError("segment does not start with a FLAC frame")
    number, length = _read_coded_number(frame[4:11])
    block_size = _read_block_size(frame[2] >> 4, frame[4 + length :])
    # The last bit is clear when frames are numbered instead of samples.
    is_sample_number = frame[1] & 1
    return number if is_sample_number else number * stream_block_size, block_size


def _build_header(info: _StreamInfo, total_samples: int, points: bytes) -> bytes:
    """Build the FLAC marker, STREAMINFO and seek table."""
    packed = int.from_bytes(info.block[10:18], "big") & ~_TOTAL_SAMPLES_MASK
    stream_info = info.block[:10] + (packed | total_samples).to_bytes(8, "big") + info.block[18:]
    return b"".join(
        (
            b"fLaC",
            struct.pack(">I", _STREAMINFO_BLOCK << 24 | len(stream_info)),
            stream_info,
            struct.pack(">I", (_LAST_BLOCK_FLAG | _SEEKTABLE_BLOCK) << 24 | len(points)),
            points,
        )
    )


def build_flac_layout(
    init: bytes, segments: Sequence[SegmentHead], duration: tuple[int, int]
) -> FlacLayout:
    """Lay out segments as one FLAC file with a seek point for each segment.

    ``duration`` is the manifest length as (units, units per second). It is used
    when STREAMINFO does not hold the number of samples.
    """
    info = _read_stream_info(init)
    units, timescale = duration
    total_samples = info.total_samples or units * info.sample_rate // max(timescale, 1)
    payloads: list[FilePart] = []
    points = bytearray()
    position = next_sample = 0
    for segment in segments:
        start = _locate_payload(segment)
        sample, samples = _read_frame_start(segment.head[start:], info.block_size)
        if sample < next_sample or (not payloads and sample != 0):
            raise UnsupportedLayoutError("FLAC frame numbers are not continuous")
        points += struct.pack(">QQH", sample, position, samples)
        payloads.append(FilePart(segment.url, start, segment.size))
        position += segment.size - start
        last_sample, next_sample = sample, sample + samples
    if not payloads or not last_sample < total_samples <= _TOTAL_SAMPLES_MASK:
        raise UnsupportedLayoutError("track length is unknown")
    return FlacLayout(_build_header(info, total_samples, bytes(points)), tuple(payloads))


def parse_byte_range(value: str | None, size: int) -> tuple[int, int] | None:
    """Return the requested span with an exclusive end, or None for the whole file.

    Invalid and multi-part ranges are ignored, as RFC 9110 section 14.2 allows.
    """
    match = _BYTE_RANGE.fullmatch((value or "").strip())
    if match is None or match.group(0).endswith("=-"):
        return None
    first, last = match.groups()
    if not first:
        start, end = max(size - int(last), 0), size
    else:
        start, end = int(first), min(int(last) + 1, size) if last else size
        if last and int(last) < start:
            return None
    if start >= size:
        raise UnsatisfiableRangeError(value)
    return start, end


def select_parts(layout: FlacLayout, start: int, end: int) -> Iterator[bytes | FilePart]:
    """Yield the header bytes and upstream spans that make up one file span."""
    if start < len(layout.header):
        yield layout.header[start:end]
    position = len(layout.header)
    for part in layout.payloads:
        first = max(start - position, 0)
        last = min(end - position, part.size)
        if first < last:
            yield FilePart(part.url, part.start + first, part.start + last)
        position += part.size
