"""Confine YouTube Music credential I/O and fence SDK refresh writes."""

from __future__ import annotations

import json
import os
import stat
import tempfile
import threading
import time
from collections.abc import Callable, Iterator
from concurrent.futures import Future
from contextlib import AbstractContextManager, contextmanager, suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal
from weakref import WeakValueDictionary

import requests
from fastapi import HTTPException
from ytmusicapi import OAuthCredentials
from ytmusicapi.auth.oauth.models import BaseTokenDict

from services.common.sidecar_runtime_utils import validate_user_id

# Match the backend JSON ingress limit in backend/src/index.ts.
_LIMIT = 1_048_576
_registry = threading.Lock()
_locks: WeakValueDictionary[Path, threading.RLock] = WeakValueDictionary()
_changing: set[Path] = set()


def _commit(path: Path) -> threading.RLock:
    """Share a lock only while this path has active readers or writers."""
    with _registry:
        lock = _locks.get(path)
        if lock is None:
            lock = _locks[path] = threading.RLock()
        return lock


def _conflict() -> HTTPException:
    return HTTPException(status_code=409, detail="Credential file unavailable or changed")


@contextmanager
def credential_change(token_path: Path) -> Iterator[None]:
    """Keep reads and refreshes away from a partial two-file operation."""
    with _commit(token_path), _registry:
        if token_path in _changing:
            raise _conflict()
        _changing.add(token_path)
    try:
        yield
    finally:
        with _registry:
            _changing.discard(token_path)


def _check_file(info: os.stat_result) -> None:
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise _conflict()


def _contained(root: Path, path: Path) -> Path:
    """Check the normalized direct child before any access to the file."""
    # Resolve only the trusted directory. Even a read of a listener-controlled
    # symlink target can traverse outside the volume during validation.
    normalized = os.path.normpath(path)
    if not normalized.startswith(os.path.join(root, "")):
        raise _conflict()
    child = Path(normalized)
    if child != path or child.parent != root:
        raise _conflict()
    try:
        # An initial restore creates the file by atomic replacement.
        with suppress(FileNotFoundError):
            _check_file(child.lstat())
        return child
    except OSError:
        raise _conflict() from None


def credential_path(root: Path, prefix: Literal["oauth", "client_creds"], user_id: str) -> Path:
    """Build a single fixed-format filename from an allowlisted account token."""
    if prefix not in ("oauth", "client_creds"):
        raise HTTPException(status_code=400, detail="Invalid credential type")
    user = validate_user_id(user_id)
    filename = f"{prefix}_{user}.json"
    leaf = os.path.basename(filename)
    # Reject an alias instead of stripping components and opening another account.
    if leaf != filename:
        raise _conflict()
    directory = root.resolve()
    return _contained(directory, directory / leaf)


@dataclass(frozen=True, slots=True)
class FileVersion:
    """Identify the exact regular file used for a credential without retaining its contents."""

    device: int
    inode: int
    changed: int
    modified: int
    size: int

    @classmethod
    def from_stat(cls, info: os.stat_result) -> FileVersion:
        """Include nanosecond timestamps when comparing two views of the file."""
        _check_file(info)
        return cls(info.st_dev, info.st_ino, info.st_ctime_ns, info.st_mtime_ns, info.st_size)


@dataclass(frozen=True, slots=True, repr=False)
class CredentialFile:
    """Capture both the JSON object and the exact file version that supplied it."""

    path: Path
    data: dict[str, Any]
    version: FileVersion

    def require_current(self) -> None:
        """Reject removal, replacement, in-place edits and new aliases."""
        with _registry:
            if self.path in _changing:
                raise _conflict()
        try:
            current = self.path.lstat()
        except OSError:
            raise _conflict() from None
        if FileVersion.from_stat(current) != self.version:
            raise _conflict()


