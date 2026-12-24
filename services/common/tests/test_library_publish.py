"""Behavioral coverage for publishing downloads without replacing library files."""

from __future__ import annotations

import errno
import logging
import os
import shutil
from pathlib import Path
from typing import Any

import pytest

from services.common.library_publish import (
    LibraryTarget,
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


@pytest.fixture(
    params=[None, errno.EPERM, errno.EOPNOTSUPP, errno.ENOSYS, errno.EXDEV],
    ids=["hard-link", "eperm", "eopnotsupp", "enosys", "exdev"],
)
def filesystem(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> None:
    """Run a rule with hard links and with each way a share can refuse them."""
    if request.param is not None:
        _refuse_links(monkeypatch, request.param)


@pytest.mark.usefixtures("filesystem")
def test_publish_moves_the_staged_file_to_a_free_path(tmp_path: Path) -> None:
    staged = _staged(tmp_path)
    target = tmp_path / "Track.mp3"

    publish_without_replacing(staged, target)

    assert target.read_bytes() == b"new|id:song-1"
    assert not staged.exists()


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


def test_failed_copy_removes_only_its_own_partial_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _refuse_links(monkeypatch)

    def fill_disk(_source: Any, published: Any) -> None:
        published.write(b"ne")
        raise OSError(errno.ENOSPC, "full")

    monkeypatch.setattr(shutil, "copyfileobj", fill_disk)
    target = tmp_path / "Track.mp3"

    with pytest.raises(OSError, match="full"):
        publish_without_replacing(_staged(tmp_path), target)

    assert not target.exists()


def test_failed_copy_keeps_a_file_that_replaced_the_partial_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _refuse_links(monkeypatch)
    target = tmp_path / "Track.mp3"
    curated = tmp_path / "curated.mp3"
    curated.write_bytes(b"curated")

    def replaced_during_copy(_source: Any, _published: Any) -> None:
        curated.replace(target)
        raise OSError(errno.EIO, "interrupted")

    monkeypatch.setattr(shutil, "copyfileobj", replaced_during_copy)

    with pytest.raises(OSError, match="interrupted"):
        publish_without_replacing(_staged(tmp_path), target)

    assert target.read_bytes() == b"curated"


def test_staging_directory_is_hidden_and_removed_after_failure(tmp_path: Path) -> None:
    with pytest.raises(RuntimeError, match="failed"), staging_directory(tmp_path, log) as staging:
        assert staging.parent == tmp_path
        assert staging.name.startswith(".")
        (staging / "audio.mp3").write_bytes(b"partial")
        raise RuntimeError("failed")

    assert list(tmp_path.iterdir()) == []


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


@pytest.mark.parametrize("links", [True, False], ids=["hard-link", "exclusive-create"])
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
