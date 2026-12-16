"""Authenticated and public tidalapi browse routes."""

import asyncio
import re
from collections.abc import Callable

from fastapi import HTTPException, Query, Response
from tidal_auth import (
    _BROWSE_TIMEOUT_SECONDS,
    _browse_binding,
    _browse_budget,
    _build_browse_session,
    _build_public_browse_session,
    _require_current_api,
    _run_user_api_call,
)
from tidal_runtime import JsonObject, TidalAPIProtocol, app, log
from tidal_serializers import (
    _extract_page_links,
    _serialize_mix,
    _serialize_page,
    _serialize_playlist_detail,
    _serialize_track,
)
from tidalapi.session import Session


def _is_playlist_not_found_error(error: Exception) -> bool:
    """Return whether an upstream exception clearly indicates a missing playlist."""
    if isinstance(error, HTTPException):
        return error.status_code == 404
    response = getattr(error, "response", None)
    status_code = getattr(response, "status_code", None)
    if status_code == 404:
        return True
    message = str(error).lower()
    return "not found" in message or "404" in message


def _browse_token_expired(error: Exception) -> bool:
    """Only a provider 401 with the expiry marker permits an exchange."""
    response = getattr(error, "response", None)
    if getattr(response, "status_code", None) != 401:
        return False
    decode = getattr(response, "json", None)
    if not callable(decode):
        return False
    try:
        body = decode()
    except ValueError:
        return False
    if not isinstance(body, dict):
        return False
    message = body.get("userMessage")
    return body.get("subStatus") in (11003, "11003") or (
        isinstance(message, str) and message.startswith("The token has expired.")
    )


def _browse_error(kind: str, error: Exception) -> HTTPException:
    """Preserve route-specific errors without logging provider data or IDs."""
    log.error("TIDAL browse %s failed", kind)
    if kind == "mix":
        return HTTPException(status_code=404, detail="Mix not found")
    if kind == "playlist":
        if _is_playlist_not_found_error(error):
            return HTTPException(status_code=404, detail="Playlist not found")
        return HTTPException(status_code=502, detail="Failed to load playlist")
    return HTTPException(status_code=500, detail=f"Failed to load TIDAL {kind}")


_PERSONAL_RESPONSES: dict[int | str, JsonObject] = {
    200: {
        "headers": {
            "X-Soundspan-Tidal-Binding": {
                "description": "Private base64url listener and account pair or legacy revision",
                "schema": {
                    "type": "string",
                    "pattern": r"^(account\.[a-zA-Z0-9_-]+|[0-9a-f]{64})$",
                },
            }
        }
    }
}


async def _personal_browse(
    response: Response,
    user_id: str,
    quality: str | None,
    kind: str,
    read: Callable[[Session], JsonObject],
) -> JsonObject:
    """Run all SDK calls for one read under a single listener and deadline."""

    def load(api: TidalAPIProtocol) -> tuple[JsonObject, str]:
        binding = _browse_binding(user_id, api)
        session = _build_browse_session(user_id, quality)
        _require_current_api(user_id, api)
        return read(session), binding

    try:
        async with _browse_budget(_BROWSE_TIMEOUT_SECONDS):
            result, binding = await _run_user_api_call(
                user_id, load, "browse", expired=_browse_token_expired
            )
        response.headers["X-Soundspan-Tidal-Binding"] = binding
        response.headers["Cache-Control"] = "private, no-store"
        return result
    except HTTPException:
        raise
    except Exception as error:
        raise _browse_error(kind, error) from None


@app.get("/user/browse/home", responses=_PERSONAL_RESPONSES)
async def user_browse_home(
    response: Response,
    user_id: str = Query(...),
    limit: int = Query(6),
    quality: str | None = Query(None),
) -> JsonObject:
    """Get personalized TIDAL home page shelves."""
    return await _personal_browse(
        response,
        user_id,
        quality,
        "home",
        lambda session: {"shelves": _serialize_page(session.home())[:limit]},
    )


@app.get("/user/browse/explore", responses=_PERSONAL_RESPONSES)
async def user_browse_explore(
    response: Response,
    user_id: str = Query(...),
    limit: int = Query(6),
    quality: str | None = Query(None),
) -> JsonObject:
    """Get TIDAL editorial and new-release shelves."""
    return await _personal_browse(
        response,
        user_id,
        quality,
        "explore",
        lambda session: {"shelves": _serialize_page(session.explore())[:limit]},
    )


@app.get("/user/browse/genres", responses=_PERSONAL_RESPONSES)
async def user_browse_genres(
    response: Response, user_id: str = Query(...), quality: str | None = Query(None)
) -> JsonObject:
    """Get TIDAL genre categories."""
    return await _personal_browse(
        response,
        user_id,
        quality,
        "genres",
        lambda session: {"genres": _extract_page_links(session.genres())},
    )


