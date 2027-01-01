"""Publish finished downloads into a music library without replacing its files.

The library can be on NFS, SMB or a FUSE union, and other programs write to it.
A check before the install is therefore never enough: the install itself must fail
when the path is taken. Nothing here writes to or removes a path that it did not
create itself.
"""

from __future__ import annotations

import ctypes
import errno
import logging
import os
import shutil
import stat
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Generic, Literal
from uuid import uuid4

from .download_identity import Identity, build_identity_candidates, resolve_identity_path
from .download_paths import require_contained_download_path

ExistingFile = Literal["same_track", "other_file"]

NO_SAFE_PUBLISH = "no_safe_publish"

_PUBLISH_ATTEMPTS = 5
_AT_FDCWD = -100
_RENAME_NOREPLACE = 1
# How filesystems say that an operation does not exist or cannot cross to the target.
# 524 is ENOTSUPP, which the Linux NFS client passes on without a public name.
_RENAME_UNSUPPORTED = frozenset({errno.EINVAL, errno.ENOSYS, errno.EOPNOTSUPP, errno.EXDEV, 524})
_LINK_UNSUPPORTED = _RENAME_UNSUPPORTED | {errno.EPERM, errno.EMLINK}


class NoSafePublishError(Exception):
    """The filesystem cannot add a file without a risk of replacing another one."""

    def __init__(self) -> None:
        super().__init__(
            "The music library filesystem supports neither hard links nor no-replace "
            "renames; the download was discarded"
        )


@contextmanager
def staging_directory(parent: Path, logger: logging.Logger) -> Iterator[Path]:
    """Yield a private directory on the library filesystem and remove it afterwards.

    The library scanner skips dot directories, so it never sees unfinished audio.
    Missing parent folders are created, and removed again when the download fails.
    """
    created = _create_missing_directories(parent)
    try:
        with _private_directory(parent, logger) as staging:
            yield staging
    except BaseException:
        _remove_empty_directories(created)
        raise


def _create_missing_directories(directory: Path) -> list[Path]:
    """Create a folder with its parents and return the ones made here, outermost first."""
    missing = [path for path in (directory, *directory.parents) if not path.exists()]
    created: list[Path] = []
    for path in reversed(missing):
        try:
            path.mkdir()
        except FileExistsError:
            # Another download made it, so it is not ours to remove.
            continue
        except OSError:
            _remove_empty_directories(created)
            raise
        created.append(path)
    return created


def _remove_empty_directories(created: list[Path]) -> None:
    """Remove folders from the innermost outwards, stopping at the first one in use."""
    with suppress(OSError):
        for path in reversed(created):
            path.rmdir()


