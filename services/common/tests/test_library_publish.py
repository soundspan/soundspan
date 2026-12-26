"""Behavioral coverage for publishing downloads without replacing library files."""

from __future__ import annotations

import errno
import logging
import os
import stat
from pathlib import Path
from typing import Any

import pytest

from services.common import library_publish
from services.common.download_identity import resolve_identity_path
from services.common.library_publish import (
    LibraryTarget,
    NoSafePublishError,
    publish_without_replacing,
    staging_directory,
)

log = logging.getLogger("library-publish-test")


def _read_id(path: Path) -> str | None:
    """Read the identity that these tests append to audio bytes."""
    _audio, marker, identity = path.read_bytes().partition(b"|id:")
    return identity.decode() if marker else None


def _target(root: Path, *extensions: str) -> LibraryTarget[str]:
    return LibraryTarget(
        planned_paths=tuple(root / f"Track{extension}" for extension in extensions),
        destination_root=root,
        identity_token="song-1",
        expected_identity="song-1",
        read_embedded_id=_read_id,
    )


def _staged(root: Path, payload: bytes = b"new|id:song-1", suffix: str = ".mp3") -> Path:
    staging = root / ".staging"
    staging.mkdir(exist_ok=True)
    staged = staging / f"audio{suffix}"
    staged.write_bytes(payload)
    return staged


def _refuse_links(monkeypatch: pytest.MonkeyPatch, code: int = errno.EPERM) -> None:
    def refuse(*_args: Any, **_kwargs: Any) -> None:
        raise OSError(code, os.strerror(code))

    monkeypatch.setattr(os, "link", refuse)


def _refuse_renames(monkeypatch: pytest.MonkeyPatch, code: int = errno.EINVAL) -> None:
    def refuse(_staged: Path, _target: Path) -> None:
        raise OSError(code, os.strerror(code))

    monkeypatch.setattr(library_publish, "_rename_without_replacing", refuse)


