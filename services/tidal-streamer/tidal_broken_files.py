"""Recognize library files that do not play, and move them out of the way.

Nothing here deletes audio. A broken file goes to the hidden folder that the backend
also uses for replaced files, where the library scanner does not look.
"""

from __future__ import annotations

import logging
import os
from collections.abc import Iterator, Sequence
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from pathlib import Path
from uuid import uuid4

from services.common.audio_completeness import (
    IncompleteAudioError,
    UncheckedAudioError,
    require_complete_audio,
)
from services.common.library_publish import (
    FiledTrack,
    LibraryTarget,
    publish_without_replacing,
)
from services.common.logging_utils import exception_diagnostics

REPLACED_FILES_FOLDER = ".soundspan-replaced"
log = logging.getLogger("tidal-streamer")


@dataclass(frozen=True)
class BrokenFile:
    """A library file that does not play, with its state from before the check."""

    filed: FiledTrack
    expected_seconds: int | None
    size: int
    modified_ns: int


def is_broken(filed: FiledTrack, expected_seconds: int | None) -> bool:
    """Report whether a library file certainly fails the check that new files pass.

    A file without the track's identity can be another edit, so its length proves nothing.
    """
    known_seconds = expected_seconds if filed.existing_file == "same_track" else None
    try:
        require_complete_audio(filed.path, known_seconds)
    except UncheckedAudioError as error:
        log.warning("Keeping a library file that could not be checked: %s", error)
        return False
    except IncompleteAudioError:
        return True
    return False


def split_existing(
    target: LibraryTarget[int], expected_seconds: int | None
) -> tuple[FiledTrack | None, list[BrokenFile]]:
    """Return the first file that plays, or else every file that a new one can replace."""
    own_paths = frozenset(target.candidate_paths())
    broken: list[BrokenFile] = []
    for filed in target.existing_files():
        state = filed.path.stat()
        if not is_broken(filed, expected_seconds):
            return filed, []
        # A link leads to a file that has its own place in the library, so it stays.
        if filed.path in own_paths:
            broken.append(BrokenFile(filed, expected_seconds, state.st_size, state.st_mtime_ns))
    return None, broken


@contextmanager
def making_room(target: LibraryTarget[int], broken: Sequence[BrokenFile]) -> Iterator[None]:
    """Set broken files aside for a new one, and bring them back when it is not published."""
    moved: list[tuple[Path, Path]] = []
    try:
        for item in broken:
            kept = _set_aside(item, target)
            if kept is not None:
                moved.append((kept, item.filed.path))
        yield
    except BaseException:
        for kept, path in moved:
            _restore(kept, path)
        raise


def _set_aside(broken: BrokenFile, target: LibraryTarget[int]) -> Path | None:
    """Move a broken file to the replaced files, unless its path holds another file by now."""
    path = broken.filed.path
    if not _is_unchanged(broken, path):
        return None
    # A scan skips dot folders, and nobody else knows this name. The check after the move
    # therefore sees exactly the file that was taken.
    private = path.with_name(f".soundspan-{uuid4().hex}")
    private.mkdir(mode=0o700)
    claimed = private / path.name
    try:
        path.rename(claimed)
        if not _is_still_broken(broken, claimed, target):
            _put_back(claimed, path)
            return None
        kept = _move_to_kept_files(claimed, path, target.destination_root)
    except BaseException as error:
        if os.path.lexists(claimed):
            _put_back(claimed, path)
        elif isinstance(error, FileNotFoundError):
            # Somebody else moved the file first.
            return None
        raise
    finally:
        # It stays when it still holds a file that could not go back.
        with suppress(OSError):
            private.rmdir()
    log.warning(
        "Moved a broken library file for track_id=%s to %s",
        target.expected_identity,
        kept.relative_to(target.destination_root),
    )
    return kept


def _is_still_broken(broken: BrokenFile, claimed: Path, target: LibraryTarget[int]) -> bool:
    """Confirm that a claimed file is the inspected one, in the library, and does not play."""
    if not _is_unchanged(broken, claimed):
        return False
    identity = target.read_embedded_id(claimed)
    if identity is None:
        return is_broken(FiledTrack(claimed, "other_file"), None)
    if identity != target.expected_identity:
        return False
    return is_broken(FiledTrack(claimed, "same_track"), broken.expected_seconds)


def _is_unchanged(broken: BrokenFile, path: Path) -> bool:
    """Report whether a path still holds the inspected file, as far as its state tells."""
    try:
        state = path.lstat()
    except FileNotFoundError:
        return False
    same_state = (state.st_size, state.st_mtime_ns) == (broken.size, broken.modified_ns)
    return same_state and not _is_behind_link(path)


def _is_behind_link(path: Path) -> bool:
    """Report whether a file or one of its folders is a link, which can leave the library."""
    return path.resolve() != path


def _restore(kept: Path, path: Path) -> None:
    """Bring a file back from the replaced files, unless one of the folders is a link by now."""
    if _is_behind_link(path) or _is_behind_link(kept):
        log.error("A library file stays at %s, because a folder is a link now", kept)
        return
    with suppress(Exception):
        _put_back(kept, path)


def _put_back(source: Path, path: Path) -> None:
    """Give a file its name back. When that fails, log where the file is and raise."""
    try:
        _move_without_replacing(source, path)
    except Exception as error:
        name, message, _ = exception_diagnostics(error)
        log.error("A library file is now at %s: %s: %s", source, name, message)
        raise


def _move_to_kept_files(claimed: Path, path: Path, destination_root: Path) -> Path:
    """Move a claimed file below the replaced files, under its own name when that is free."""
    wanted = destination_root / REPLACED_FILES_FOLDER / path.relative_to(destination_root)
    # Decoding took a moment, so look at the folder of the claimed file again as well.
    if _is_behind_link(wanted.parent) or _is_behind_link(claimed):
        raise ValueError("A folder of the library is a link that can lead out of it")
    wanted.parent.mkdir(parents=True, exist_ok=True)
    try:
        _move_without_replacing(claimed, wanted)
        return wanted
    except FileExistsError:
        unique = wanted.with_name(f"{uuid4().hex}{wanted.suffix}")
        _move_without_replacing(claimed, unique)
        return unique


def _move_without_replacing(source: Path, path: Path) -> None:
    """Move a file to a free name, also between the branches of a union mount."""
    publish_without_replacing(source, path, allow_copy=True)
    source.unlink(missing_ok=True)
