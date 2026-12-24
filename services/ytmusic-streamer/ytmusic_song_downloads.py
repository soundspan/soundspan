"""Single YouTube Music song lookup, download jobs and HTTP routes."""

import asyncio
from collections.abc import Sequence
from concurrent.futures import CancelledError, ThreadPoolExecutor
from dataclasses import dataclass
from functools import partial
from pathlib import Path

from fastapi import HTTPException
from yt_download import (
    _read_embedded_video_id,
    build_album_track_paths,
    find_active_download_job,
)
from ytmusic_album_downloads import (
    MUSIC_PATH,
    YT_ALBUM_DOWNLOAD_JOB_TTL,
    _album_track_install_lock,
    _cleanup_album_track_temp,
    _extract_album_track,
    _tag_album_track,
    _track_details,
)
from ytmusic_client import _get_public_ytmusic
from ytmusic_download_queue import TERMINAL_DOWNLOAD_STATUSES, DownloadTasks
from ytmusic_js_fallback import run_with_js_fallback
from ytmusic_library import get_public_album_metadata
from ytmusic_models import YtSongDownloadRequest
from ytmusic_runtime import JsonObject, _sanitized_http_error, app, log
from ytmusic_search_parser import duration_seconds
from ytmusic_stream import (
    YTMUSIC_INFO_FALLBACK_PLAYER_CLIENTS,
    YTMUSIC_INFO_PLAYER_CLIENTS,
    _browse_public_bounded,
    _validate_video_id,
)

from services.common.audio_completeness import (
    SHORTFALL_TOLERANCE_SECONDS,
    require_complete_audio,
)
from services.common.job_registry import JobRegistry
from services.common.library_publish import (
    NO_SAFE_PUBLISH,
    FiledTrack,
    LibraryTarget,
    NoSafePublishError,
    staging_directory,
)
from services.common.logging_utils import failure_reason

NOT_A_CATALOG_SONG = "not_a_catalog_song"
_DURATION_TOLERANCE_SECONDS = 3
# A listing matched by title can be the music video, with an intro or an outro.
_TITLE_MATCH_SHORTFALL_RATIO = 0.25
# One worker of its own, so queued songs never hold back an album download.
_yt_song_download_executor = ThreadPoolExecutor(
    max_workers=1, thread_name_prefix="yt-song-download"
)
_song_tasks = DownloadTasks(_yt_song_download_executor)
_yt_song_download_registry = JobRegistry(
    ttl_seconds=YT_ALBUM_DOWNLOAD_JOB_TTL,
    terminal_statuses=TERMINAL_DOWNLOAD_STATUSES,
)
_yt_song_download_jobs = _yt_song_download_registry.jobs


@dataclass(frozen=True)
class _CatalogSong:
    """A requested video matched to exactly one track of its album listing."""

    video_id: str
    listing_id: str
    title: str
    artists: list[str]
    track_number: int
    duration: int | None
    expected_audio: tuple[int | None, float]
    album_browse_id: str
    album_title: str
    album_artist: str
    year: str | None
    listing: JsonObject


def _first_queued_track(playlist: object) -> JsonObject | None:
    """Return the first watch-playlist track, rejecting a malformed response."""
    tracks = playlist.get("tracks") if isinstance(playlist, dict) else None
    if not isinstance(tracks, list):
        raise ValueError("Watch playlist response has no track list")
    if not tracks:
        return None
    if not isinstance(tracks[0], dict):
        raise ValueError("Watch playlist track is malformed")
    return tracks[0]


def _catalog_album_id(queued: JsonObject | None, video_id: str) -> str | None:
    """Return the album of the requested video, or None when it has no album."""
    if queued is None or queued.get("videoId") != video_id:
        return None
    album = queued.get("album")
    browse_id = album.get("id") if isinstance(album, dict) else None
    # Podcast and audiobook ids have other prefixes, and get_album rejects them.
    if not isinstance(browse_id, str) or not browse_id.startswith("MPRE"):
        return None
    return browse_id


def _normalized_title(value: object) -> str:
    """Fold case and whitespace, the only title differences accepted as equal."""
    return " ".join(value.casefold().split()) if isinstance(value, str) else ""


def _known_duration(queued: JsonObject) -> int | None:
    """Return the watch-playlist length in seconds when it is known."""
    return duration_seconds(queued.get("length")) or None


def _listed_duration(track: JsonObject) -> int | None:
    """Return the album-listing length in seconds when it is known."""
    seconds = track.get("duration_seconds")
    return seconds if isinstance(seconds, int) and seconds > 0 else None


def _has_duration(track: JsonObject, expected: int | None) -> bool:
    """Compare a listed duration, treating an unknown one as different."""
    listed = _listed_duration(track)
    if expected is None or listed is None:
        return False
    return abs(listed - expected) <= _DURATION_TOLERANCE_SECONDS


