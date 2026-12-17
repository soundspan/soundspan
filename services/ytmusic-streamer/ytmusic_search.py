"""Search normalization, parsing, caching, and HTTP routes."""

import asyncio
import hashlib
import json
import random
import threading
import time
from typing import Literal, cast

from fastapi import HTTPException, Query
from ytmusic_client import (
    SEARCH_MODE,
    _get_public_ytmusic,
    _invalidate_public_ytmusic,
    _invalidate_ytmusic,
    _is_oauth_auth_error,
    _resolve_user_search_strategy,
    _run_ytmusic_with_auth_retry,
    _ytmusic_auto_tv_fallback_users,
)
from ytmusic_models import BatchSearchQuery, BatchSearchRequest, SearchRequest
from ytmusic_runtime import JsonList, JsonObject, _bound_cache, _sanitized_http_error, app, log
from ytmusic_search_parser import SearchResponseLimitError, parse_native_search, parse_tv_search
from ytmusicapi import YTMusic

from services.common.logging_utils import private_exception
from services.common.sidecar_runtime_utils import env_float, env_int

# Max queries accepted in a single batch search request.
_BATCH_SEARCH_MAX_QUERIES = 50
BATCH_CONCURRENCY = env_int("YTMUSIC_BATCH_CONCURRENCY", "3")
_batch_semaphore = asyncio.Semaphore(BATCH_CONCURRENCY)
BATCH_DELAY_MIN = env_float("YTMUSIC_BATCH_DELAY_MIN", "0.3")
BATCH_DELAY_MAX = env_float("YTMUSIC_BATCH_DELAY_MAX", "1.0")

# Search result cache (in-memory, short TTL to reduce duplicate requests).
_search_cache: dict[str, JsonObject] = {}
_search_cache_lock = threading.Lock()
SEARCH_CACHE_TTL = env_int("YTMUSIC_SEARCH_CACHE_TTL", "300")  # 5 minutes
SEARCH_CACHE_MAX = env_int("YTMUSIC_SEARCH_CACHE_MAX", "1024")


def _native_search(
    yt: YTMusic,
    query: str,
    filter: Literal["songs", "albums", "artists", "videos"] | None = None,
    limit: int = 20,
) -> JsonList:
    """Execute yt.search() and normalize results to sidecar response shape."""
    raw_items: object = yt.search(query, filter=filter, limit=limit)
    return parse_native_search(raw_items, limit)


def _tv_search(yt: YTMusic, query: str, filter: str | None = None, limit: int = 20) -> JsonList:
    """Fetch TV search results and normalize candidates into the shared response shape."""
    body: JsonObject = {"query": query}

    # Apply filter params (song-only search).
    # For TVHTML5 the filter encoding is the same as WEB_REMIX.
    if filter == "songs":
        body["params"] = "EgWKAQIIAWoMEA4QChADEAQQCRAF"
    elif filter == "videos":
        body["params"] = "EgWKAQIQAWoMEA4QChADEAQQCRAF"
    elif filter == "albums":
        body["params"] = "EgWKAQIYAWoMEA4QChADEAQQCRAF"
    elif filter == "artists":
        body["params"] = "EgWKAQIgAWoMEA4QChADEAQQCRAF"

    raw = yt._send_request("search", body)
    items = parse_tv_search(raw, limit)
    log.debug("TV search results=%d", len(items))
    return items


def _search_cache_key(
    user_id: str,
    query: str,
    filter_: str | None,
    limit: int,
    strategy: Literal["tv", "native"],
    use_unauth_client: bool = True,
) -> str:
    """Build a deterministic cache key for search results."""
    fields = json.dumps(
        [user_id, strategy, query, filter_, limit, use_unauth_client], separators=(",", ":")
    )
    return hashlib.sha256(fields.encode("utf-8")).hexdigest()


