"""Authentication routes and per-user TIDAL session state."""

import asyncio
import base64
import json
import threading
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from functools import partial
from typing import Any, TypeVar
from urllib.parse import urljoin

import httpx
from fastapi import Header, HTTPException, Query
from requests.exceptions import RequestException
from tidal_cache import _clear_stream_cache, _normalize_stream_quality
from tidal_models import (
    AdminCredentials,
    AuthTokenRequest,
    RefreshRequest,
    SessionCheckPayload,
    UserAuthRestoreRequest,
)
from tidal_runtime import (
    JsonObject,
    TidalAPIProtocol,
    _build_api,
    app,
    log,
)
from tidal_transport import (
    DevicePollError,
    OAuthTransport,
    expired_token,
    provider_budget,
    remaining_time,
    send_with_timeout,
)
from tidalapi.media import Quality
from tidalapi.session import Config, Session
from tiddl.core.api import ApiError
from tiddl.core.auth import AuthAPI as ProviderAuthAPI
from tiddl.core.auth import AuthClientError

from services.common.logging_utils import private_exception

AuthAPI = partial(ProviderAuthAPI, client=OAuthTransport())

_user_apis: dict[str, TidalAPIProtocol] = {}
_user_auth_state: dict[str, dict[str, str]] = {}
_user_auth_state_lock = threading.Lock()

# One request owns each provider call. Followers wait for completion without
# cancelling the owner or holding a lock across I/O. Match the backend client budget.
_AUTH_TIMEOUT_SECONDS = 30.0


@dataclass(slots=True, repr=False, eq=False)
class _AuthWork:
    """A request owns this ticket. A worker may briefly outlive the request."""

    user_id: str
    refresh_token: str
    connection: dict[str, str] | None = None
    retired: threading.Event = field(default_factory=threading.Event)


@dataclass(slots=True, repr=False)
class _Refresh:
    credentials: dict[str, str]
    done: asyncio.Event = field(default_factory=asyncio.Event)
    api: TidalAPIProtocol | None = None


@dataclass(frozen=True, slots=True, repr=False)
class _VerifiedAccess:
    api: TidalAPIProtocol
    access_token: str
    user_id: str
    country: str


# Only the FastAPI event loop owns these entries. They live until the request exits.
_pending_refreshes: dict[str, _Refresh] = {}
_pending_restores: dict[str, _AuthWork] = {}

# A timed-out to_thread call may still be running. Only the worker releases
# its slot. The executor bounds the number of live slots.
_refresh_workers: dict[str, set[_AuthWork]] = {}
_ProviderResult = TypeVar("_ProviderResult")

TIDDL_TO_TIDALAPI_QUALITY: dict[str, Quality] = {
    "LOW": Quality.low_96k,
    "HIGH": Quality.low_320k,
    "LOSSLESS": Quality.high_lossless,
    "HI_RES_LOSSLESS": Quality.hi_res_lossless,
}
TIDALAPI_DEFAULT_QUALITY = Quality.high_lossless

_browse_sessions: dict[str, Session] = {}
_browse_sessions_lock = threading.Lock()
_BROWSE_SESSION_MAX = 50
_public_browse_sessions: dict[str, Session] = {}
_public_browse_sessions_lock = threading.Lock()
_PUBLIC_BROWSE_SESSION_MAX = 8
_BROWSE_TIMEOUT_SECONDS = 15.0


@asynccontextmanager
async def _browse_budget(seconds: float) -> AsyncIterator[None]:
    """Share the backend browse deadline across worker threads and retries."""
    try:
        async with provider_budget(seconds):
            yield
    except TimeoutError:
        log.warning("TIDAL browse timed out")
        raise HTTPException(status_code=504, detail="TIDAL browse timed out") from None


def _browse_request(
    send: Callable[..., Any],
    session_url: str,
    account: str | None,
    method: str,
    url: str,
    **kwargs: Any,
) -> Any:
    """Bound socket waits and check the session before the SDK loads a profile."""
    response = send_with_timeout(send, method, url, _BROWSE_TIMEOUT_SECONDS, kwargs)
    if account and url == session_url and response.ok:
        # tidalapi follows userId, then replaces it with the fetched profile id.
        try:
            body = response.json()
        except ValueError:
            body = None
        _verified_account(body.get("userId") if isinstance(body, dict) else None, account)
    return response