@app.get("/user/browse/moods", responses=_PERSONAL_RESPONSES)
async def user_browse_moods(
    response: Response, user_id: str = Query(...), quality: str | None = Query(None)
) -> JsonObject:
    """Get TIDAL mood categories."""
    return await _personal_browse(
        response,
        user_id,
        quality,
        "moods",
        lambda session: {"moods": _extract_page_links(session.moods())},
    )


def _personal_mixes(session: Session) -> JsonObject:
    """Flatten the listener's mix shelves."""
    page = session.mixes()
    mixes = [
        _serialize_mix(item)
        for category in page.categories or []
        for item in getattr(category, "items", None) or []
    ]
    return {"mixes": mixes}


@app.get("/user/browse/mixes", responses=_PERSONAL_RESPONSES)
async def user_browse_mixes(
    response: Response, user_id: str = Query(...), quality: str | None = Query(None)
) -> JsonObject:
    """Get personal TIDAL mixes."""
    return await _personal_browse(response, user_id, quality, "mixes", _personal_mixes)


def _flatten_playlist_shelves(shelves: list[JsonObject]) -> list[JsonObject]:
    """Flatten playlist shelf entries into the established preview shape."""
    playlists = []
    for shelf in shelves:
        for item in shelf.get("contents", []):
            if item.get("playlistId"):
                playlists.append(
                    {
                        "playlistId": item["playlistId"],
                        "title": item.get("title", ""),
                        "thumbnailUrl": item.get("thumbnailUrl"),
                        "numTracks": 0,
                    }
                )
    return playlists


@app.get("/user/browse/genre-playlists", responses=_PERSONAL_RESPONSES)
async def user_browse_genre_playlists(
    response: Response,
    user_id: str = Query(...),
    path: str = Query(...),
    quality: str | None = Query(None),
) -> JsonObject:
    """Get playlists for a specific genre or mood path."""
    if not re.match(r"^[a-zA-Z0-9_\-/]+$", path) or ".." in path:
        raise HTTPException(status_code=400, detail="Invalid genre path")

    def playlists(session: Session) -> JsonObject:
        page = session.page.get(f"pages/{path}")
        return {"playlists": _flatten_playlist_shelves(_serialize_page(page))}

    return await _personal_browse(response, user_id, quality, "genre playlists", playlists)


def _browse_playlist(session: Session, playlist_uuid: str, limit: int) -> JsonObject:
    """Load the tracks before returning a limited playlist response."""
    result = _serialize_playlist_detail(session.playlist(playlist_uuid))
    if limit and len(result.get("tracks", [])) > limit:
        result["tracks"] = result["tracks"][:limit]
    return result


@app.get("/browse/playlist/{playlist_uuid}")
async def browse_playlist(
    playlist_uuid: str,
    limit: int = Query(100),
    quality: str | None = Query(None),
) -> JsonObject:
    """Get public TIDAL playlist details with tracks."""
    try:
        async with _browse_budget(_BROWSE_TIMEOUT_SECONDS):
            session = _build_public_browse_session(quality)
            return await asyncio.to_thread(_browse_playlist, session, playlist_uuid, limit)
    except HTTPException:
        raise
    except Exception as error:
        raise _browse_error("playlist", error) from None


@app.get("/user/browse/playlist/{playlist_uuid}", responses=_PERSONAL_RESPONSES)
async def user_browse_playlist(
    response: Response,
    playlist_uuid: str,
    user_id: str = Query(...),
    limit: int = Query(100),
    quality: str | None = Query(None),
) -> JsonObject:
    """Get authenticated TIDAL playlist details with tracks."""
    return await _personal_browse(
        response,
        user_id,
        quality,
        "playlist",
        lambda session: _browse_playlist(session, playlist_uuid, limit),
    )


def _mix_detail(session: Session, mix_id: str) -> JsonObject:
    """Read the mix and its tracks on the same session."""
    mix = session.mix(mix_id)
    tracks = mix.items()
    return {
        "id": str(mix.id),
        "title": getattr(mix, "title", "") or "",
        "subTitle": getattr(mix, "sub_title", "") or "",
        "thumbnailUrl": mix.image(320) if callable(getattr(mix, "image", None)) else None,
        "trackCount": len(tracks) if tracks else 0,
        "tracks": [_serialize_track(track) for track in (tracks or [])],
    }


@app.get("/user/browse/mix/{mix_id}", responses=_PERSONAL_RESPONSES)
async def user_browse_mix(
    response: Response,
    mix_id: str,
    user_id: str = Query(...),
    quality: str | None = Query(None),
) -> JsonObject:
    """Get TIDAL mix details with tracks."""
    return await _personal_browse(
        response, user_id, quality, "mix", lambda session: _mix_detail(session, mix_id)
    )
