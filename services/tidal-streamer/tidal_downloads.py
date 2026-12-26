"""TIDAL track downloads and shared DASH manifest handling."""

from __future__ import annotations

import asyncio
import logging
import threading
from base64 import b64decode
from pathlib import Path
from typing import Any, Protocol, cast
from xml.etree.ElementTree import Element
from xml.etree.ElementTree import fromstring as xml_fromstring

from mutagen.easymp4 import EasyMP4
from mutagen.flac import FLAC
from tidal_album_artist import _album_primary_artist_name
from tiddl.core.metadata import Cover, add_track_metadata
from tiddl.core.utils import parse_track_stream
from tiddl.core.utils.format import format_template

from services.common.download_paths import (
    require_contained_download_path as _require_contained_download_path,
)
from services.common.download_paths import (
    sanitize_download_relative_path as _sanitize_download_relative_path,
)
from services.common.library_publish import FiledTrack, LibraryTarget, staging_directory
from services.common.logging_utils import exception_diagnostics, redact_diagnostic
from services.common.sidecar_runtime_utils import env_float

__all__ = (
    "_DASH_MANIFEST_MIME_TYPE",
    "_MAX_MANIFEST_BYTES",
    "AlbumAPIProtocol",
    "TrackDownloadAPIProtocol",
    "_download_album_tracks",
    "_download_track_sync",
    "_extract_dash_init_url",
    "_get_album_tracks",
    "_get_album_with_tracks",
    "_parse_dash_mpd",
    "_prepend_dash_init_segment",
    "_resolve_dash_codec",
)

JsonObject = dict[str, Any]
_LIBRARY_EXTENSIONS = (".flac", ".m4a")
log = logging.getLogger("tidal-streamer")

# Backend queue claims serialize downloads across replicas; this lock closes in-process races.
_DOWNLOAD_INSTALL_LOCK = threading.Lock()


class TrackDownloadAPIProtocol(Protocol):
    """Typed boundary for the subset needed to download one track."""

    def get_track(self, track_id: int) -> Any: ...

    def get_album(self, album_id: int) -> Any: ...

    def get_track_stream(self, *, track_id: int, quality: str) -> Any: ...


class AlbumAPIProtocol(Protocol):
    """Typed boundary for the subset needed to inspect an album."""

    def get_album(self, album_id: int) -> Any: ...

    def get_album_items(self, album_id: int, *, limit: int, offset: int) -> Any: ...


class _AlbumDownloadRequestProtocol(Protocol):
    """Typed boundary for album download options supplied by the route."""

    @property
    def quality(self) -> str: ...

    @property
    def output_template(self) -> str: ...


class _TrackDownloaderProtocol(Protocol):
    """Typed boundary for the track downloader injected by the route."""

    def __call__(
        self,
        api: TrackDownloadAPIProtocol,
        track_id: int,
        quality: str,
        output_template: str,
        dest_base: Path,
    ) -> JsonObject: ...


def _parse_tidal_comment(tag_values: object) -> int | None:
    """Parse the single identity value written by tiddl's comment metadata."""
    if not isinstance(tag_values, list) or not tag_values:
        return None
    comment = tag_values[0]
    if not isinstance(comment, str) or not comment.startswith("tidal:"):
        return None
    track_id = comment.removeprefix("tidal:")
    if not track_id.isdigit():
        return None
    return int(track_id)


def _read_embedded_tidal_id(path: Path) -> int | None:
    """Read a tiddl-written track identity, returning None for every failure."""
    try:
        if path.suffix.lower() == ".flac":
            return _parse_tidal_comment(FLAC(path).get("COMMENT"))
        if path.suffix.lower() == ".m4a":
            return _parse_tidal_comment(EasyMP4(path).get("comment"))
    except Exception:
        return None
    return None