@contextmanager
def _private_directory(parent: Path, logger: logging.Logger) -> Iterator[Path]:
    """Yield a new directory that only this process may enter, then clean it up."""
    staging = parent / f".soundspan-{uuid4().hex}"
    staging.mkdir(mode=0o700)
    handle = os.open(staging, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if os.listdir(handle):
            raise RuntimeError("The new staging directory is not empty")
    except BaseException:
        os.close(handle)
        raise
    try:
        yield staging
    finally:
        _remove_staging(staging, handle, logger)


def _remove_staging(staging: Path, handle: int, logger: logging.Logger) -> None:
    """Remove staged files through the handle, and the directory only when it is empty."""
    try:
        try:
            _unlink_regular_files(handle)
        finally:
            # SMB refuses to remove a directory that is still open.
            os.close(handle)
        staging.rmdir()
    except OSError as error:
        logger.warning(
            "Left a download staging directory with unexpected contents: %s",
            errno.errorcode.get(error.errno or 0, "unknown error"),
        )


def _unlink_regular_files(handle: int) -> None:
    """Unlink the regular files directly inside an open directory."""
    for name in os.listdir(handle):
        if stat.S_ISREG(os.stat(name, dir_fd=handle, follow_symlinks=False).st_mode):
            os.unlink(name, dir_fd=handle)


def publish_without_replacing(staged: Path, target: Path, *, allow_copy: bool = False) -> None:
    """Give a staged file its library path, or raise FileExistsError when it is taken.

    Raises NoSafePublishError when the filesystem has no atomic way to do this, unless
    ``allow_copy`` accepts a copy that others can see before it is complete. A hard link
    and a copy keep the staged name too, which the caller removes.
    """
    try:
        os.link(staged, target)
    except OSError as link_error:
        # A network client can report an error for a link that worked on the server.
        if _is_same_file(staged, target):
            return
        if isinstance(link_error, FileExistsError):
            raise
        try:
            _publish_by_rename(staged, target, link_error)
        except NoSafePublishError:
            if not allow_copy:
                raise
            _publish_by_copy(staged, target)


def _publish_by_copy(staged: Path, target: Path) -> None:
    """Copy to a name that must be free, and remove the copy when it is incomplete."""
    with staged.open("rb") as source, target.open("xb") as output:
        try:
            shutil.copyfileobj(source, output)
            output.flush()
            os.fsync(output.fileno())
        except BaseException:
            _remove_own_copy(target, os.fstat(output.fileno()))
            raise


def _remove_own_copy(target: Path, created: os.stat_result) -> None:
    """Remove an incomplete copy unless another program put its own file there."""
    with suppress(FileNotFoundError):
        if os.path.samestat(os.lstat(target), created):
            target.unlink()


def _publish_by_rename(staged: Path, target: Path, link_error: OSError) -> None:
    """Publish where hard links failed, separating a missing feature from a fault."""
    try:
        _rename_without_replacing(staged, target)
    except OSError as rename_error:
        if rename_error.errno not in _RENAME_UNSUPPORTED:
            raise
        if link_error.errno not in _LINK_UNSUPPORTED:
            # Links exist here, so this is a storage fault that a retry can pass.
            raise link_error from rename_error
        raise NoSafePublishError from rename_error


def _rename_without_replacing(staged: Path, target: Path) -> None:
    """Rename atomically with the Linux RENAME_NOREPLACE flag, which Python lacks."""
    try:
        renameat2 = ctypes.CDLL(None, use_errno=True).renameat2
    except AttributeError:
        raise OSError(errno.ENOSYS, os.strerror(errno.ENOSYS)) from None
    renameat2.argtypes = (
        ctypes.c_int,
        ctypes.c_char_p,
        ctypes.c_int,
        ctypes.c_char_p,
        ctypes.c_uint,
    )
    renameat2.restype = ctypes.c_int
    if renameat2(_AT_FDCWD, os.fsencode(staged), _AT_FDCWD, os.fsencode(target), _RENAME_NOREPLACE):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def _is_same_file(staged: Path, target: Path) -> bool:
    """Report whether both names refer to one file, treating doubt as different."""
    try:
        return os.path.samestat(os.lstat(staged), os.lstat(target))
    except OSError:
        return False


@dataclass(frozen=True)
class FiledTrack:
    """The library file for a track and, when it was already there, why it was kept."""

    path: Path
    existing_file: ExistingFile | None


@dataclass(frozen=True)
class LibraryTarget(Generic[Identity]):
    """Where one identified track belongs, with one planned path for each codec.

    Give planned paths unresolved. Each lookup resolves them and rejects a path that
    leaves the destination root.
    """

    planned_paths: tuple[Path, ...]
    destination_root: Path
    identity_token: str
    expected_identity: Identity
    read_embedded_id: Callable[[Path], Identity | None]

    def find_existing(self) -> FiledTrack | None:
        """Find this track, or else an unidentified file at a planned path."""
        return next(self.existing_files(), None)

    def candidate_paths(self) -> Iterator[Path]:
        """Yield every path that this track can have, each planned path before its alternatives."""
        for planned_path in self.planned_paths:
            yield from build_identity_candidates(planned_path, self.identity_token)

    def existing_files(self) -> Iterator[FiledTrack]:
        """Yield each file of this track, then the unidentified files at planned paths."""
        unidentified: list[Path] = []
        for candidate in self.candidate_paths():
            path = require_contained_download_path(candidate, self.destination_root)
            if not path.is_file():
                continue
            embedded_id = self.read_embedded_id(path)
            if embedded_id == self.expected_identity:
                yield FiledTrack(path, "same_track")
            elif embedded_id is None and candidate in self.planned_paths:
                unidentified.append(path)
        for path in unidentified:
            yield FiledTrack(path, "other_file")

    def publish(
        self,
        staged: Path,
        before_install: Callable[[], None] = lambda: None,
        *,
        allow_copy: bool = False,
    ) -> FiledTrack:
        """File a tagged download, or keep a library file that appeared meanwhile.

        ``before_install`` runs after each blocking lookup and can raise to stop the install.
        ``allow_copy`` is explained at ``publish_without_replacing``.
        """
        planned_path = self._planned_path_for(staged)
        for _ in range(_PUBLISH_ATTEMPTS):
            existing = self.find_existing()
            before_install()
            if existing is not None:
                return existing
            path = resolve_identity_path(
                planned_path,
                self.destination_root,
                self.identity_token,
                self.expected_identity,
                self.read_embedded_id,
            )
            before_install()
            try:
                publish_without_replacing(staged, path, allow_copy=allow_copy)
            except FileExistsError:
                continue
            return FiledTrack(path, None)
        raise RuntimeError("The planned library path keeps changing")

    def _planned_path_for(self, staged: Path) -> Path:
        """Return the planned path with the codec of a staged file."""
        for planned_path in self.planned_paths:
            if planned_path.suffix == staged.suffix:
                return planned_path
        raise ValueError("The download has a codec without a planned library path")
