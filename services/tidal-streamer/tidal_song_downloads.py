"""Download, check and file TIDAL tracks for albums, admin downloads and saved plays."""

from __future__ import annotations

import subprocess
from collections.abc import Callable, Sequence
from functools import partial
from pathlib import Path
from typing import Any

from tidal_broken_files import BrokenFile, is_broken, making_room, split_existing
from tidal_downloads import (
    _DASH_MANIFEST_MIME_TYPE,
    _DASH_NS,
    _DOWNLOAD_INSTALL_LOCK,
    JsonObject,
    TrackDownloadAPIProtocol,
    _build_download_result,
    _build_library_target,
    _embed_download_metadata,
    _extract_staged_codec,
    _find_segment_template,
    _parse_dash_mpd,
    _prepend_dash_init_segment,
    _read_embedded_tidal_id,
    log,
)
from tidal_segments import fetch_cover, write_audio_segments
from tiddl.core.metadata import Cover
from tiddl.core.utils import parse_track_stream
from tiddl.core.utils.format import format_template

from services.common.audio_completeness import IncompleteAudioError, require_complete_audio
from services.common.download_paths import sanitize_download_relative_path
from services.common.library_publish import FiledTrack, LibraryTarget, staging_directory
from services.common.logging_utils import exception_diagnostics

_LOSSLESS_QUALITIES = frozenset({"LOSSLESS", "HI_RES_LOSSLESS"})
_PROBE_TIMEOUT_SECONDS = 30


class LosslessUnavailableError(Exception):
    """TIDAL did not offer or deliver FLAC for a download that requires lossless audio."""


def _listed_segment_urls(stream: Any, urls: list[str]) -> list[str]:
    """Return exactly the segments that a DASH manifest lists, after its init segment.

    tiddl counts from 0 to the segment total, which is one number too many unless
    number 0 is the init segment.
    """
    if getattr(stream, "manifestMimeType", None) != _DASH_MANIFEST_MIME_TYPE:
        return urls
    tree = _parse_dash_mpd(stream.manifest)
    template = _find_segment_template(tree) if tree is not None else None
    media = template.get("media") if template is not None else None
    if template is None or not media:
        return urls
    first = int(template.get("startNumber", "1"))
    timeline = template.findall(f"{_DASH_NS}SegmentTimeline/{_DASH_NS}S")
    total = sum(1 + int(entry.get("r", "0")) for entry in timeline)
    listed = [media.replace("$Number$", str(number)) for number in range(first, first + total)]
    init_url = template.get("initialization")
    if not init_url:
        return listed
    return [init_url, *(url for url in listed if url != init_url)]