def _require_regular_converted_path(converted_path: Path, destination_root: Path) -> Path:
    """Validate an extractor result before it can become a library file."""
    resolved_path = _require_contained_download_path(converted_path.resolve(), destination_root)
    if converted_path.is_symlink() or not resolved_path.is_file():
        raise ValueError("Converted download is not a regular non-symlink file")
    return resolved_path


def _build_library_target(
    relative_stem: Path,
    destination_root: Path,
    track_id: int,
) -> LibraryTarget[int]:
    """Plan one library path for each codec that TIDAL can deliver."""
    planned_parent = destination_root / relative_stem.parent
    return LibraryTarget(
        planned_paths=tuple(
            planned_parent / f"{relative_stem.name}{extension}" for extension in _LIBRARY_EXTENSIONS
        ),
        destination_root=destination_root,
        identity_token=f"tidal-{track_id}",
        expected_identity=track_id,
        read_embedded_id=_read_embedded_tidal_id,
    )


def _extract_staged_codec(tmp_path: Path, file_extension: str, track_id: int) -> Path:
    """Give staged audio its codec extension, extracting FLAC from its container."""
    if file_extension == ".flac":
        from tiddl.core.utils.ffmpeg import FFmpegError, extract_flac

        try:
            return _require_regular_converted_path(extract_flac(tmp_path), tmp_path.parent)
        except (FFmpegError, FileNotFoundError, ValueError) as error:
            log.warning(
                "FLAC extraction failed for track %s: %s: %s; keeping the original audio",
                track_id,
                *exception_diagnostics(error)[:2],
            )
    return tmp_path.replace(tmp_path.with_suffix(file_extension))


def _fetch_download_cover(album: Any, track_id: int) -> tuple[bool, bytes | None]:
    """Fetch optional cover bytes before installation without failing the audio download."""
    if not album.cover:
        return True, None
    try:
        return True, cast(bytes, Cover(album.cover).fetch_data())
    except Exception as error:
        name, message, _ = exception_diagnostics(error)
        log.warning("Failed to embed metadata track_id=%s: %s: %s", track_id, name, message)
        return False, None


def _resolve_album_artist(album: Any, track: Any) -> str:
    """Album-level artist for the ALBUMARTIST tag; every track in one album must get the same value."""
    artist_name = _album_primary_artist_name(album)
    if artist_name:
        return artist_name
    track_artists = getattr(track, "artists", None) or []
    artist_name = getattr(track_artists[0], "name", "") if track_artists else ""
    return artist_name if isinstance(artist_name, str) else ""


def _embed_download_metadata(
    path: Path,
    track: Any,
    album: Any,
    track_id: int,
    cover_data: bytes | None,
) -> None:
    """Embed metadata and retain the completed audio when tagging fails."""
    try:
        add_track_metadata(
            path=path,
            track=track,
            album_artist=_resolve_album_artist(album, track),
            date=str(album.releaseDate.date()) if album.releaseDate else "",
            cover_data=cover_data,
            comment=f"tidal:{track_id}",
        )
    except Exception as error:
        name, message, _ = exception_diagnostics(error)
        log.warning("Failed to embed metadata track_id=%s: %s: %s", track_id, name, message)


def _publish_new_track(
    urls: list[str],
    file_extension: str,
    target: LibraryTarget[int],
    track_id: int,
    track: Any,
    album: Any,
) -> FiledTrack:
    """Fetch and tag a track in staging, then publish it as a new library file."""
    from tiddl.core.utils.download import download as download_bytes

    stream_data = download_bytes(urls)
    with staging_directory(target.planned_paths[0].parent, log) as staging:
        tmp_path = staging / "audio.tmp"
        tmp_path.write_bytes(stream_data)
        staged = _extract_staged_codec(tmp_path, file_extension, track_id)
        cover_fetched, cover_data = _fetch_download_cover(album, track_id)
        if cover_fetched:
            _embed_download_metadata(staged, track, album, track_id, cover_data)
        with _DOWNLOAD_INSTALL_LOCK:
            return target.publish(staged, allow_copy=True)