def _new_browse_session(quality: Quality, account: str | None = None) -> Session:
    """Configure the session before tidalapi can make its first request."""
    session = Session(Config(quality=quality))
    transport = session.request_session
    session_url = urljoin(session.config.api_v1_location, "sessions")
    # tidalapi exposes its requests session without a timeout option.
    transport.request = partial(  # type: ignore[method-assign]
        _browse_request, transport.request, session_url, account
    )
    return session


def _load_browse_session(quality: Quality, credentials: dict[str, str]) -> Session:
    """Run blocking OAuth validation with a snapshot, outside the cache locks."""
    session = _new_browse_session(quality, _verified_account(credentials.get("tidal_user_id")))
    accepted = session.load_oauth_session(
        token_type="Bearer",  # noqa: S106 -- OAuth token scheme, not a credential
        access_token=credentials["access_token"],
        # Only the primary client can verify a renewal against the current account.
        refresh_token=None,
        expiry_time=None,
    )
    if not accepted:
        raise HTTPException(status_code=401, detail="TIDAL session rejected")
    return session


def _publish_browse_session(cache_key: str, session: Session) -> Session:
    """Keep the earliest successful load while the caller holds the auth lock."""
    with _browse_sessions_lock:
        cached = _browse_sessions.get(cache_key)
        if cached is not None:
            return cached
        if len(_browse_sessions) >= _BROWSE_SESSION_MAX:
            _browse_sessions.pop(next(iter(_browse_sessions)), None)
        _browse_sessions[cache_key] = session
        return session


def _build_browse_session(user_id: str, quality: str | None = None) -> Session:
    """Return a browse session only while the captured connection is current."""
    normalized = _normalize_stream_quality(quality) if quality else None
    api_quality = TIDDL_TO_TIDALAPI_QUALITY.get(normalized or "", TIDALAPI_DEFAULT_QUALITY)
    cache_key = f"{user_id}:{api_quality.value}"
    with _user_auth_state_lock:
        credentials = _user_auth_state.get(user_id)
        if not credentials or not credentials.get("access_token"):
            raise HTTPException(
                status_code=401, detail="No TIDAL session. Restore credentials first."
            )
        with _browse_sessions_lock:
            cached = _browse_sessions.get(cache_key)
        if cached is not None:
            return cached
        snapshot = dict(credentials)
        captured_api = _user_apis.get(user_id)

    session = _load_browse_session(api_quality, snapshot)
    remaining_time(_BROWSE_TIMEOUT_SECONDS)
    with _user_auth_state_lock:
        current = _user_auth_state.get(user_id)
        if not current:
            raise HTTPException(status_code=401, detail="TIDAL session cleared")
        if (
            current is not credentials
            or credentials != snapshot
            or _user_apis.get(user_id) is not captured_api
        ):
            raise HTTPException(status_code=409, detail="TIDAL session changed")
        _verified_account(getattr(session.user, "id", None), snapshot["tidal_user_id"])
        return _publish_browse_session(cache_key, session)


def _build_public_browse_session(quality: str | None = None) -> Session:
    """Get or create an unauthenticated tidalapi browse session."""
    normalized = _normalize_stream_quality(quality) if quality else None
    api_quality = TIDDL_TO_TIDALAPI_QUALITY.get(normalized or "", TIDALAPI_DEFAULT_QUALITY)
    cache_key = api_quality.value
    with _public_browse_sessions_lock:
        cached = _public_browse_sessions.get(cache_key)
    if cached is not None:
        return cached

    session = _new_browse_session(api_quality)
    with _public_browse_sessions_lock:
        while len(_public_browse_sessions) >= _PUBLIC_BROWSE_SESSION_MAX:
            _public_browse_sessions.pop(next(iter(_public_browse_sessions)), None)
        _public_browse_sessions[cache_key] = session
    return session


def _parse_bearer_token(authorization: str | None) -> str | None:
    """Return a nonempty bearer token from an Authorization header."""
    if not authorization:
        return None
    parts = authorization.split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    return parts[1].strip() or None