def _probe_audio_codec(path: Path) -> str | None:
    """Return the codec of the first audio stream, or None when it is not known."""
    command = [
        "ffprobe",
        *("-v", "quiet"),
        *("-select_streams", "a:0"),
        *("-show_entries", "stream=codec_name"),
        *("-of", "default=noprint_wrappers=1:nokey=1"),
        str(path),
    ]
    try:
        result = subprocess.run(  # noqa: S603 -- argv is built from code-owned ffprobe options
            command,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=_PROBE_TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0:
        return None
    return result.stdout.decode(errors="replace").strip() or None


def _require_native_flac(staged: Path) -> None:
    """Accept only a native FLAC file, whatever quality TIDAL reported.

    Only a confirmed other codec means that TIDAL has no lossless audio. FLAC that is
    still inside MP4 is a failed extraction, which another attempt can fix.
    """
    with staged.open("rb") as audio:
        if audio.read(4) == b"fLaC":
            return
    codec = _probe_audio_codec(staged)
    if codec is not None and codec != "flac":
        raise LosslessUnavailableError
    raise ValueError("FLAC could not be extracted from the delivered audio")


def _track_duration(track: Any) -> int | None:
    """Return TIDAL's duration in whole seconds when it reports one."""
    duration = getattr(track, "duration", None)
    return duration if isinstance(duration, int) and duration > 0 else None


def _fetch_artwork(album: Any, track_id: int) -> bytes | None:
    """Return the album cover, or None when the song must be tagged without it."""
    if not album.cover:
        return None
    try:
        return fetch_cover(Cover(album.cover).url)
    except Exception as error:
        name, message, _ = exception_diagnostics(error)
        log.warning("Saving track_id=%s without cover art: %s: %s", track_id, name, message)
        return None


def _publish_new_song(
    stream: Any,
    target: LibraryTarget[int],
    track_id: int,
    track: Any,
    album: Any,
    require_lossless: bool,
    publish: Callable[[Path], FiledTrack],
) -> FiledTrack:
    """Fetch, check and tag a song in staging, then publish it as a new library file."""
    urls, file_extension = parse_track_stream(stream)
    urls = _listed_segment_urls(stream, _prepend_dash_init_segment(stream, urls, track_id))
    with staging_directory(target.planned_paths[0].parent, log) as staging:
        tmp_path = staging / "audio.tmp"
        with tmp_path.open("wb") as output:
            write_audio_segments(urls, output)
        # Hi-Res FLAC arrives inside MP4. Extract it when the codec must be verified.
        staged = _extract_staged_codec(
            tmp_path, ".flac" if require_lossless else file_extension, track_id
        )
        # Check this first: damaged audio is worth a retry, a lossy stream is not.
        require_complete_audio(staged, _track_duration(track))
        if require_lossless:
            _require_native_flac(staged)
        _embed_download_metadata(staged, track, album, track_id, _fetch_artwork(album, track_id))
        # A file without its identity would look like a stranger's file from then on.
        if _read_embedded_tidal_id(staged) != track_id:
            raise ValueError("Track identity metadata could not be embedded")
        with _DOWNLOAD_INSTALL_LOCK:
            return publish(staged)


def _publish_over_broken(
    staged: Path,
    target: LibraryTarget[int],
    broken: Sequence[BrokenFile],
    expected_seconds: int | None,
) -> FiledTrack:
    """Publish a checked track in the place of broken files, or leave them as they were."""
    with making_room(target, broken):
        filed = target.publish(staged, allow_copy=True)
        if filed.existing_file is not None and is_broken(filed, expected_seconds):
            raise IncompleteAudioError("A library file that does not play has the track's place")
        return filed


def _download_song_sync(
    api: TrackDownloadAPIProtocol,
    track_id: int,
    quality: str,
    output_template: str,
    dest_base: Path,
    require_lossless: bool,
) -> JsonObject:
    """Save one song, or describe the library file that already holds its place."""
    track = api.get_track(track_id)
    album = api.get_album(track.album.id)
    relative_path = format_template(
        template=output_template,
        item=track,
        album=album,
        with_asterisk_ext=False,
    )
    relative_stem = sanitize_download_relative_path(relative_path)
    stream = api.get_track_stream(track_id=track_id, quality=quality)

    destination_root = dest_base.resolve()
    target = _build_library_target(relative_stem, destination_root, track_id)
    filed = target.find_existing()
    if filed is None:
        if require_lossless and stream.audioQuality not in _LOSSLESS_QUALITIES:
            raise LosslessUnavailableError
        filed = _publish_new_song(
            stream, target, track_id, track, album, require_lossless, target.publish
        )
    relative_file = filed.path.relative_to(destination_root)
    result = _build_download_result(track, album, stream, track_id, filed.path, relative_file)
    return {**result, "existing_file": filed.existing_file}


def _download_track_sync(
    api: TrackDownloadAPIProtocol,
    track_id: int,
    quality: str,
    output_template: str,
    dest_base: Path,
) -> JsonObject:
    """Download one album or admin track, unless the library has a file that plays."""
    track = api.get_track(track_id)
    album = api.get_album(track.album.id)
    relative_path = format_template(
        template=output_template,
        item=track,
        album=album,
        with_asterisk_ext=False,
    )
    relative_stem = sanitize_download_relative_path(relative_path)
    stream = api.get_track_stream(track_id=track_id, quality=quality)

    destination_root = dest_base.resolve()
    target = _build_library_target(relative_stem, destination_root, track_id)
    seconds = _track_duration(track)
    filed, broken = split_existing(target, seconds)
    if filed is None:
        publish = partial(
            _publish_over_broken, target=target, broken=broken, expected_seconds=seconds
        )
        filed = _publish_new_song(stream, target, track_id, track, album, False, publish)
    if filed.existing_file is not None:
        log.info("Keeping the library file for track_id=%s", track_id)
    relative_file = filed.path.relative_to(destination_root)
    result = _build_download_result(track, album, stream, track_id, filed.path, relative_file)
    return {**result, "existing_file": filed.existing_file}