def _read_file(path: Path) -> tuple[bytes, FileVersion]:
    """Never follow a substituted link or block on a stream during open."""
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(path, flags), "rb") as handle:
        version = FileVersion.from_stat(os.fstat(handle.fileno()))
        raw = handle.read(_LIMIT + 1)
    if len(raw) > _LIMIT:
        raise _conflict()
    return raw, version


def read_credentials(path: Path) -> CredentialFile:
    """Parse one bounded private file and capture the original file identity."""
    raw, version = _read_file(path)
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise _conflict()
    return CredentialFile(path, data, version)


def credential_bytes(content: str) -> bytes:
    """Validate the encoded size before replacing either credential."""
    raw = content.encode("utf-8")
    if len(raw) > _LIMIT:
        raise _conflict()
    return raw


def _replace(path: Path, raw: bytes) -> FileVersion:
    """Stage in the same directory. A failed write leaves the original intact."""
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        staging = Path(handle.name)
        try:
            handle.write(raw)
            handle.flush()
            _contained(path.parent, path)
            os.replace(staging, path)
            return FileVersion.from_stat(os.fstat(handle.fileno()))
        finally:
            staging.unlink(missing_ok=True)


def write_credentials(path: Path, content: str) -> None:
    """Replace one credential file with an owner-only file."""
    with _commit(path):
        _replace(path, credential_bytes(content))


def token_rollback(path: Path) -> Callable[[], None]:
    """Capture the old token for recovery if installing client settings fails."""
    try:
        previous, _ = _read_file(path)
    except FileNotFoundError:
        previous = None

    def restore() -> None:
        with _commit(path):
            if previous is None:
                path.unlink(missing_ok=True)
            else:
                _replace(path, previous)

    return restore


def remove_credentials(path: Path) -> None:
    """Remove a single entry without following a symlink or racing a refresh."""
    with _commit(path):
        path.unlink(missing_ok=True)


class StoredOAuth(OAuthCredentials):
    """Keep SDK renewal without handing the SDK a path it can reopen after logout."""

    def __init__(
        self,
        token: CredentialFile,
        client: CredentialFile,
        session: requests.Session,
        timeout: float,
        active_session: Callable[[], AbstractContextManager[None]],
    ) -> None:
        super().__init__(
            client_id=client.data["client_id"],
            client_secret=client.data["client_secret"],
            session=session,
        )
        self._token_file = token
        self._client_file = client
        self._timeout = timeout
        self._active_session = active_session
        self._pending: Future[BaseTokenDict] | None = None
        self._guard = threading.Lock()

    def __repr__(self) -> str:
        return "StoredOAuth()"

    def refresh_token(self, refresh_token: str) -> BaseTokenDict:
        """Coalesce simultaneous SDK calls without blocking another listener."""
        with self._guard:
            pending = self._pending
            leader = pending is None
            if pending is None:
                pending = self._pending = Future()
        if not leader:
            return pending.result(timeout=self._timeout)
        try:
            fresh = self._renew(refresh_token)
            pending.set_result(fresh)
            return fresh
        except BaseException as error:
            pending.set_exception(error)
            raise
        finally:
            with self._guard:
                self._pending = None

    def _renew(self, refresh_token: str) -> BaseTokenDict:
        """Persist a renewal only while both originals still belong to this client."""
        original = self._token_file
        with self._active_session():
            original.require_current()
            self._client_file.require_current()
        fresh = super().refresh_token(refresh_token)
        access = fresh.get("access_token")
        seconds = fresh.get("expires_in")
        if not isinstance(access, str) or not access.strip():
            raise _conflict()
        if not isinstance(seconds, int) or isinstance(seconds, bool) or seconds <= 0:
            raise _conflict()
        data = {**original.data, **fresh, "expires_at": int(time.time()) + seconds}
        content = json.dumps(data, allow_nan=False)
        with self._active_session(), _commit(original.path):
            original.require_current()
            self._client_file.require_current()
            version = _replace(original.path, credential_bytes(content))
            self._token_file = CredentialFile(original.path, data, version)
        return fresh
