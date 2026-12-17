"""Per-user OAuth credential and device-code HTTP routes."""

import asyncio
import json
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Any

from fastapi import HTTPException, Query, Request
from ytmusic_client import (
    _clear_user_search_fallback,
    _client_creds_file,
    _get_ytmusic,
    _invalidate_ytmusic,
    _oauth_file,
    _try_invalidate_ytmusic,
)
from ytmusic_credentials import credential_bytes, credential_change, token_rollback
from ytmusic_credentials import remove_credentials as _unlink_if_exists
from ytmusic_credentials import write_credentials as _write_private_file
from ytmusic_models import DeviceCodePollRequest, DeviceCodeRequest
from ytmusic_runtime import DATA_PATH, JsonObject, _sanitized_http_error, app, log
from ytmusicapi import OAuthCredentials

from services.common.logging_utils import log_credential_failure, private_exception

CREDENTIAL_MUTATION_SETTLEMENT_TIMEOUT_SECONDS = 30.0
_CREDENTIAL_MUTATION_CANCELLATION_LIMIT = 64
_CREDENTIAL_MUTATION_ERROR_DETAIL = "Credential update temporarily unavailable"
_retained_credential_mutation_tasks: set[asyncio.Task[None]] = set()
_retained_credential_mutation_contexts: dict[asyncio.Task[None], int] = {}
_late_credential_mutation_tasks: set[asyncio.Task[None]] = set()


class _CredentialMutationSettlementTimeout(TimeoutError):
    """Identify a retained mutation task that did not settle within its bound."""

    def __init__(self, task: asyncio.Task[None]) -> None:
        super().__init__(
            "Credential mutation did not settle within "
            f"{CREDENTIAL_MUTATION_SETTLEMENT_TIMEOUT_SECONDS:g} seconds"
        )
        self.task = task


def _retire_idle_client(user_id: str) -> bool:
    """Clear search state and report whether retirement completed without waiting."""
    _clear_user_search_fallback(user_id)
    return _try_invalidate_ytmusic(user_id)


def _client_settings(client_id: str, client_secret: str) -> str:
    """Validate the client file size before the backend commits a replacement."""
    settings = json.dumps(
        {"client_id": client_id, "client_secret": client_secret}, ensure_ascii=False
    )
    credential_bytes(settings)
    return settings


def _write_credential_files(
    user_id: str,
    oauth_json: str,
    client_id: str | None,
    client_secret: str | None,
) -> None:
    """Write one complete credential replacement from a worker thread."""
    DATA_PATH.mkdir(parents=True, exist_ok=True)
    token_path = _oauth_file(user_id)
    client_path = _client_creds_file(user_id)
    with credential_change(token_path):
        if not client_id or not client_secret:
            _write_private_file(token_path, oauth_json)
            return
        settings = _client_settings(client_id, client_secret)
        rollback = token_rollback(token_path)
        _write_private_file(token_path, oauth_json)
        try:
            _write_private_file(client_path, settings)
        except Exception:
            rollback()
            raise


def _clear_credential_files(user_id: str) -> None:
    """Remove both credential files from one worker thread."""
    token_path = _oauth_file(user_id)
    client_path = _client_creds_file(user_id)
    with credential_change(token_path):
        _unlink_if_exists(token_path)
        _unlink_if_exists(client_path)


async def _await_credential_filesystem_mutation(
    mutation: Callable[..., None],
    *args: Any,
    generation: int,
) -> None:
    """Retain a filesystem mutation task until it settles through cancellation."""
    task = asyncio.create_task(asyncio.to_thread(mutation, *args))
    _retain_credential_mutation_task(task, generation)
    await _await_retained_task(task, "Credential filesystem mutation failed during cancellation")


def _consume_retained_credential_mutation_task(task: asyncio.Task[None]) -> None:
    """Release and observe one retained task after late settlement."""
    _retained_credential_mutation_tasks.discard(task)
    generation = _retained_credential_mutation_contexts.pop(task, None)
    settled_late = task in _late_credential_mutation_tasks
    _late_credential_mutation_tasks.discard(task)
    if task.cancelled():
        return
    error = task.exception()
    if not settled_late or generation is None:
        return
    if error is None:
        log.debug(
            "Credential filesystem mutation generation %d settled after timeout",
            generation,
        )
        return
    log.warning(
        "Credential filesystem mutation generation %d failed after timeout: %s",
        generation,
        private_exception(error),
    )


def _retain_credential_mutation_task(
    task: asyncio.Task[None], generation: int | None = None
) -> None:
    """Keep one mutation task alive and guarantee exception retrieval."""
    _retained_credential_mutation_tasks.add(task)
    if generation is not None:
        _retained_credential_mutation_contexts[task] = generation
    task.add_done_callback(_consume_retained_credential_mutation_task)


def _retained_task_settlement_timeout(
    task: asyncio.Task[None],
) -> _CredentialMutationSettlementTimeout:
    """Mark one retained task as abandoned before reporting its deadline."""
    _late_credential_mutation_tasks.add(task)
    return _CredentialMutationSettlementTimeout(task)