def require_admin_credentials(
    authorization: str | None = Header(None),
    x_tidal_user_id: str | None = Header(None),
    x_tidal_country_code: str | None = Header(None),
    access_token: str = Query(""),
    user_id: str = Query(""),
    country_code: str = Query("US"),
) -> AdminCredentials:
    """Resolve admin credentials from headers or the deprecated query fallback."""
    bearer_token = _parse_bearer_token(authorization)
    if bearer_token is not None:
        resolved_user_id = x_tidal_user_id if x_tidal_user_id is not None else user_id
        resolved_country = (
            x_tidal_country_code if x_tidal_country_code is not None else country_code
        )
        return AdminCredentials(bearer_token, resolved_user_id, resolved_country)
    if not access_token:
        raise HTTPException(status_code=401, detail="access_token required")
    log.warning(
        "access_token via query string is deprecated; send Authorization: "
        "Bearer — query support will be removed next release"
    )
    return AdminCredentials(access_token, user_id, country_code)


def _get_user_api(user_id: str) -> TidalAPIProtocol:
    """Get or raise for a per-user TidalAPI instance."""
    api = _user_apis.get(user_id)
    if not api:
        raise HTTPException(
            status_code=401,
            detail="No TIDAL session. Restore credentials first.",
        )
    return api


def _invalidate_browse_sessions(user_id: str) -> None:
    """Remove browse sessions tied to one soundspan user."""
    with _browse_sessions_lock:
        for key in [key for key in _browse_sessions if key.rpartition(":")[0] == user_id]:
            _browse_sessions.pop(key, None)


def _invalidate_user_api(user_id: str, *, expected: dict[str, str] | None = None) -> None:
    """Remove credentials and derived state only for the intended connection."""
    with _user_auth_state_lock:
        if expected is not None:
            current = _user_auth_state.get(user_id)
            if current is None:
                return
            if current is not expected:
                raise _reject_changed_session()
        _user_apis.pop(user_id, None)
        _user_auth_state.pop(user_id, None)
        _invalidate_browse_sessions(user_id)
    _clear_stream_cache(user_id)


def _is_token_expired_error(error: Exception) -> bool:
    """Identify TIDAL token-expiry errors."""
    if not isinstance(error, ApiError):
        return False
    status = getattr(error, "status", None)
    sub_status = getattr(error, "sub_status", None)
    if sub_status is None:
        sub_status = getattr(error, "subStatus", None)
    return expired_token(status, sub_status, str(error).lower())


def _replace_user_session_locked(
    user_id: str, api: TidalAPIProtocol, credentials: dict[str, str]
) -> None:
    """Hold the auth lock before either cache lock. Do no provider I/O here."""
    _invalidate_browse_sessions(user_id)
    _clear_stream_cache(user_id)
    _user_auth_state[user_id] = credentials
    _user_apis[user_id] = api


def _commit_refreshed_session(
    user_id: str,
    creds: dict[str, str],
    refreshed_api: TidalAPIProtocol,
    access_token: str,
    tidal_user_id: str,
    country_code: str,
) -> TidalAPIProtocol | None:
    """Commit a refresh only while its captured credentials remain current."""
    with _user_auth_state_lock:
        current = _user_auth_state.get(user_id)
        if current is None:
            return None
        if current is not creds:
            raise _reject_changed_session()
        # Renewal rotates the API within this connection. Only a restore
        # creates a new credential record, even when the values are equal.
        creds.update(
            access_token=access_token, tidal_user_id=tidal_user_id, country_code=country_code
        )
        _replace_user_session_locked(user_id, refreshed_api, creds)
        return refreshed_api


def _reject_changed_session() -> HTTPException:
    """A concurrent change is a conflict, not proof of invalid credentials."""
    return HTTPException(status_code=409, detail="TIDAL session changed")


def _require_current_api(user_id: str, api: TidalAPIProtocol) -> None:
    """Reject results or retries after the listener changes connections."""
    with _user_auth_state_lock:
        if _get_user_api(user_id) is not api:
            raise _reject_changed_session()


def _browse_binding(user_id: str, api: TidalAPIProtocol) -> str:
    """Identify the same verified account as the backend, or its exact legacy restore."""
    with _user_auth_state_lock:
        if _get_user_api(user_id) is not api:
            raise _reject_changed_session()
        credentials = _user_auth_state.get(user_id, {})
        account = _verified_account(credentials.get("tidal_user_id"))
        revision = credentials.get("legacy_revision")
    if revision:
        return revision
    # Base64url keeps a literal pair of IDs safe in an internal HTTP header.
    # It provides no confidentiality. Do not log or forward the binding.
    identity = json.dumps([user_id, account], ensure_ascii=False, separators=(",", ":"))
    encoded = base64.urlsafe_b64encode(identity.encode("utf-8")).decode("ascii")
    return "account." + encoded.rstrip("=")


