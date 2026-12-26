"""YouTube Music client construction, credentials, and auth retry policy."""

import asyncio
import os
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from functools import partial
from pathlib import Path
from typing import Any, Literal

import requests
from fastapi import HTTPException
from ytmusic_credentials import (
    CredentialFile,
    StoredOAuth,
    credential_path,
    read_credentials,
)
from ytmusic_runtime import DATA_PATH, log
from ytmusicapi import YTMusic
from ytmusicapi.exceptions import YTMusicServerError

from services.common.logging_utils import log_credential_failure, private_exception

SEARCH_MODE = (os.getenv("YTMUSIC_SEARCH_MODE", "auto") or "auto").strip().lower()
if SEARCH_MODE not in {"tv", "native", "auto"}:
    log.warning(
        "Invalid YTMUSIC_SEARCH_MODE=%r (expected tv|native|auto); defaulting to auto",
        SEARCH_MODE,
    )
    SEARCH_MODE = "auto"

# BCP-47 language code forwarded to all YTMusic() constructors.
YTMUSIC_LANGUAGE = (os.getenv("YTMUSIC_LANGUAGE", "en") or "en").strip()
TV_CLIENT_NAME = "TVHTML5"
TV_CLIENT_VERSION = "7.20250101.00.00"
# Keep transport work inside the sidecar's default 30-second browse and shutdown budgets.
YTMUSIC_REQUEST_TIMEOUT_SECONDS = 25.0


@dataclass(slots=True, repr=False)
class _ListenerSession:
    """One cache generation. Invalidation retires all construction attempts together."""

    client: YTMusic | None = None
    readers: int = 0
    # Retain only this generation's lock in the SDK callback, never the client.
    gate: threading.RLock = field(default_factory=threading.RLock)


_ytmusic_instances: dict[str, _ListenerSession] = {}
_ytmusic_instances_lock = threading.Lock()
_stopping = threading.Event()
_renewing: set[threading.RLock] = set()
_idle = threading.Event()
_idle.set()
_ytmusic_auto_tv_fallback_users: set[str] = set()
# Public unauthenticated clients are used for search and matching.
_public_ytmusic_instances: dict[Literal["tv", "native"], YTMusic] = {}
_public_ytmusic_lock = threading.Lock()


def _build_ytmusic_requests_session() -> requests.Session:
    """Create a pooled ytmusicapi transport with a bounded request timeout."""
    session = requests.Session()
    session.request = partial(  # type: ignore[method-assign]
        session.request,
        timeout=YTMUSIC_REQUEST_TIMEOUT_SECONDS,
    )
    return session


def _oauth_file(user_id: str) -> Path:
    """Return the OAuth JSON path for a given user."""
    return credential_path(DATA_PATH, "oauth", user_id)


def _client_creds_file(user_id: str) -> Path:
    """Return the OAuth client-credentials JSON path for a given user."""
    return credential_path(DATA_PATH, "client_creds", user_id)


def _clear_user_search_fallback(user_id: str) -> None:
    """Clear per-user auto-fallback state so native search can be retried."""
    _ytmusic_auto_tv_fallback_users.discard(user_id)


def _resolve_user_search_strategy(user_id: str) -> Literal["tv", "native"]:
    """
    Resolve the client type for the signed-in client of a user.
    - tv:     always use the TVHTML5 client
    - native: always use the ytmusicapi client
    - auto:   start native; pin user to tv after YouTube rejects the account
    Public search does not follow the pin.
    """
    if SEARCH_MODE == "tv":
        return "tv"
    if SEARCH_MODE == "native":
        return "native"
    if user_id in _ytmusic_auto_tv_fallback_users:
        return "tv"
    return "native"


def _apply_tv_client_context(yt: YTMusic) -> None:
    """Apply TVHTML5 client context required by the custom TV search parser."""
    yt.context["context"]["client"]["clientName"] = TV_CLIENT_NAME
    yt.context["context"]["client"]["clientVersion"] = TV_CLIENT_VERSION
    yt.params = "?alt=json"  # TV client must NOT send the API key


def _get_public_ytmusic(strategy: Literal["tv", "native"]) -> YTMusic:
    """
    Get or create an unauthenticated YTMusic instance for public search.
    """
    with _public_ytmusic_lock:
        existing = _public_ytmusic_instances.get(strategy)
    if existing:
        return existing

    yt = YTMusic(
        language=YTMUSIC_LANGUAGE,
        requests_session=_build_ytmusic_requests_session(),
    )
    if strategy == "tv":
        _apply_tv_client_context(yt)
    with _public_ytmusic_lock:
        _public_ytmusic_instances[strategy] = yt
    return yt