def _get_cached_search(
    user_id: str,
    query: str,
    filter_: str | None,
    limit: int,
    strategy: Literal["tv", "native"],
    use_unauth_client: bool = True,
) -> JsonList | None:
    """Return cached search results if still valid, else None."""
    key = _search_cache_key(user_id, query, filter_, limit, strategy, use_unauth_client)
    with _search_cache_lock:
        entry = _search_cache.get(key)
        if entry and entry.get("expires_at", 0) <= time.time():
            del _search_cache[key]
            entry = None
    if entry and entry.get("expires_at", 0) > time.time():
        log.debug("Search cache hit")
        return cast(JsonList, entry["results"])
    return None


def _set_cached_search(
    user_id: str,
    query: str,
    filter_: str | None,
    limit: int,
    strategy: Literal["tv", "native"],
    results: JsonList,
    use_unauth_client: bool = True,
) -> None:
    """Store search results in cache with TTL."""
    key = _search_cache_key(user_id, query, filter_, limit, strategy, use_unauth_client)
    with _search_cache_lock:
        _search_cache[key] = {
            "results": results,
            "expires_at": time.time() + SEARCH_CACHE_TTL,
        }
        expired_count = _clean_search_cache_locked()
        _bound_cache(_search_cache, SEARCH_CACHE_MAX)
    if expired_count:
        log.debug(f"Cleaned {expired_count} expired search cache entries")


def _search_once(
    user_id: str,
    query: str,
    filter_: Literal["songs", "albums", "artists", "videos"] | None,
    limit: int,
    strategy: Literal["tv", "native"],
    use_unauth_client: bool = False,
) -> JsonList:
    """Read cached search results or run one strategy under its existing retry policy."""
    cached = _get_cached_search(user_id, query, filter_, limit, strategy, use_unauth_client)
    if cached is not None:
        return cached

    def perform(yt: YTMusic) -> JsonList:
        """Run the selected parser against the supplied client."""
        if strategy == "native":
            return _native_search(yt, query, filter=filter_, limit=limit)
        return _tv_search(yt, query, filter=filter_, limit=limit)

    if use_unauth_client:
        yt = _get_public_ytmusic(strategy)
        try:
            items = perform(yt)
        except SearchResponseLimitError:
            raise
        except Exception as error:
            log.warning(
                "Public %s search failed, rebuilding client once: %s",
                strategy,
                private_exception(error),
            )
            _invalidate_public_ytmusic(strategy)
            items = perform(_get_public_ytmusic(strategy))
    else:
        items = _run_ytmusic_with_auth_retry(
            user_id,
            operation=f"search-{strategy}",
            func=perform,
        )

    _set_cached_search(user_id, query, filter_, limit, strategy, items, use_unauth_client)
    return items


def _search_with_mode_fallback(
    user_id: str,
    query: str,
    filter_: Literal["songs", "albums", "artists", "videos"] | None,
    limit: int,
    use_unauth_client: bool = False,
) -> tuple[JsonList, Literal["tv", "native"]]:
    """
    Execute search according to configured mode.
    In auto mode, try native first and fall back to tv per-user on failure.
    `use_unauth_client=True` routes search through public clients so queries do
    not use user OAuth sessions.
    """
    strategy = _resolve_user_search_strategy(user_id)
    try:
        items = _search_once(user_id, query, filter_, limit, strategy, use_unauth_client)
        return items, strategy
    except SearchResponseLimitError:
        raise
    except Exception as error:
        if strategy != "native" or SEARCH_MODE != "auto":
            raise
        if not use_unauth_client and _is_oauth_auth_error(error):
            raise
        log.warning("Native search failed, using TV fallback: %s", private_exception(error))
    _ytmusic_auto_tv_fallback_users.add(user_id)
    if not use_unauth_client:
        _invalidate_ytmusic(user_id)
    return _search_once(user_id, query, filter_, limit, "tv", use_unauth_client), "tv"


def _clean_search_cache_locked() -> int:
    """Remove expired search entries while the owning lock is held."""
    now = time.time()
    expired = [k for k, v in _search_cache.items() if v.get("expires_at", 0) <= now]
    for k in expired:
        del _search_cache[k]
    return len(expired)


def _clean_search_cache() -> None:
    """Remove expired entries from search cache."""
    with _search_cache_lock:
        expired_count = _clean_search_cache_locked()
    if expired_count:
        log.debug(f"Cleaned {expired_count} expired search cache entries")