def _match_listing_position(
    tracks: list[JsonObject], video_id: str, queued: JsonObject
) -> int | None:
    """Return the index of the one album track that is this song, never a guess."""
    title = _normalized_title(queued.get("title"))
    matches = [i for i, track in enumerate(tracks) if track.get("videoId") == video_id]
    if not matches and title:
        matches = [i for i, t in enumerate(tracks) if _normalized_title(t.get("title")) == title]
    if len(matches) > 1:
        expected = _known_duration(queued)
        matches = [i for i in matches if _has_duration(tracks[i], expected)]
    return matches[0] if len(matches) == 1 else None


def _expected_audio(
    queued: JsonObject, track: JsonObject, video_id: str
) -> tuple[int | None, float]:
    """Return the length that the audio must have and the accepted shortfall."""
    queued_seconds = _known_duration(queued)
    listed_seconds = _listed_duration(track)
    if queued_seconds is not None or listed_seconds is None or track.get("videoId") == video_id:
        return queued_seconds or listed_seconds, SHORTFALL_TOLERANCE_SECONDS
    title_match_shortfall = listed_seconds * _TITLE_MATCH_SHORTFALL_RATIO
    return listed_seconds, max(SHORTFALL_TOLERANCE_SECONDS, title_match_shortfall)


def _build_catalog_song(
    video_id: str, queued: JsonObject, album: JsonObject, position: int
) -> _CatalogSong:
    """Combine the album listing with the requested video."""
    track = album["tracks"][position]
    # An unplayable listing has no video id. The requested one still identifies the song.
    listing = {**track, "videoId": track.get("videoId") or video_id}
    listing_id, title, track_number, artists = _track_details(listing, position + 1)
    # The album fallbacks match the album job, so both file a song at one path.
    album_artist = str(album.get("artist") or "Unknown Artist")
    return _CatalogSong(
        video_id=video_id,
        listing_id=listing_id,
        title=title,
        artists=artists or [album_artist],
        track_number=track_number,
        duration=_known_duration(queued) or _listed_duration(track),
        expected_audio=_expected_audio(queued, track, video_id),
        album_browse_id=str(album["browseId"]),
        album_title=str(album.get("title") or "Unknown Album"),
        album_artist=album_artist,
        year=str(album["year"]) if album.get("year") else None,
        listing=listing,
    )


async def _resolve_catalog_song(video_id: str) -> _CatalogSong | None:
    """Find a video on its YouTube Music album; None means it is not a catalog song."""
    yt = _get_public_ytmusic("native")
    playlist = await _browse_public_bounded(
        partial(yt.get_watch_playlist, videoId=video_id, limit=1)
    )
    queued = _first_queued_track(playlist)
    browse_id = _catalog_album_id(queued, video_id)
    if queued is None or browse_id is None:
        return None
    album = await get_public_album_metadata(browse_id)
    if not album["tracks"]:
        raise ValueError("Album response has no track list")
    position = _match_listing_position(album["tracks"], video_id, queued)
    if position is None:
        return None
    return _build_catalog_song(video_id, queued, album, position)


@app.get("/yt/song/{video_id}")
async def yt_song(video_id: str) -> JsonObject:
    """Describe a public catalog song, or 404 for a video that is not one."""
    video_id = _validate_video_id(video_id)
    try:
        song = await _resolve_catalog_song(video_id)
    except Exception as error:
        raise _sanitized_http_error(
            f"Song lookup {video_id}", error, 502, "YouTube Music request failed"
        ) from error
    if song is None:
        raise HTTPException(status_code=404, detail=NOT_A_CATALOG_SONG)
    return {
        "video_id": song.video_id,
        "title": song.title,
        "artists": song.artists,
        "album_browse_id": song.album_browse_id,
        "album_title": song.album_title,
        "album_artist": song.album_artist,
        "year": song.year,
        "track_number": song.track_number,
        "duration": song.duration,
    }


def _new_yt_song_download_job(video_id: str) -> JsonObject:
    """Create and register an isolated song download job."""
    return _yt_song_download_registry.create(
        {
            "video_id": video_id,
            "status": "queued",
            "progress_pct": 0.0,
            "relative_path": None,
            "existing_file": None,
            "title": "",
            "error": None,
            "cancel_requested": False,
        }
    )


def _yt_song_download_job_payload(job: JsonObject) -> JsonObject:
    """Return the stable public song-job payload."""
    keys = (
        "job_id",
        "video_id",
        "status",
        "progress_pct",
        "relative_path",
        "existing_file",
        "title",
        "error",
        "created_at",
    )
    return _yt_song_download_registry.payload(job, keys)


def _build_song_target(
    song: _CatalogSong, audio_format: str, destination_root: Path
) -> LibraryTarget[str]:
    """Plan the path and identity that an album download gives this track."""
    relative_path, _final_path, _tmp_path = build_album_track_paths(
        destination_root,
        song.album_artist,
        song.album_title,
        song.track_number,
        song.title,
        audio_format,
    )
    return LibraryTarget(
        planned_paths=(destination_root / relative_path,),
        destination_root=destination_root,
        identity_token=song.listing_id,
        expected_identity=song.listing_id,
        read_embedded_id=_read_embedded_video_id,
    )