def _invalidate_public_ytmusic(strategy: Literal["tv", "native"]) -> None:
    """Force re-creation of a public search client on next use."""
    with _public_ytmusic_lock:
        _public_ytmusic_instances.pop(strategy, None)


def _optional_client_file(user_id: str) -> CredentialFile | None:
    try:
        return read_credentials(_client_creds_file(user_id))
    except FileNotFoundError:
        return None


def _active_session(user_id: str, generation: _ListenerSession) -> _ListenerSession:
    """Check the caller's generation while holding the instances lock."""
    if _ytmusic_instances.get(user_id) is not generation:
        raise ValueError("Account changed during initialization")
    return generation


def _install_client(
    user_id: str,
    generation: _ListenerSession,
    client: YTMusic,
    token: CredentialFile,
    settings: CredentialFile | None,
) -> YTMusic:
    """Return the winner even if the SDK already renewed its original token."""
    with generation.gate:
        with _ytmusic_instances_lock:
            existing = _active_session(user_id, generation).client
        if existing is not None:
            return existing
        token.require_current()
        if settings:
            settings.require_current()
        with _ytmusic_instances_lock:
            _active_session(user_id, generation).client = client
    return client


@contextmanager
def _active_renewal(user_id: str, gate: threading.RLock) -> Iterator[None]:
    """Order local token commits with cache retirement, never with provider I/O."""
    with gate:
        with _ytmusic_instances_lock:
            current = _ytmusic_instances.get(user_id)
            if current is None or current.gate is not gate or current.client is None:
                raise HTTPException(status_code=409, detail="Credential session changed")
            _renewing.add(gate)
            _idle.clear()
        try:
            yield
        finally:
            with _ytmusic_instances_lock:
                _renewing.discard(gate)
                if not _renewing:
                    _idle.set()


def _load_ytmusic(user_id: str, token: CredentialFile, generation: _ListenerSession) -> YTMusic:
    """Check for a concurrent winner before building a second client."""
    with _ytmusic_instances_lock:
        existing = _active_session(user_id, generation).client
        if existing is not None:
            return existing
    settings = _optional_client_file(user_id)
    session = _build_ytmusic_requests_session()
    try:
        oauth = (
            StoredOAuth(
                token,
                settings,
                session,
                YTMUSIC_REQUEST_TIMEOUT_SECONDS,
                partial(_active_renewal, user_id, generation.gate),
            )
            if settings
            else None
        )
        client = YTMusic(
            token.data, oauth_credentials=oauth, language=YTMUSIC_LANGUAGE, requests_session=session
        )
        # WORKAROUND(#813): WEB_REMIX can reject OAuth requests. TVHTML5
        # responses use the separate TV search parser.
        if _resolve_user_search_strategy(user_id) == "tv":
            _apply_tv_client_context(client)
        installed = _install_client(user_id, generation, client, token, settings)
        if installed is client:
            log.info("Loaded authenticated YTMusic client")
            return client
    except Exception:
        session.close()
        raise
    session.close()
    return installed


def _get_ytmusic(user_id: str) -> YTMusic:
    """Retire empty slots once the last construction attempt leaves."""
    with _ytmusic_instances_lock:
        if _stopping.is_set():
            raise HTTPException(status_code=503, detail="Service is stopping")
        generation = _ytmusic_instances.get(user_id)
        if generation is None:
            generation = _ytmusic_instances[user_id] = _ListenerSession()
        if generation.client is not None:
            return generation.client
        generation.readers += 1
    try:
        return _read_client(user_id, generation)
    finally:
        with _ytmusic_instances_lock:
            generation.readers -= 1
            if (
                generation.readers == 0
                and generation.client is None
                and _ytmusic_instances.get(user_id) is generation
            ):
                _ytmusic_instances.pop(user_id)


def _read_client(user_id: str, generation: _ListenerSession) -> YTMusic:
    oauth_path = _oauth_file(user_id)
    try:
        token = read_credentials(oauth_path)
        return _load_ytmusic(user_id, token, generation)
    except FileNotFoundError:
        raise HTTPException(
            status_code=401,
            detail="Not authenticated. Please set up OAuth first.",
        ) from None
    except Exception as exc:
        log_credential_failure(log, user_id, exc)
        raise HTTPException(
            status_code=401,
            detail="OAuth credentials invalid. Please re-authenticate.",
        ) from None