async def _wait_for_retained_task(
    task: asyncio.Task[None],
) -> asyncio.CancelledError | None:
    """Wait through bounded cancellation until settlement or the deadline."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + CREDENTIAL_MUTATION_SETTLEMENT_TIMEOUT_SECONDS
    cancellation: asyncio.CancelledError | None = None
    for _ in range(_CREDENTIAL_MUTATION_CANCELLATION_LIMIT):
        if task.done():
            break
        remaining = deadline - loop.time()
        if remaining <= 0:
            raise _retained_task_settlement_timeout(task)
        try:
            completed, _pending = await asyncio.wait((task,), timeout=remaining)
        except asyncio.CancelledError as error:
            if cancellation is None:
                cancellation = error
        else:
            if task not in completed:
                raise _retained_task_settlement_timeout(task)
            break
    if not task.done():
        raise _retained_task_settlement_timeout(task)
    return cancellation


async def _await_retained_task(task: asyncio.Task[None], cancellation_failure: str) -> None:
    """Supervise one pre-retained request task through cancellation."""
    cancellation = await _wait_for_retained_task(task)
    try:
        task.result()
    except Exception as error:
        if cancellation is None:
            raise
        log.error("%s: %s", cancellation_failure, private_exception(error))
    if cancellation is not None:
        raise cancellation


def _settle_abandoned_mutation_after_task(
    task: asyncio.Task[None], user_id: str, token: int
) -> None:
    """Run the full credential finalizer after an indeterminate worker settles."""

    def finalize_completed_mutation(_completed_task: asyncio.Task[None]) -> None:
        finalizer = asyncio.create_task(_finalize_credential_mutation(user_id, token))
        _retain_credential_mutation_task(finalizer)

    task.add_done_callback(finalize_completed_mutation)


async def _finalize_credential_mutation(user_id: str, token: int) -> None:
    """Invalidate all credential caches and finish one mutation fence."""
    from ytmusic_library import finish_library_credential_mutation

    try:
        if not _retire_idle_client(user_id):
            await asyncio.to_thread(_invalidate_ytmusic, user_id)
    finally:
        await finish_library_credential_mutation(user_id, token)


@asynccontextmanager
async def _credential_mutation(user_id: str) -> AsyncIterator[int]:
    """Fence a credential mutation and sweep all old in-memory state."""
    from ytmusic_library import begin_library_credential_mutation

    token = await begin_library_credential_mutation(user_id)
    indeterminate = False
    try:
        if not _retire_idle_client(user_id):
            await _await_credential_filesystem_mutation(
                _invalidate_ytmusic, user_id, generation=token
            )
        yield token
    except _CredentialMutationSettlementTimeout as error:
        indeterminate = True
        _settle_abandoned_mutation_after_task(error.task, user_id, token)
        raise _sanitized_http_error(
            "Credential filesystem mutation",
            error,
            503,
            _CREDENTIAL_MUTATION_ERROR_DETAIL,
            class_only=True,
        ) from error
    finally:
        if indeterminate:
            if not _retire_idle_client(user_id):
                log.debug("Active credential writer will retire in the final sweep")
        else:
            finalizer = asyncio.create_task(_finalize_credential_mutation(user_id, token))
            _retain_credential_mutation_task(finalizer)
            try:
                await _await_retained_task(
                    finalizer,
                    "Credential mutation final sweep failed during cancellation",
                )
            except _CredentialMutationSettlementTimeout as error:
                raise _sanitized_http_error(
                    "Credential mutation final sweep",
                    error,
                    503,
                    _CREDENTIAL_MUTATION_ERROR_DETAIL,
                    class_only=True,
                ) from error


@app.get("/auth/status")
async def auth_status(user_id: str = Query(...)) -> JsonObject:
    """Check if a specific user has valid OAuth credentials."""
    oauth_path = _oauth_file(user_id)

    if not oauth_path.exists():
        return {"authenticated": False, "reason": "No OAuth credentials found"}

    try:
        _get_ytmusic(user_id)
        return {"authenticated": True}
    except Exception as exc:
        # The client already logged the cause before mapping it to a 401.
        if not isinstance(exc, HTTPException) or exc.status_code != 401:
            log_credential_failure(log, user_id, exc)
        return {
            "authenticated": False,
            "reason": "Stored credentials failed to load",
        }


@app.post("/auth/restore")
async def auth_restore(req: Request, user_id: str = Query(...)) -> JsonObject:
    """
    Restore OAuth credentials for a user from the backend database.
    The backend sends the decrypted OAuth JSON which is written as
    the user's credential file so that ytmusicapi can use it.
    Optionally accepts client_id/client_secret for OAuthCredentials.
    """
    body = await req.json()
    oauth_json = body.get("oauth_json")
    if not oauth_json:
        raise HTTPException(status_code=400, detail="oauth_json is required")

    try:
        json.loads(oauth_json)
    except json.JSONDecodeError:
        raise HTTPException(status_code=400, detail="Invalid JSON in oauth_json")

    client_id = body.get("client_id")
    client_secret = body.get("client_secret")
    async with _credential_mutation(user_id) as generation:
        await _await_credential_filesystem_mutation(
            _write_credential_files,
            user_id,
            oauth_json,
            client_id,
            client_secret,
            generation=generation,
        )

    log.info("OAuth credentials restored")
    return {"status": "ok", "message": "OAuth credentials restored"}


@app.post("/auth/clear")
async def auth_clear(user_id: str = Query(...)) -> JsonObject:
    """Remove stored OAuth credentials for a specific user."""
    async with _credential_mutation(user_id) as generation:
        await _await_credential_filesystem_mutation(
            _clear_credential_files,
            user_id,
            generation=generation,
        )

    log.info("OAuth credentials cleared")
    return {"status": "ok", "message": "OAuth credentials removed"}


@app.post("/auth/device-code")
async def auth_device_code(req: DeviceCodeRequest) -> JsonObject:
    """
    Initiate the Google OAuth device code flow.
    Returns a user_code and verification_url for the user to visit.
    """
    try:
        oauth_creds = OAuthCredentials(
            client_id=req.client_id,
            client_secret=req.client_secret,
        )
        code = await asyncio.to_thread(oauth_creds.get_code)
        log.info("Device code flow initiated")
        return {
            "device_code": code["device_code"],
            "user_code": code["user_code"],
            "verification_url": code["verification_url"],
            "expires_in": code.get("expires_in", 1800),
            "interval": code.get("interval", 5),
        }
    except Exception as e:
        raise _sanitized_http_error(
            "Device code initiation",
            e,
            500,
            "Failed to initiate device code flow",
            class_only=True,
        ) from e


_POLL_DELAYS = ("authorization_pending", "slow_down")
_POLL_ERRORS = {
    "invalid_grant": "The sign-in code has expired or was already used. Please start over.",
    "expired_token": "The sign-in code has expired. Please start over.",
    "access_denied": "Access was denied. Please try again and click 'Allow' on the Google page.",
    "invalid_client": "OAuth client credentials are invalid. Please ask your admin to check the Client ID and Secret.",
}


def _poll_error(code: object) -> JsonObject:
    """Only return known delay reasons and fixed messages."""
    if isinstance(code, str) and code in _POLL_DELAYS:
        return {"status": "pending", "error": code}
    log.warning("Device code poll rejected")
    message = _POLL_ERRORS.get(code) if isinstance(code, str) else None
    return {"status": "error", "error": message or "Authorization failed. Please try again."}


def _poll_exception(error: Exception) -> JsonObject:
    """The SDK can also report OAuth errors through its exception message."""
    text = str(error).lower()
    for code in (*_POLL_DELAYS, *_POLL_ERRORS):
        if code in text:
            log.warning("Device code poll: %s", private_exception(error))
            return _poll_error(code)
    raise _sanitized_http_error(
        "Device code poll", error, 500, "Failed to poll device code", class_only=True
    ) from error


async def _save_device_credentials(
    user_id: str, req: DeviceCodePollRequest, token_json: str
) -> JsonObject:
    """Install device credentials without retaining the provider reply in diagnostics."""
    async with _credential_mutation(user_id) as generation:
        await _await_credential_filesystem_mutation(
            _write_credential_files,
            user_id,
            token_json,
            req.client_id,
            req.client_secret,
            generation=generation,
        )
    log.info("Device code flow completed")
    return {"status": "success", "oauth_json": token_json}


@app.post("/auth/device-code/exchange")
async def auth_device_code_exchange(req: DeviceCodePollRequest) -> JsonObject:
    """Exchange an internal grant without publishing it to any listener session."""
    try:
        oauth_creds = OAuthCredentials(
            client_id=req.client_id,
            client_secret=req.client_secret,
        )
        token: object = await asyncio.to_thread(oauth_creds.token_from_code, req.device_code)
    except HTTPException:
        raise
    except Exception as error:
        return _poll_exception(error)

    if isinstance(token, dict) and "error" in token:
        return _poll_error(token["error"])
    # RFC 6749 section 5.1 requires an access token on a successful exchange.
    if not isinstance(token, dict):
        return _poll_error(None)
    access = token.get("access_token")
    if not isinstance(access, str) or not access.strip():
        return _poll_error(None)
    try:
        token_json = json.dumps(token, indent=True, allow_nan=False, ensure_ascii=False)
        credential_bytes(token_json)
        _client_settings(req.client_id, req.client_secret)
    except (HTTPException, ValueError, TypeError, OverflowError):
        return _poll_error(None)
    return {"status": "success", "oauth_json": token_json}


@app.post("/auth/device-code/poll")
async def auth_device_code_poll(
    req: DeviceCodePollRequest, user_id: str = Query(...)
) -> JsonObject:
    """Support API processes that install a grant as part of the poll."""
    result = await auth_device_code_exchange(req)
    if result["status"] != "success":
        return result
    try:
        return await _save_device_credentials(user_id, req, result["oauth_json"])
    except HTTPException as error:
        if error.status_code != 409:
            raise
        return _poll_error(None)
    except Exception as error:
        # The provider has completed this exchange. Replaying the code cannot repair it.
        log.error("Device credentials could not be stored: %s", private_exception(error))
        return _poll_error(None)