def _check_auth_work(work: _AuthWork) -> None:
    """Check worker admission while the caller holds the auth lock."""
    if work.retired.is_set():
        raise _reject_changed_session()
    if work.connection is None:
        return
    current = _user_auth_state.get(work.user_id)
    if current is None:
        raise HTTPException(
            status_code=401, detail="TIDAL session was cleared during token refresh"
        )
    if current is not work.connection:
        raise _reject_changed_session()


def _refresh_step(work: _AuthWork, operation: Callable[[], _ProviderResult]) -> _ProviderResult:
    """Keep a blocking exchange exclusive until it returns, even past caller timeout."""
    with _user_auth_state_lock:
        _check_auth_work(work)
        workers = _refresh_workers.setdefault(work.user_id, set())
        if any(active.refresh_token == work.refresh_token for active in workers):
            raise HTTPException(status_code=503, detail="TIDAL refresh is still running")
        workers.add(work)
    try:
        return operation()
    finally:
        with _user_auth_state_lock:
            workers.discard(work)
            if not workers:
                _refresh_workers.pop(work.user_id)


def _verified_account(value: object, expected: str | None = None) -> str:
    """Normalize the provider ID and reject a missing or different account."""
    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
        value = str(value)
    if (
        not isinstance(value, str)
        or not value.strip()
        or (expected is not None and value != expected)
    ):
        raise HTTPException(status_code=401, detail="TIDAL session identity check failed")
    return value


def _provider_session(api: TidalAPIProtocol) -> Any:
    """Only an explicit unauthorized response can justify exchanging credentials."""
    try:
        return api.get_session()
    except (ApiError, RequestException) as error:
        if isinstance(error, ApiError) and getattr(error, "status", None) == 401:
            raise
        raise _auth_failure("TIDAL session check unavailable", error, 502) from None


def _renew_grant(refresh_token: str) -> Any:
    """Keep a transport failure distinct from a rejected refresh credential."""
    try:
        return AuthAPI().refresh_token(refresh_token)
    except httpx.HTTPError as error:
        if isinstance(error, httpx.HTTPStatusError) and error.response.status_code in (400, 401):
            raise
        raise _auth_failure("TIDAL token refresh unavailable", error, 502) from None


def _exchange_access(work: _AuthWork) -> _VerifiedAccess:
    """Exchange a token, then verify the client only while the request still owns it."""
    try:
        response = _renew_grant(work.refresh_token)
        with _user_auth_state_lock:
            _check_auth_work(work)
        expected = work.connection.get("tidal_user_id") if work.connection else None
        user_id = _verified_account(response.user.userId, expected)
        country = response.user.countryCode
        api = _build_api(response.access_token, user_id, country)
        _verified_account(getattr(_provider_session(api), "userId", None), user_id)
        return _VerifiedAccess(api, response.access_token, user_id, country)
    except (TimeoutError, HTTPException):
        raise
    except Exception as error:
        log.error("TIDAL credential refresh failed: %s", private_exception(error))
        raise HTTPException(
            status_code=401, detail="TIDAL session expired and token refresh failed"
        ) from None


async def _exchange(work: _AuthWork) -> _VerifiedAccess:
    """Both session renewal and expired restores use the same worker admission."""
    return await asyncio.to_thread(_refresh_step, work, lambda: _exchange_access(work))


async def _still_valid(work: _AuthWork, api: TidalAPIProtocol) -> bool:
    """Avoid an unnecessary token exchange if another request already refreshed it."""
    try:
        session = await asyncio.to_thread(_refresh_step, work, lambda: _provider_session(api))
    except ApiError as error:
        _require_current_api(work.user_id, api)
        if _is_token_expired_error(error):
            return False
        raise
    _require_current_api(work.user_id, api)
    expected = work.connection.get("tidal_user_id") if work.connection else None
    _verified_account(getattr(session, "userId", None), expected)
    return True