def _build_download_result(
    track: Any,
    album: Any,
    stream: Any,
    track_id: int,
    file_path: Path,
    relative_file: Path,
) -> JsonObject:
    """Describe one installed track for the download API response."""
    return {
        "track_id": track_id,
        "title": track.title,
        "artist": track.artists[0].name if track.artists else "Unknown",
        "album": album.title,
        "quality": stream.audioQuality,
        "file_path": str(file_path),
        "relative_path": relative_file.as_posix(),
        "file_size": file_path.stat().st_size,
    }


def _download_track_sync(
    api: TrackDownloadAPIProtocol,
    track_id: int,
    quality: str,
    output_template: str,
    dest_base: Path,
) -> JsonObject:
    """Download one track, or describe the library file that already holds its place."""
    track = api.get_track(track_id)
    album = api.get_album(track.album.id)
    relative_path = format_template(
        template=output_template,
        item=track,
        album=album,
        with_asterisk_ext=False,
    )
    relative_stem = _sanitize_download_relative_path(relative_path)
    stream = api.get_track_stream(track_id=track_id, quality=quality)
    urls, file_extension = parse_track_stream(stream)
    urls = _prepend_dash_init_segment(stream, urls, track_id)

    destination_root = dest_base.resolve()
    target = _build_library_target(relative_stem, destination_root, track_id)
    filed = target.find_existing() or _publish_new_track(
        urls, file_extension, target, track_id, track, album
    )
    if filed.existing_file is not None:
        log.info("Keeping the library file for track_id=%s", track_id)
    relative_file = filed.path.relative_to(destination_root)
    result = _build_download_result(track, album, stream, track_id, filed.path, relative_file)
    return {**result, "existing_file": filed.existing_file}


# Maximum decoded manifest size we're willing to parse (1 MiB).
_MAX_MANIFEST_BYTES = 1 * 1024 * 1024

_DASH_NS = "{urn:mpeg:dash:schema:mpd:2011}"
_DASH_MANIFEST_MIME_TYPE = "application/dash+xml"


def _parse_dash_mpd(manifest_b64: str) -> Element | None:
    """Decode and parse a base64-encoded DASH MPD manifest.

    Returns the parsed ElementTree root, or ``None`` if the manifest is
    invalid, oversized, or unparseable.  Enforces a size cap to prevent
    resource abuse from unexpectedly large upstream payloads.
    """
    try:
        raw = b64decode(manifest_b64)
        if len(raw) > _MAX_MANIFEST_BYTES:
            log.warning("DASH manifest exceeds size cap (%d bytes)", len(raw))
            return None
        return xml_fromstring(raw.decode())  # noqa: S314 -- input is size-bounded and only queried, not expanded
    except Exception as exc:
        log.debug("Failed to parse DASH MPD manifest: %s", exc)
        return None


def _find_segment_template(tree: Element) -> Element | None:
    """Locate the SegmentTemplate element in a DASH MPD.

    DASH allows SegmentTemplate at either the Representation level or the
    AdaptationSet level.  Try Representation first (most common), then fall
    back to AdaptationSet.
    """
    ns = _DASH_NS
    seg_tpl = tree.find(f"{ns}Period/{ns}AdaptationSet/{ns}Representation/{ns}SegmentTemplate")
    if seg_tpl is None:
        seg_tpl = tree.find(f"{ns}Period/{ns}AdaptationSet/{ns}SegmentTemplate")
    return seg_tpl


def _extract_dash_init_url(manifest_b64: str) -> str | None:
    """Extract the initialization segment URL from a DASH MPD manifest.

    tiddl's ``parse_manifest_XML`` only returns media segment URLs but omits
    the init segment whose moov atom carries total-duration metadata.  Without
    it the ``<audio>`` element cannot determine the full track length, causing
    the seek bar to show only a single-fragment duration (~4 s).
    """
    tree = _parse_dash_mpd(manifest_b64)
    if tree is None:
        return None
    seg_tpl = _find_segment_template(tree)
    if seg_tpl is not None:
        return seg_tpl.get("initialization")
    return None