async def shutdown_credential_writers(drain_seconds: float) -> None:
    """Reject new clients. Wait only for local commits already in progress."""
    with _ytmusic_instances_lock:
        _stopping.set()
        _ytmusic_instances.clear()
        if not _renewing:
            return
    async with asyncio.timeout(drain_seconds):
        if not await asyncio.to_thread(_idle.wait, drain_seconds):
            raise TimeoutError("YouTube Music credential writes still active")


def _try_invalidate_ytmusic(user_id: str) -> bool:
    """Retire idle clients on the event loop without waiting on local storage."""
    with _ytmusic_instances_lock:
        generation = _ytmusic_instances.get(user_id)
        if generation is None:
            return True
        if generation.gate in _renewing:
            return False
        _ytmusic_instances.pop(user_id)
        return True


def _invalidate_ytmusic(user_id: str) -> None:
    """Wait only for this listener's local commit before retiring its writer."""
    with _ytmusic_instances_lock:
        generation = _ytmusic_instances.get(user_id)
    if generation is None:
        return
    with generation.gate, _ytmusic_instances_lock:
        if _ytmusic_instances.get(user_id) is generation:
            _ytmusic_instances.pop(user_id)


def _is_oauth_auth_error(err: Exception) -> bool:
    """Best-effort detection for OAuth expiry/revocation/auth failures."""
    if isinstance(err, HTTPException):
        return err.status_code == 401

    response = getattr(err, "response", None)
    response_status = getattr(response, "status_code", None)
    if response_status in (401, 403):
        return True

    status_code = getattr(err, "status_code", None)
    if status_code in (401, 403):
        return True

    message = str(err).lower()
    markers = (
        "invalid_grant",
        "expired_token",
        "token has expired",
        "authentication",
        "not authenticated",
        "oauth",
        "login required",
        "unauthorized",
        "forbidden",
        "invalid credentials",
        "refresh token",
        "access token",
    )
    return any(marker in message for marker in markers)


def _retry_authenticated(user_id: str, func: Callable[[YTMusic], Any]) -> Any:
    """Reload once, preserving unrelated provider and transport failures."""
    try:
        refreshed = _get_ytmusic(user_id)
        return func(refreshed)
    except Exception as error:
        if not _is_oauth_auth_error(error):
            raise
        if not isinstance(error, HTTPException):
            _invalidate_ytmusic(user_id)
        raise HTTPException(
            status_code=401,
            detail="OAuth credentials expired or invalid. Please re-authenticate.",
        ) from None


def _run_ytmusic_with_auth_retry(
    user_id: str,
    operation: str,
    func: Callable[[YTMusic], Any],
) -> Any:
    """Retry once on client fallback or credential failure without logging request data."""
    client = _get_ytmusic(user_id)
    try:
        return func(client)
    except Exception as first_err:
        if (
            SEARCH_MODE == "auto"
            and user_id not in _ytmusic_auto_tv_fallback_users
            and _is_issue_813_invalid_argument_error(first_err)
        ):
            log.warning(
                "YouTube Music client rejected, switching to TV fallback and retrying once: %s",
                private_exception(first_err),
            )
            _ytmusic_auto_tv_fallback_users.add(user_id)
        elif _is_oauth_auth_error(first_err):
            log.warning(
                "OAuth issue, reloading credentials and retrying once: %s",
                private_exception(first_err),
            )
        else:
            raise
    _invalidate_ytmusic(user_id)
    return _retry_authenticated(user_id, func)


def _is_issue_813_invalid_argument_error(err: Exception) -> bool:
    """Detect the OAuth + WEB_REMIX invalid-argument failure signature."""
    response = getattr(err, "response", None)
    response_status = getattr(response, "status_code", None)
    response_text = ""
    if response is not None:
        response_text = str(getattr(response, "text", "") or "")

    message = f"{err} {response_text}".lower()
    # ytmusicapi 1.12.4 discards the response when raising YTMusicServerError.
    if response is None and isinstance(err, YTMusicServerError):
        return message.startswith("server returned http 400:") and (
            "request contains an invalid argument" in message
        )
    if response_status != 400:
        return False
    markers = (
        "request contains an invalid argument",
        "invalid argument",
        "invalid_argument",
        "badrequest",
    )
    return any(marker in message for marker in markers)