async def _refresh_connection(
    user_id: str, current: TidalAPIProtocol | None, credentials: dict[str, str]
) -> TidalAPIProtocol:
    """Refresh only the captured connection and never clear its replacement."""
    work = _AuthWork(user_id, credentials["refresh_token"], credentials)
    try:
        if current is not None and await _still_valid(work, current):
            return current
        access = await _exchange(work)
    except HTTPException as error:
        if error.status_code == 401:
            _invalidate_user_api(user_id, expected=credentials)
        raise
    finally:
        work.retired.set()
    committed = _commit_refreshed_session(
        user_id, credentials, access.api, access.access_token, access.user_id, access.country
    )
    if committed is None:
        raise HTTPException(
            status_code=401, detail="TIDAL session was cleared during token refresh"
        )
    log.info("Refreshed TIDAL session")
    return committed


async def _wait_for_refresh(user_id: str, pending: _Refresh) -> TidalAPIProtocol:
    """A cancelled or failed owner releases all waiters without sharing its exception."""
    await pending.done.wait()
    if pending.api is None:
        with _user_auth_state_lock:
            if not _user_auth_state.get(user_id):
                raise HTTPException(status_code=401, detail="TIDAL session expired")
            if _user_auth_state.get(user_id) is not pending.credentials:
                raise _reject_changed_session()
        raise HTTPException(status_code=503, detail="TIDAL refresh interrupted")
    _require_current_api(user_id, pending.api)
    return pending.api


async def _refresh_user_api(user_id: str) -> TidalAPIProtocol:
    """Coalesce overlapping refreshes of the same connection within one deadline."""
    with _user_auth_state_lock:
        credentials = _user_auth_state.get(user_id)
        current = _user_apis.get(user_id)
    if not credentials or not credentials.get("refresh_token"):
        raise HTTPException(status_code=401, detail="No TIDAL refresh token available")
    try:
        async with provider_budget(_AUTH_TIMEOUT_SECONDS):
            pending = _pending_refreshes.get(user_id)
            if pending is not None and pending.credentials is credentials:
                return await _wait_for_refresh(user_id, pending)
            pending = _Refresh(credentials)
            _pending_refreshes[user_id] = pending
            try:
                pending.api = await _refresh_connection(user_id, current, credentials)
                return pending.api
            finally:
                if _pending_refreshes.get(user_id) is pending:
                    _pending_refreshes.pop(user_id)
                pending.done.set()
    except TimeoutError as error:
        log.warning("TIDAL refresh timed out: %s", private_exception(error))
        raise HTTPException(status_code=504, detail="TIDAL refresh timed out") from None


def _connection_api(user_id: str, credentials: dict[str, str] | None) -> TidalAPIProtocol:
    """Accept a renewed API for this connection, never another sign-in."""
    with _user_auth_state_lock:
        current = _get_user_api(user_id)
        if credentials is None or _user_auth_state.get(user_id) is not credentials:
            raise _reject_changed_session()
        return current


async def _run_user_api_call(
    user_id: str,
    func: Callable[[TidalAPIProtocol], _ProviderResult],
    operation: str,
    *,
    expired: Callable[[Exception], bool] = _is_token_expired_error,
) -> _ProviderResult:
    """Retry an expired token once, without crossing a connection change."""
    with _user_auth_state_lock:
        api = _get_user_api(user_id)
        credentials = _user_auth_state.get(user_id)
    try:
        result = await asyncio.to_thread(func, api)
    except Exception as error:
        current = _connection_api(user_id, credentials)
        if not expired(error):
            raise
        log.warning(
            "TIDAL token expired during %s, retrying once: %s", operation, private_exception(error)
        )
        api = await _refresh_user_api(user_id) if current is api else current
        try:
            result = await asyncio.to_thread(func, api)
        except Exception:
            _connection_api(user_id, credentials)
            raise
    _connection_api(user_id, credentials)
    return result


def _store_user_session(
    soundspan_user_id: str,
    api: TidalAPIProtocol,
    access_token: str,
    refresh_token: str,
    tidal_user_id: str,
    country_code: str,
    *,
    legacy_revision: str | None = None,
) -> None:
    """Store a verified per-user API and retire both credential-bound caches."""
    credentials = {
        "access_token": access_token,
        "refresh_token": refresh_token,
        "tidal_user_id": tidal_user_id,
        "country_code": country_code,
    }
    if legacy_revision is not None:
        credentials["legacy_revision"] = legacy_revision
    with _user_auth_state_lock:
        _replace_user_session_locked(soundspan_user_id, api, credentials)