def _prepend_dash_init_segment(
    stream: Any,
    urls: list[str],
    track_id: int,
    *,
    warn_on_missing: bool = True,
) -> list[str]:
    """Prepend a DASH initialization URL while preserving download fallback behavior."""
    if getattr(stream, "manifestMimeType", None) != _DASH_MANIFEST_MIME_TYPE:
        return urls

    init_url = _extract_dash_init_url(stream.manifest)
    if not init_url:
        if warn_on_missing:
            log.warning(
                "Could not prepend DASH init segment for track %s; "
                "manifest is invalid or lacks initialization URL",
                track_id,
            )
        return urls

    updated_urls = [init_url, *(url for url in urls if url != init_url)]
    log.info(
        "Prepended DASH init segment for track %s (%d total segments)",
        track_id,
        len(updated_urls),
    )
    return updated_urls


def _resolve_dash_codec(manifest_b64: str) -> str | None:
    """Read the ``codecs`` attribute from the DASH MPD Representation element.

    Returns the raw codec string (e.g. ``"flac"``, ``"mp4a.40.2"``) so the
    caller can report the true codec instead of guessing from the file
    extension.
    """
    tree = _parse_dash_mpd(manifest_b64)
    if tree is None:
        return None
    ns = _DASH_NS
    rep = tree.find(f"{ns}Period/{ns}AdaptationSet/{ns}Representation")
    if rep is not None:
        return rep.get("codecs")
    return None


_ALBUM_PAGE_HARD_CAP = 1000


def _get_album_tracks(api: AlbumAPIProtocol, album_id: int) -> list[Any]:
    """Fetch downloadable album tracks with bounded offset pagination."""
    assert album_id is not None  # noqa: S101 -- internal typed invariant before paginated API calls

    tracks = []
    offset = 0
    page_size = 100
    for _ in range(_ALBUM_PAGE_HARD_CAP):
        items = api.get_album_items(album_id, limit=page_size, offset=offset)
        page = list(getattr(items, "items", None) or [])
        for album_item in page:
            if hasattr(album_item, "item") and hasattr(album_item.item, "isrc"):
                tracks.append(album_item.item)
        if not page:
            break
        offset += len(page)
        total = getattr(items, "totalNumberOfItems", 0) or 0
        if offset >= total:
            break
    return tracks


def _get_album_with_tracks(api: AlbumAPIProtocol, album_id: int) -> tuple[Any, list[Any]]:
    """Fetch album metadata and its paginated tracks synchronously."""
    album = api.get_album(album_id)
    tracks = _get_album_tracks(api, album_id)
    return album, tracks


async def _download_album_tracks(
    api: TrackDownloadAPIProtocol,
    tracks: list[Any],
    req: _AlbumDownloadRequestProtocol,
    dest_base: Path,
    download_track_sync: _TrackDownloaderProtocol,
) -> tuple[list[JsonObject], list[JsonObject]]:
    """Download album tracks sequentially and return successes and failures."""
    results = []
    errors = []
    for index, track in enumerate(tracks):
        if index > 0:
            delay = env_float("TIDAL_TRACK_DELAY", "3")
            log.debug(
                "Rate limit: waiting %ss before track %s/%s",
                delay,
                index + 1,
                len(tracks),
            )
            await asyncio.sleep(delay)
        try:
            result = await asyncio.to_thread(
                download_track_sync,
                api=api,
                track_id=track.id,
                quality=req.quality,
                output_template=req.output_template,
                dest_base=dest_base,
            )
            results.append(result)
        except Exception as error:
            log.error(
                "Failed to download track_id=%s title=%s: %s: %s",
                track.id,
                redact_diagnostic(track.title),
                *exception_diagnostics(error)[:2],
            )
            errors.append(
                {
                    "track_id": track.id,
                    "title": track.title,
                    "error": "Download failed",
                }
            )
    return results, errors