def _stop_if_cancelled(job: JsonObject) -> None:
    """Stop before an install when the process is shutting down."""
    if _song_tasks.cancelled(job):
        raise CancelledError


def _song_extraction_options(player_clients: Sequence[str]) -> JsonObject:
    """Build the yt-dlp options that differ from an album track download."""
    return {
        "extractor_args": {"youtube": {"player_client": list(player_clients)}},
        # yt-dlp skips missing stream fragments by default and saves shortened audio.
        "skip_unavailable_fragments": False,
        "fragment_retries": 3,
        "retries": 3,
    }


def _extract_song(
    job: JsonObject, video_id: str, staged: Path, audio_format: str, quality: str
) -> None:
    """Extract one song with the player clients and fallback that playback uses."""

    def attempt(player_clients: Sequence[str]) -> None:
        options = _song_extraction_options(player_clients)
        _extract_album_track(job, video_id, staged, audio_format, quality, _song_tasks, options)

    def fallback() -> None:
        # yt-dlp would resume a partial file of another format under the same name.
        _cleanup_album_track_temp(staged)
        attempt(YTMUSIC_INFO_FALLBACK_PLAYER_CLIENTS)

    run_with_js_fallback(
        lambda: attempt(YTMUSIC_INFO_PLAYER_CLIENTS), fallback, label=f"song download {video_id}"
    )


def _download_song_sync(
    job: JsonObject, song: _CatalogSong, audio_format: str, quality: str, destination_root: Path
) -> FiledTrack:
    """Download and tag one song in staging, then file it as a new library file."""
    target = _build_song_target(song, audio_format, destination_root)
    existing = target.find_existing()
    if existing is not None:
        return existing
    album_directory = target.planned_paths[0].parent
    album_directory.mkdir(parents=True, exist_ok=True)
    with staging_directory(album_directory, log) as staging:
        staged = staging / f"audio.{audio_format}"
        _extract_song(job, song.video_id, staged, audio_format, quality)
        require_complete_audio(staged, *song.expected_audio)
        _tag_album_track(
            staged,
            song.listing,
            song.track_number,
            song.album_title,
            song.album_artist,
            song.year or "",
            song.listing_id,
        )
        with _album_track_install_lock:
            return target.publish(staged, partial(_stop_if_cancelled, job))


async def _resolve_and_download(
    job: JsonObject, audio_format: str, quality: str, music_path: Path
) -> None:
    """Move one job through lookup, download and its completed result."""
    job["status"] = "processing"
    song = await _resolve_catalog_song(str(job["video_id"]))
    if _song_tasks.cancelled(job):
        job["status"] = "cancelled"
        return
    if song is None:
        job["status"] = "failed"
        job["error"] = NOT_A_CATALOG_SONG
        return
    job["title"] = song.title
    job["status"] = "downloading"
    destination_root = await asyncio.to_thread(music_path.resolve)
    filed = await asyncio.get_running_loop().run_in_executor(
        _yt_song_download_executor,
        partial(_download_song_sync, job, song, audio_format, quality, destination_root),
    )
    job["relative_path"] = filed.path.relative_to(destination_root).as_posix()
    job["existing_file"] = filed.existing_file
    job["progress_pct"] = 100.0
    job["status"] = "completed"


async def _run_yt_song_download_job(
    job: JsonObject, audio_format: str, quality: str, music_path: Path
) -> None:
    """Own the complete background lifecycle of one song job."""
    try:
        await _resolve_and_download(job, audio_format, quality, music_path)
    except NoSafePublishError as exc:
        job["status"] = "failed"
        job["error"] = NO_SAFE_PUBLISH
        log.error("%s video_id=%s job_id=%s", exc, job["video_id"], job.get("job_id"))
    except Exception as exc:
        if _song_tasks.cancelled(job):
            job["status"] = "cancelled"
            return
        job["status"] = "failed"
        job["error"] = failure_reason("Song download failed", exc)
        log.error("%s video_id=%s job_id=%s", job["error"], job["video_id"], job.get("job_id"))


@app.post("/yt/download/song")
async def yt_song_download(req: YtSongDownloadRequest) -> JsonObject:
    """Start or reuse a background download of one YouTube Music catalog song."""
    _song_tasks.ensure_open()
    video_id = _validate_video_id(req.video_id)
    # No await between the active check and registration, so a video has one active job.
    job = find_active_download_job(_yt_song_download_jobs, video_id)
    if job is None:
        job = _new_yt_song_download_job(video_id)
        work = partial(_run_yt_song_download_job, job, req.format, req.quality, MUSIC_PATH)
        _song_tasks.start(job, work)
    return {"job_id": job["job_id"], "status": job["status"]}


@app.get("/yt/download/song/{job_id}")
async def yt_song_download_status(job_id: str) -> JsonObject:
    """Return a song job, or 404 after restart/expiry."""
    job = _yt_song_download_jobs.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Song download job not found")
    return _yt_song_download_job_payload(job)