def _retire_restore(user_id: str) -> None:
    """Prevent a superseded attempt from starting queued work or installing results."""
    previous = _pending_restores.pop(user_id, None)
    if previous is not None:
        previous.retired.set()


def _verify_saved_access(req: UserAuthRestoreRequest, work: _AuthWork) -> _VerifiedAccess:
    """Offload client setup and verification without taking a refresh slot."""
    with _user_auth_state_lock:
        _check_auth_work(work)
    api = _build_api(req.access_token, req.user_id, req.country_code)
    verified = _verified_account(
        getattr(_provider_session(api), "userId", None), req.expected_user_id
    )
    if verified != req.user_id:
        # Legacy credentials may carry only a hint. Bind the client to the verified owner.
        api = _build_api(req.access_token, verified, req.country_code)
    return _VerifiedAccess(api, req.access_token, verified, req.country_code)


async def _verify_restore(
    req: UserAuthRestoreRequest, work: _AuthWork
) -> tuple[_VerifiedAccess, bool]:
    """Verify saved access, falling back to a single refresh on provider rejection."""
    try:
        return await asyncio.to_thread(_verify_saved_access, req, work), False
    except ApiError as error:
        if work.retired.is_set():
            raise _reject_changed_session() from None
        log.warning(
            "TIDAL credential verification failed, attempting refresh: %s", private_exception(error)
        )
        access = await _exchange(work)
        _verified_account(access.user_id, req.expected_user_id)
        return access, True


def _finish_restore(
    work: _AuthWork, access: _VerifiedAccess, refreshed: bool, legacy_revision: str | None
) -> JsonObject:
    """Commit only the latest request and return the existing internal response shape."""
    if work.retired.is_set():
        raise _reject_changed_session()
    _store_user_session(
        work.user_id,
        access.api,
        access.access_token,
        work.refresh_token,
        access.user_id,
        access.country,
        # A refreshed restore saves the verified account by compare-and-swap.
        legacy_revision=None if refreshed else legacy_revision,
    )
    result: JsonObject = {
        "success": True,
        "user_id": access.user_id,
        "country_code": access.country,
    }
    if refreshed:
        result.update(refreshed=True, access_token=access.access_token)
    log.info("Restored TIDAL session")
    return result


async def _auth_call(operation: Callable[[], _ProviderResult]) -> _ProviderResult:
    """Run a blocking admin credential check or grant inside the provider deadline."""
    async with provider_budget(_AUTH_TIMEOUT_SECONDS):
        return await asyncio.to_thread(operation)


def _auth_failure(detail: str, error: Exception, status: int = 500) -> HTTPException:
    """Expose only a code-owned failure detail in the log and reply."""
    log.error("%s: %s", detail, private_exception(error))
    return HTTPException(status_code=status, detail=detail)


@app.post("/auth/device")
async def auth_device() -> JsonObject:
    """Initiate device-code OAuth authorization."""
    try:
        device_auth = await _auth_call(lambda: AuthAPI().get_device_auth())
        return {
            "device_code": device_auth.deviceCode,
            "user_code": device_auth.userCode,
            "verification_uri": device_auth.verificationUri,
            "verification_uri_complete": device_auth.verificationUriComplete,
            "expires_in": device_auth.expiresIn,
            "interval": device_auth.interval,
        }
    except Exception as error:
        raise _auth_failure("Failed to initiate TIDAL device authorization", error) from None


@app.post("/auth/token")
async def auth_token(req: AuthTokenRequest) -> JsonObject:
    """Poll for a token after device authorization."""
    try:
        auth_response = await _auth_call(lambda: AuthAPI().get_auth(req.device_code))
        return {
            "access_token": auth_response.access_token,
            "refresh_token": auth_response.refresh_token,
            "token_type": auth_response.token_type,
            "expires_in": auth_response.expires_in,
            "user_id": str(auth_response.user.userId),
            "country_code": auth_response.user.countryCode,
            "username": auth_response.user.username,
        }
    except DevicePollError as error:
        if not error.pending:
            log.warning("TIDAL token exchange rejected: %s", private_exception(error))
        raise HTTPException(status_code=428 if error.pending else 400, detail=error.code) from None
    except Exception as error:
        raise _auth_failure("TIDAL token exchange failed", error) from None


