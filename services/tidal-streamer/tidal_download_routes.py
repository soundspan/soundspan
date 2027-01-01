"""Administrative TIDAL track and album download routes."""

import asyncio

from fastapi import Depends, HTTPException
from tidal_album_artist import _album_primary_artist_name
from tidal_auth import require_admin_credentials
from tidal_downloads import (
    _download_album_tracks,
    _get_album_with_tracks,
)
from tidal_models import (
    AdminCredentials,
    DownloadAlbumRequest,
    DownloadSongRequest,
    DownloadTrackRequest,
)
from tidal_runtime import MUSIC_PATH, JsonObject, _build_api, _sanitized_http_error, app, log
from tidal_song_downloads import (
    LosslessUnavailableError,
    _download_song_sync,
    _download_track_sync,
)
from tiddl.core.api import ApiError

from services.common.library_publish import NO_SAFE_PUBLISH, NoSafePublishError


def _download_error_status(error: Exception) -> int:
    """Report a rejected token as 401, because the backend refreshes and retries on it."""
    return 401 if getattr(error, "status", None) == 401 else 400


def _conflict(code: str) -> HTTPException:
    """Build a 409 that a retry cannot fix, with a stable machine-readable code."""
    # The shared handler sends an object detail as the whole response body.
    return HTTPException(status_code=409, detail={"detail": {"code": code}})


@app.post("/download/track")
async def download_track(
    req: DownloadTrackRequest,
    creds: AdminCredentials = Depends(  # noqa: B008 -- FastAPI dependency declaration
        require_admin_credentials
    ),
) -> JsonObject:
    """Download one track using the resolved administrative credentials."""
    api = _build_api(creds.access_token, creds.user_id, creds.country_code)
    try:
        return await asyncio.to_thread(
            _download_track_sync,
            api=api,
            track_id=req.track_id,
            quality=req.quality,
            output_template=req.output_template,
            dest_base=MUSIC_PATH,
        )
    except ApiError as error:
        raise _sanitized_http_error(
            f"TIDAL API download for track {req.track_id}",
            error,
            _download_error_status(error),
            "TIDAL API error",
        ) from error
    except Exception as error:
        raise _sanitized_http_error(
            f"download for track {req.track_id}", error, 500, "Download failed"
        ) from error


@app.post("/download/song")
async def download_song(
    req: DownloadSongRequest,
    creds: AdminCredentials = Depends(  # noqa: B008 -- FastAPI dependency declaration
        require_admin_credentials
    ),
) -> JsonObject:
    """Save one song without modifying, replacing or removing any library file."""
    api = _build_api(creds.access_token, creds.user_id, creds.country_code)
    try:
        return await asyncio.to_thread(
            _download_song_sync,
            api=api,
            track_id=req.track_id,
            quality=req.quality,
            output_template=req.output_template,
            dest_base=MUSIC_PATH,
            require_lossless=req.require_lossless,
        )
    except LosslessUnavailableError as error:
        raise _conflict("lossless_unavailable") from error
    except NoSafePublishError as error:
        log.error("%s track_id=%s", error, req.track_id)
        raise _conflict(NO_SAFE_PUBLISH) from error
    except ApiError as error:
        raise _sanitized_http_error(
            f"TIDAL API download for song {req.track_id}",
            error,
            _download_error_status(error),
            "TIDAL API error",
        ) from error
    except Exception as error:
        raise _sanitized_http_error(
            f"download for song {req.track_id}", error, 500, "Download failed"
        ) from error


@app.post("/download/album")
async def download_album(
    req: DownloadAlbumRequest,
    creds: AdminCredentials = Depends(  # noqa: B008 -- FastAPI dependency declaration
        require_admin_credentials
    ),
) -> JsonObject:
    """Download an album using the resolved administrative credentials."""
    api = _build_api(creds.access_token, creds.user_id, creds.country_code)
    try:
        album, tracks = await asyncio.to_thread(_get_album_with_tracks, api, req.album_id)
        results, errors = await _download_album_tracks(
            api,
            tracks,
            req,
            MUSIC_PATH,
            _download_track_sync,
        )
        return {
            "album_id": req.album_id,
            "album_title": album.title,
            "artist": _album_primary_artist_name(album) or "Unknown",
            "total_tracks": len(tracks),
            "downloaded": len(results),
            "failed": len(errors),
            "tracks": results,
            "errors": errors,
        }
    except ApiError as error:
        raise _sanitized_http_error(
            f"TIDAL API download for album {req.album_id}",
            error,
            _download_error_status(error),
            "TIDAL API error",
        ) from error
    except Exception as error:
        raise _sanitized_http_error(
            f"download for album {req.album_id}", error, 500, "Download failed"
        ) from error
