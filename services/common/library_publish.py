"""Publish finished downloads into a music library without replacing its files.

The library can be on NFS, SMB or a FUSE union, and other programs write to it.
A check before the install is therefore never enough: the install itself must fail
when the path is taken.
"""

from __future__ import annotations

import logging
import os
import shutil
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Generic, Literal
from uuid import uuid4

from .download_identity import Identity, build_identity_candidates, resolve_identity_path
from .download_paths import require_contained_download_path

ExistingFile = Literal["same_track", "other_file"]

_PUBLISH_ATTEMPTS = 5


@contextmanager
def staging_directory(parent: Path, logger: logging.Logger) -> Iterator[Path]:
    """Yield a private directory on the library filesystem and remove it afterwards.

    The library scanner skips dot directories, so it never sees unfinished audio.
    """
    staging = parent / f".soundspan-{uuid4().hex}"
    staging.mkdir()
    try:
        yield staging
    finally:
        shutil.rmtree(staging, ignore_errors=True)
        if staging.exists():
            logger.warning("Could not remove a download staging directory")


def publish_without_replacing(staged: Path, target: Path) -> None:
    """Move a staged file to a free path, or raise FileExistsError when it is taken."""
    try:
        os.link(staged, target)
    except FileExistsError:
        # An NFS client can resend a link that worked and then report EEXIST.
        if not _is_same_file(staged, target):
            raise
    except OSError:
        # Shares report missing hard links with many error codes. A real fault, such as
        # a full or read-only disk, fails again in the copy with its own error.
        _copy_to_new_file(staged, target)
    # The file is published. The staging directory removes a name that stays behind.
    with suppress(OSError):
        staged.unlink()


def _is_same_file(staged: Path, target: Path) -> bool:
    """Report whether both names refer to one file, treating doubt as different."""
    try:
        return os.path.samestat(os.lstat(staged), os.lstat(target))
    except OSError:
        return False


def _copy_to_new_file(staged: Path, target: Path) -> None:
    """Copy into a file that this call creates; the path is visible while it fills."""
    created: os.stat_result | None = None
    try:
        with staged.open("rb") as source, target.open("xb") as published:
            created = os.fstat(published.fileno())
            shutil.copyfileobj(source, published)
            published.flush()
            os.fsync(published.fileno())
    except Exception:
        if created is not None:
            _remove_partial_copy(target, created)
        raise


def _remove_partial_copy(target: Path, created: os.stat_result) -> None:
    """Remove a failed copy only while the path still names the file created here."""
    try:
        if os.path.samestat(os.lstat(target), created):
            target.unlink()
    except OSError:
        # The copy failure is the error to report. An unremovable partial file stays.
        return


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
        unidentified: Path | None = None
        for planned_path in self.planned_paths:
            candidates = build_identity_candidates(planned_path, self.identity_token)
            for index, candidate in enumerate(candidates):
                path = require_contained_download_path(candidate, self.destination_root)
                if not path.is_file():
                    continue
                embedded_id = self.read_embedded_id(path)
                if embedded_id == self.expected_identity:
                    return FiledTrack(path, "same_track")
                if embedded_id is None and index == 0 and unidentified is None:
                    unidentified = path
        return FiledTrack(unidentified, "other_file") if unidentified is not None else None

    def publish(
        self, staged: Path, before_install: Callable[[], None] = lambda: None
    ) -> FiledTrack:
        """File a tagged download, or keep a library file that appeared meanwhile.

        ``before_install`` runs after the last lookup and can raise to stop the install.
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
            try:
                publish_without_replacing(staged, path)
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
