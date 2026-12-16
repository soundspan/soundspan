"""Bound TIDAL provider calls and keep private provider errors out of the SDK log."""

import asyncio
import threading
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from time import monotonic
from typing import Any

import httpx
from requests.exceptions import ConnectionError as RequestConnectionError
from requests.exceptions import Timeout as RequestTimeout
from tiddl.core.api import ApiError
from tiddl.core.auth.client import AuthClient
from urllib3.exceptions import ReadTimeoutError

# Individual requests without an enclosing operation use the backend client budget.
_DEFAULT_TIMEOUT_SECONDS = 30.0
_SCOPE = "r_usr+w_usr+w_sub"


@dataclass(slots=True)
class _Budget:
    deadline: float
    superseded: threading.Event | None = None
    retired: threading.Event = field(default_factory=threading.Event)


_current: ContextVar[_Budget | None] = ContextVar("tidal_budget", default=None)


def remaining_time(default: float = _DEFAULT_TIMEOUT_SECONDS) -> float:
    """Supply a socket timeout or stop an SDK retry after its caller exits."""
    budget = _current.get()
    if budget is None:
        return default
    left = budget.deadline - monotonic()
    if budget.retired.is_set() or left <= 0 or (budget.superseded and budget.superseded.is_set()):
        raise TimeoutError("TIDAL request timed out")
    return min(left, default)


@asynccontextmanager
async def provider_budget(
    seconds: float, *, superseded: threading.Event | None = None
) -> AsyncIterator[None]:
    """Propagate the shorter deadline to worker threads and retire it on cancellation."""
    parent = _current.get()
    if parent is not None:
        seconds = remaining_time(seconds)
        superseded = superseded or parent.superseded
    budget = _Budget(monotonic() + seconds, superseded)
    token = _current.set(budget)
    try:
        async with asyncio.timeout(seconds):
            yield
    finally:
        budget.retired.set()
        _current.reset(token)


def expired_token(status: object, sub_status: object, message: str) -> bool:
    """Recognize the same expiry signals before or after error redaction."""
    return status == 401 and (
        str(sub_status) == "11003" or "token has expired" in message or "expired on time" in message
    )


def _reject_provider_error(status: int, data: object) -> None:
    """Retain the HTTP status and retry signal without forwarding provider text."""
    body = data if isinstance(data, dict) else {}
    message = body.get("userMessage")
    expired = expired_token(
        status, body.get("subStatus"), message.lower() if isinstance(message, str) else ""
    )
    raise ApiError(status, "11003" if expired else "0", "TIDAL request failed")


def send_with_timeout(
    send: Callable[..., Any], method: str, url: str, default: float, options: dict[str, Any]
) -> Any:
    """Translate a socket timeout from either SDK without rejecting a credential."""
    options["timeout"] = remaining_time(default)
    try:
        return send(method, url, **options)
    except RequestTimeout:
        raise TimeoutError("TIDAL request timed out") from None
    except RequestConnectionError as error:
        # Requests iter_content wraps urllib3's read timeout in ConnectionError.
        if not error.args or not isinstance(error.args[0], ReadTimeoutError):
            raise
        raise TimeoutError("TIDAL request timed out") from None


def primary_request(send: Callable[..., Any], method: str, url: str, **kwargs: Any) -> Any:
    """Apply a timeout to every SDK attempt, including internal JSON retries."""
    response = send_with_timeout(send, method, url, _DEFAULT_TIMEOUT_SECONDS, kwargs)
    if response.status_code != 200:
        # tiddl logs the full provider payload before raising ApiError. Classify
        # failures first, leaving its bounded malformed-JSON retry intact.
        try:
            data = response.json()
        except ValueError:
            data = None
        _reject_provider_error(response.status_code, data)
    return response


class DevicePollError(Exception):
    """Carry only the two retry signals defined by RFC 8628 section 3.5."""

    def __init__(self, code: str) -> None:
        self.pending = code in ("authorization_pending", "slow_down")
        self.code = code if self.pending else "authorization_failed"
        super().__init__(self.code)


def _grant(fields: dict[str, str], *, poll: bool = False) -> dict[str, Any]:
    """Use tiddl's configured client identity and an HTTPX form with a timeout."""
    client = AuthClient()
    data = {"client_id": client.client_id, "scope": _SCOPE, **fields}
    endpoint = "token" if fields else "device_authorization"
    auth = (client.client_id, client.client_secret) if fields else None
    try:
        response = httpx.post(
            f"{client.auth_url}/{endpoint}",
            data=data,
            auth=auth,
            timeout=remaining_time(),
            follow_redirects=False,
        )
    except httpx.TimeoutException:
        raise TimeoutError("TIDAL authorization timed out") from None
    if poll and response.is_client_error:
        rejection = response.json()
        if (
            isinstance(rejection, dict)
            and isinstance(rejection.get("error"), str)
            and rejection["error"].strip()
        ):
            raise DevicePollError(rejection["error"])
    response.raise_for_status()
    reply = response.json()
    if not isinstance(reply, dict):
        raise ValueError("Invalid TIDAL authorization reply")
    return reply


class OAuthTransport:
    """Provide tiddl AuthAPI with the three grants used by the sidecar."""

    def get_device_auth(self) -> dict[str, Any]:
        """Request a device code."""
        return _grant({})

    def get_auth(self, device_code: str) -> dict[str, Any]:
        """Exchange the approved device code without retrying a consumed grant."""
        return _grant(
            {
                "device_code": device_code,
                "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
            },
            poll=True,
        )

    def refresh_token(self, refresh_token: str) -> dict[str, Any]:
        """Renew the saved connection once."""
        return _grant({"refresh_token": refresh_token, "grant_type": "refresh_token"})