@pytest.fixture(
    params=[None, errno.EPERM, errno.EOPNOTSUPP, errno.ENOSYS, errno.EXDEV],
    ids=["hard-link", "eperm", "eopnotsupp", "enosys", "exdev"],
)
def filesystem(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> None:
    """Run a rule with hard links and with each way a share can refuse them."""
    if request.param is not None:
        _refuse_links(monkeypatch, request.param)


@pytest.mark.usefixtures("filesystem")
def test_publish_files_the_staged_audio_at_a_free_path(tmp_path: Path) -> None:
    target = tmp_path / "Track.mp3"

    publish_without_replacing(_staged(tmp_path), target)

    assert target.read_bytes() == b"new|id:song-1"


@pytest.mark.usefixtures("filesystem")
def test_publish_refuses_an_occupied_path(tmp_path: Path) -> None:
    staged = _staged(tmp_path)
    target = tmp_path / "Track.mp3"
    target.write_bytes(b"curated")

    with pytest.raises(FileExistsError):
        publish_without_replacing(staged, target)

    assert target.read_bytes() == b"curated"
    assert staged.exists()


def test_publish_accepts_a_link_whose_first_reply_was_lost(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An NFS client can resend a link that worked and then report EEXIST."""
    link = os.link

    def link_twice(source: Path, target: Path) -> None:
        link(source, target)
        link(source, target)

    monkeypatch.setattr(os, "link", link_twice)
    target = tmp_path / "Track.mp3"

    publish_without_replacing(_staged(tmp_path), target)

    assert target.read_bytes() == b"new|id:song-1"


def test_publish_accepts_a_link_whose_reply_was_an_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The link worked on the server, but the client saw a connection fault."""
    link = os.link

    def link_then_fail(source: Path, target: Path) -> None:
        link(source, target)
        raise OSError(errno.EIO, "connection fault")

    monkeypatch.setattr(os, "link", link_then_fail)
    target = tmp_path / "Track.mp3"

    publish_without_replacing(_staged(tmp_path), target)

    assert target.read_bytes() == b"new|id:song-1"


@pytest.mark.parametrize("rename_code", [errno.EINVAL, errno.ENOSYS, errno.EXDEV])
def test_publish_fails_closed_without_an_atomic_primitive(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rename_code: int
) -> None:
    _refuse_links(monkeypatch)
    _refuse_renames(monkeypatch, rename_code)
    staged = _staged(tmp_path)
    target = tmp_path / "Track.mp3"

    with pytest.raises(NoSafePublishError):
        publish_without_replacing(staged, target)

    assert not target.exists()
    assert staged.read_bytes() == b"new|id:song-1"


def test_publish_copies_only_when_the_caller_allows_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _refuse_links(monkeypatch)
    _refuse_renames(monkeypatch)
    target = tmp_path / "Track.mp3"

    publish_without_replacing(_staged(tmp_path), target, allow_copy=True)

    assert target.read_bytes() == b"new|id:song-1"
    with pytest.raises(FileExistsError):
        publish_without_replacing(_staged(tmp_path, b"other"), target, allow_copy=True)
    assert target.read_bytes() == b"new|id:song-1"


@pytest.mark.parametrize("replaced", [False, True], ids=["own-copy", "replaced-meanwhile"])
def test_failed_copy_removes_only_the_incomplete_library_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, replaced: bool
) -> None:
    _refuse_links(monkeypatch)
    _refuse_renames(monkeypatch)

    target = tmp_path / "Track.mp3"

    def fail(_source: Any, output: Any) -> None:
        output.write(b"new")
        if replaced:
            target.unlink()
            target.write_bytes(b"imported")
        raise OSError(errno.ENOSPC, os.strerror(errno.ENOSPC))

    monkeypatch.setattr(library_publish.shutil, "copyfileobj", fail)

    with pytest.raises(OSError, match=os.strerror(errno.ENOSPC)):
        publish_without_replacing(_staged(tmp_path), target, allow_copy=True)

    assert (target.read_bytes() if target.exists() else None) == (b"imported" if replaced else None)


@pytest.mark.parametrize(
    ("link_code", "rename_code", "reported"),
    [
        pytest.param(errno.ENOSPC, errno.EINVAL, errno.ENOSPC, id="full-disk-with-links-only"),
        pytest.param(errno.EPERM, errno.ENOSPC, errno.ENOSPC, id="full-disk-with-renames-only"),
        pytest.param(errno.EPERM, errno.EPERM, errno.EPERM, id="permission-denied"),
    ],
)
def test_publish_reports_a_storage_fault_as_itself(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    link_code: int,
    rename_code: int,
    reported: int,
) -> None:
    """A retry can fix a full disk, but not a filesystem without safe publication."""
    _refuse_links(monkeypatch, link_code)
    _refuse_renames(monkeypatch, rename_code)

    with pytest.raises(OSError, match=os.strerror(reported)) as failure:
        publish_without_replacing(_staged(tmp_path), tmp_path / "Track.mp3")

    assert failure.value.errno == reported


def test_staging_directory_is_private_and_removed_after_failure(tmp_path: Path) -> None:
    with pytest.raises(RuntimeError, match="failed"), staging_directory(tmp_path, log) as staging:
        assert staging.parent == tmp_path
        assert staging.name.startswith(".")
        assert stat.S_IMODE(staging.stat().st_mode) & 0o077 == 0
        (staging / "audio.mp3").write_bytes(b"partial")
        raise RuntimeError("failed")

    assert list(tmp_path.iterdir()) == []


def test_failed_staging_removes_only_the_folders_it_created(tmp_path: Path) -> None:
    artist = tmp_path / "Artist"
    artist.mkdir()

    with (
        pytest.raises(RuntimeError, match="failed"),
        staging_directory(artist / "Album" / "Disc 1", log) as staging,
    ):
        assert staging.parent == artist / "Album" / "Disc 1"
        raise RuntimeError("failed")

    assert list(tmp_path.iterdir()) == [artist]
    assert list(artist.iterdir()) == []


def test_failed_staging_keeps_a_created_folder_that_is_in_use(tmp_path: Path) -> None:
    curated = tmp_path / "Artist" / "Album" / "curated.mp3"

    with (
        pytest.raises(RuntimeError, match="failed"),
        staging_directory(curated.parent, log),
    ):
        curated.write_bytes(b"curated")
        raise RuntimeError("failed")

    assert curated.read_bytes() == b"curated"
    assert list(curated.parent.iterdir()) == [curated]


def test_successful_staging_keeps_the_folders_it_created(tmp_path: Path) -> None:
    with staging_directory(tmp_path / "Artist" / "Album", log):
        pass

    assert (tmp_path / "Artist" / "Album").is_dir()


def test_staging_cleanup_keeps_a_directory_that_took_its_name(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    moved = tmp_path / "moved"
    with staging_directory(tmp_path, log) as staging:
        (staging / "audio.mp3").write_bytes(b"partial")
        staging.rename(moved)
        staging.mkdir()
        (staging / "curated.mp3").write_bytes(b"curated")

    assert (staging / "curated.mp3").read_bytes() == b"curated"
    assert list(moved.iterdir()) == []
    assert "staging directory" in caplog.text


def test_staging_cleanup_leaves_unexpected_entries(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    curated = tmp_path / "curated.mp3"
    curated.write_bytes(b"curated")
    with staging_directory(tmp_path, log) as staging:
        (staging / "audio.mp3").write_bytes(b"partial")
        (staging / "folder").mkdir()
        (staging / "folder" / "kept.mp3").write_bytes(b"kept")
        (staging / "link.mp3").symlink_to(curated)

    assert {path.name for path in staging.iterdir()} == {"folder", "link.mp3"}
    assert (staging / "folder" / "kept.mp3").read_bytes() == b"kept"
    assert curated.read_bytes() == b"curated"
    assert "staging directory" in caplog.text


def test_staging_refuses_a_directory_that_is_not_its_own(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mkdir = Path.mkdir
    replaced: list[Path] = []

    def replaced_at_once(path: Path, mode: int = 0o777, *_args: bool) -> None:
        mkdir(path, mode)
        (path / "curated.mp3").write_bytes(b"curated")
        replaced.append(path)

    monkeypatch.setattr(Path, "mkdir", replaced_at_once)

    with pytest.raises(RuntimeError, match="not empty"), staging_directory(tmp_path, log):
        raise AssertionError("a foreign directory must not be used")

    assert (replaced[0] / "curated.mp3").read_bytes() == b"curated"


@pytest.mark.parametrize(
    ("name", "payload", "expected"),
    [
        ("Track.flac", b"old|id:song-1", "same_track"),
        ("Track.m4a", b"old|id:song-1", "same_track"),
        ("Track [song-1].m4a", b"old|id:song-1", "same_track"),
        ("Track.flac", b"curated", "other_file"),
        ("Track.m4a", b"curated", "other_file"),
        ("Track.flac", b"old|id:song-2", None),
        ("Track [song-1].flac", b"curated", None),
    ],
)
def test_existing_files_are_classified_for_every_codec(
    tmp_path: Path, name: str, payload: bytes, expected: str | None
) -> None:
    (tmp_path / name).write_bytes(payload)

    existing = _target(tmp_path, ".flac", ".m4a").find_existing()

    if expected is None:
        assert existing is None
    else:
        assert existing is not None
        assert (existing.path.name, existing.existing_file) == (name, expected)


def test_same_track_wins_over_an_unidentified_file(tmp_path: Path) -> None:
    (tmp_path / "Track.flac").write_bytes(b"curated")
    (tmp_path / "Track.m4a").write_bytes(b"old|id:song-1")

    existing = _target(tmp_path, ".flac", ".m4a").find_existing()

    assert existing is not None
    assert (existing.path.name, existing.existing_file) == ("Track.m4a", "same_track")


@pytest.mark.usefixtures("filesystem")
def test_target_publishes_beside_a_different_known_track(tmp_path: Path) -> None:
    (tmp_path / "Track.mp3").write_bytes(b"old|id:song-2")

    filed = _target(tmp_path, ".mp3").publish(_staged(tmp_path))

    assert (filed.path.name, filed.existing_file) == ("Track [song-1].mp3", None)
    assert filed.path.read_bytes() == b"new|id:song-1"
    assert (tmp_path / "Track.mp3").read_bytes() == b"old|id:song-2"


@pytest.mark.parametrize("links", [True, False], ids=["hard-link", "no-replace-rename"])
@pytest.mark.parametrize(
    ("payload", "name", "expected"),
    [
        (b"curated", "Track.mp3", "other_file"),
        (b"old|id:song-1", "Track.mp3", "same_track"),
        (b"old|id:song-2", "Track [song-1].mp3", None),
    ],
)
def test_target_keeps_a_file_created_between_the_check_and_the_install(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    links: bool,
    payload: bytes,
    name: str,
    expected: str | None,
) -> None:
    """Another program creates the file after the last look at the path."""
    if not links:
        _refuse_links(monkeypatch)
    install = os.link
    planned = tmp_path / "Track.mp3"

    def create_first(source: Path, target: Path) -> None:
        if not planned.exists():
            planned.write_bytes(payload)
        install(source, target)

    monkeypatch.setattr(os, "link", create_first)

    filed = _target(tmp_path, ".mp3").publish(_staged(tmp_path))

    assert planned.read_bytes() == payload
    assert (filed.path.name, filed.existing_file) == (name, expected)


def test_target_rejects_a_library_path_outside_its_root(tmp_path: Path) -> None:
    music = tmp_path / "music"
    outside = tmp_path / "outside"
    music.mkdir()
    outside.mkdir()
    (music / "linked").symlink_to(outside, target_is_directory=True)
    target = LibraryTarget(
        planned_paths=(music / "linked" / "Track.mp3",),
        destination_root=music,
        identity_token="song-1",
        expected_identity="song-1",
        read_embedded_id=_read_id,
    )

    with pytest.raises(ValueError, match="outside MUSIC_PATH"):
        target.publish(_staged(tmp_path))

    assert list(outside.iterdir()) == []


def test_target_stops_when_every_attempt_finds_the_path_taken(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def always_taken(*_args: Any) -> None:
        raise FileExistsError(errno.EEXIST, "taken")

    monkeypatch.setattr(os, "link", always_taken)

    with pytest.raises(RuntimeError, match="keeps changing"):
        _target(tmp_path, ".mp3").publish(_staged(tmp_path))

    assert not (tmp_path / "Track.mp3").exists()


def test_target_checks_cancellation_after_the_path_is_resolved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Shutdown can start while a slow share answers the last lookups."""
    stopping: list[bool] = []

    def stop_during_resolution(*args: Any) -> Path:
        stopping.append(True)
        return resolve_identity_path(*args)

    def before_install() -> None:
        if stopping:
            raise InterruptedError("shutting down")

    monkeypatch.setattr(library_publish, "resolve_identity_path", stop_during_resolution)

    with pytest.raises(InterruptedError):
        _target(tmp_path, ".mp3").publish(_staged(tmp_path), before_install)

    assert not (tmp_path / "Track.mp3").exists()