@app.post("/search")
async def search(req: SearchRequest, user_id: str = Query(...)) -> JsonObject:
    """Search YouTube Music for songs, albums, or artists.

    Search uses an unauthenticated client context so user OAuth search history
    is not touched. user_id is still used for cache segmentation and pacing.

    Mode behavior is controlled by YTMUSIC_SEARCH_MODE:
      - auto (default): try native and pin user to tv fallback on failure
      - tv: force TVHTML parser path
      - native: force ytmusicapi yt.search()
    """
    try:
        items, strategy = await asyncio.to_thread(
            _search_with_mode_fallback,
            user_id,
            req.query,
            req.filter,
            req.limit,
            use_unauth_client=True,
        )
        log.debug("Search completed strategy=%s results=%d", strategy, len(items))
        return {"results": items, "total": len(items)}
    except HTTPException:
        raise
    except Exception as e:
        raise _sanitized_http_error(
            "Search",
            e,
            500,
            "Search failed",
            class_only=True,
        ) from e


@app.post("/search/batch")
async def search_batch(req: BatchSearchRequest, user_id: str = Query(...)) -> JsonObject:
    """Run multiple search queries with controlled concurrency.

    Uses a semaphore to limit parallel InnerTube requests (default: 3)
    and adds random delays between requests to look organic.

    Rate-pacing: requests are throttled via _batch_semaphore and
    inter-request delays instead of firing all N simultaneously.
    """
    if len(req.queries) > _BATCH_SEARCH_MAX_QUERIES:
        raise HTTPException(
            status_code=422,
            detail=f"Batch search accepts at most {_BATCH_SEARCH_MAX_QUERIES} queries",
        )

    async def _run_one(q: BatchSearchQuery) -> JsonObject:
        """Execute and sanitize one query in the batch."""
        # Check primary cache first — avoids consuming a semaphore slot.
        strategy = _resolve_user_search_strategy(user_id)
        cached = _get_cached_search(user_id, q.query, q.filter, q.limit, strategy)
        if cached is not None:
            return {"results": cached, "total": len(cached), "error": None}

        async with _batch_semaphore:
            # Random delay between requests within the batch
            delay = random.uniform(  # noqa: S311 -- request pacing jitter is not security-sensitive
                BATCH_DELAY_MIN, BATCH_DELAY_MAX
            )
            await asyncio.sleep(delay)
            try:
                items, _used_strategy = await asyncio.to_thread(
                    _search_with_mode_fallback,
                    user_id,
                    q.query,
                    q.filter,
                    q.limit,
                    True,  # use_unauth_client
                )
                return {"results": items, "total": len(items), "error": None}
            except HTTPException:
                raise
            except Exception as error:
                log.warning("Batch search item failed: %s", private_exception(error))
                return {"results": [], "total": 0, "error": "search failed"}

    log.debug("Batch search queries=%d concurrency=%d", len(req.queries), BATCH_CONCURRENCY)
    results = await asyncio.gather(*[_run_one(q) for q in req.queries])
    return {"results": list(results)}


@app.post("/search/debug")
async def search_debug(req: SearchRequest, user_id: str = Query(...)) -> JsonObject:
    """WORKAROUND(#813) — Return the raw TV-format response for debugging.

    This endpoint lets us inspect the actual TVHTML5 response structure
    so we can tune the _tv_search parser.  NOT called by the backend —
    only for manual troubleshooting (e.g. curl from inside the container).

    REVERT: delete this entire endpoint when #813 is fixed.
    """
    # Keep user_id in the route signature for request-shape compatibility, but
    # debug search uses the public TV client like normal search paths.
    yt = _get_public_ytmusic("tv")
    body: JsonObject = {"query": req.query}
    if req.filter == "songs":
        body["params"] = "EgWKAQIIAWoMEA4QChADEAQQCRAF"
    try:
        raw = await asyncio.to_thread(yt._send_request, "search", body)
        return {"raw": raw}
    except Exception as e:
        raise _sanitized_http_error(
            "Debug search", e, 500, "Debug search failed", class_only=True
        ) from e