@app.post("/auth/refresh")
async def auth_refresh(req: RefreshRequest) -> JsonObject:
    """Refresh an expired access token."""
    try:
        auth_response = await _auth_call(lambda: AuthAPI().refresh_token(req.refresh_token))
        return {
            "access_token": auth_response.access_token,
            "token_type": auth_response.token_type,
            "expires_in": auth_response.expires_in,
            "user_id": str(auth_response.user.userId),
            "country_code": auth_response.user.countryCode,
        }
    except AuthClientError as error:
        raise _auth_failure("TIDAL token refresh failed", error, 401) from None
    except Exception as error:
        raise _auth_failure("TIDAL token refresh failed", error) from None


@app.post("/auth/session")
async def auth_session(tokens: SessionCheckPayload) -> JsonObject:
    """Verify that stored tokens remain valid."""
    try:
        session = await _auth_call(
            lambda: _provider_session(
                _build_api(tokens.access_token, tokens.user_id, tokens.country_code)
            )
        )
        return {
            "valid": True,
            "session_id": session.sessionId,
            "user_id": session.userId,
            "country_code": session.countryCode,
        }
    except HTTPException:
        raise
    except ApiError as error:
        raise _auth_failure("TIDAL session invalid", error, 401) from None
    except Exception as error:
        raise _auth_failure("TIDAL session check failed", error) from None


@app.get("/user/auth/status")
async def user_auth_status(user_id: str = Query(...)) -> JsonObject:
    """Report the active account to the authenticated backend without its credentials."""
    with _user_auth_state_lock:
        active = user_id in _user_apis
        result: JsonObject = {"authenticated": active, "user_id": user_id}
        if active:
            result["tidal_user_id"] = _user_auth_state.get(user_id, {}).get("tidal_user_id")
        return result


@app.post("/user/auth/restore")
async def user_auth_restore(req: UserAuthRestoreRequest, user_id: str = Query(...)) -> JsonObject:
    """Restore saved credentials unless a clear or another restore supersedes this one."""
    _retire_restore(user_id)
    ticket = _AuthWork(user_id, req.refresh_token)
    _pending_restores[user_id] = ticket
    try:
        async with provider_budget(_AUTH_TIMEOUT_SECONDS, superseded=ticket.retired):
            access, refreshed = await _verify_restore(req, ticket)
            revision = None if req.expected_user_id else req.legacy_revision
            return _finish_restore(ticket, access, refreshed, revision)
    except HTTPException:
        raise
    except TimeoutError as error:
        if ticket.retired.is_set():
            raise _reject_changed_session() from None
        log.warning("TIDAL credential restore timed out: %s", private_exception(error))
        raise HTTPException(status_code=504, detail="TIDAL restore timed out") from None
    except Exception as error:
        log.error("TIDAL credential restore failed: %s", private_exception(error))
        raise HTTPException(status_code=500, detail="Failed to restore TIDAL session") from None
    finally:
        if _pending_restores.get(user_id) is ticket:
            _retire_restore(user_id)


async def _drain_refresh(user_id: str, pending: _Refresh) -> None:
    """Wait for an existing refresh. A later sign-in owns a different connection."""
    try:
        async with asyncio.timeout(_AUTH_TIMEOUT_SECONDS):
            await pending.done.wait()
    except TimeoutError as error:
        log.warning("TIDAL clear timed out waiting for refresh: %s", private_exception(error))
    finally:
        with _user_auth_state_lock:
            captured = _user_auth_state.get(user_id) is pending.credentials
            refreshed = pending.api is not None and _user_apis.get(user_id) is pending.api
        if captured or refreshed:
            _invalidate_user_api(user_id)


@app.post("/user/auth/clear")
async def user_auth_clear(user_id: str = Query(...)) -> JsonObject:
    """Retire pending restores before draining a refresh for this connection."""
    _retire_restore(user_id)
    pending = _pending_refreshes.get(user_id)
    with _user_auth_state_lock:
        credentials = _user_auth_state.get(user_id)
    if pending is not None and pending.credentials is credentials:
        await _drain_refresh(user_id, pending)
    else:
        _invalidate_user_api(user_id)
    log.info("Processed TIDAL session clear")
    return {"success": True}
