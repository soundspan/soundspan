"""Behavioral coverage for TIDAL download filename collision handling."""

from __future__ import annotations

import threading
import types
from collections.abc import Callable
from pathlib import Path
from typing import Any, BinaryIO

import pytest
from httpx import AsyncClient


class _FakeDownloadApi:
    """Provide track-specific titles and the minimal download API surface."""

    def __init__(self, titles: dict[int, str], *, cover: str | None = None) -> None:
        self._titles = titles
        self._cover = cover

    def get_track(self, track_id: int) -> Any:
        return types.SimpleNamespace(
            id=track_id,
            title=self._titles[track_id],
            album=types.SimpleNamespace(id=22),
            artists=[types.SimpleNamespace(name="Artist")],
        )

    def get_album(self, _album_id: int) -> Any:
        return types.SimpleNamespace(title="Album", cover=self._cover, releaseDate=None)

    def get_track_stream(self, *, track_id: int, quality: str) -> Any:
        return types.SimpleNamespace(audioQuality=quality, track_id=track_id)


class _TaggedAudio:
    """Expose fake Mutagen tags, which follow the audio when it moves."""

    def __init__(self, path: Path, tags: dict[bytes, dict[str, list[str]]]) -> None:
        audio = path.read_bytes()
        if audio == b"corrupted":
            raise ValueError("corrupted audio")
        self._tags = tags.get(audio, {})

    def get(self, key: str) -> list[str] | None:
        return self._tags.get(key)


def _configure_download(
    monkeypatch: pytest.MonkeyPatch,
    app: Any,
    payload_for_track: Callable[[int], bytes],
) -> dict[bytes, dict[str, list[str]]]:
    """Install deterministic provider, metadata, and Mutagen seams."""
    monkeypatch.setattr(
        app,
        "write_audio_segments",
        lambda urls, output: output.write(payload_for_track(int(urls[0]))),
    )
    monkeypatch.setattr(app, "require_complete_audio", lambda *_args: None)
    monkeypatch.setattr(
        app,
        "format_template",
        lambda **kwargs: f"Artist/Album/{kwargs['item'].title}",
    )
    monkeypatch.setattr(
        app,
        "parse_track_stream",
        lambda stream: ([str(stream.track_id)], ".m4a"),
    )

    tags: dict[bytes, dict[str, list[str]]] = {}

    def add_metadata(*, path: Path, comment: str, **_kwargs: Any) -> None:
        tags[path.read_bytes()] = {"comment": [comment]}

    monkeypatch.setattr(app, "add_track_metadata", add_metadata)
    monkeypatch.setattr(app, "EasyMP4", lambda path: _TaggedAudio(path, tags))
    monkeypatch.setattr(app, "FLAC", lambda path: _TaggedAudio(path, tags))
    return tags


def test_distinct_tracks_with_colliding_names_are_both_preserved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    _configure_download(monkeypatch, app, lambda track_id: f"audio-{track_id}".encode())
    api = _FakeDownloadApi({101: "Intro: Part 1", 202: "Intro? Part 1"})
    destination = tmp_path / "music"

    first = app._download_track_sync(api, 101, "HIGH", "ignored", destination)
    second = app._download_track_sync(api, 202, "HIGH", "ignored", destination)

    first_path = destination / "Artist" / "Album" / "Intro_ Part 1.m4a"
    second_path = destination / "Artist" / "Album" / "Intro_ Part 1 [tidal-202].m4a"
    assert first_path.read_bytes() == b"audio-101"
    assert second_path.read_bytes() == b"audio-202"
    assert app._read_embedded_tidal_id(first_path) == 101
    assert app._read_embedded_tidal_id(second_path) == 202
    assert Path(first["file_path"]) == first_path
    assert Path(second["file_path"]) == second_path
    assert second["relative_path"] == "Artist/Album/Intro_ Part 1 [tidal-202].m4a"


@pytest.mark.parametrize("extension", [".m4a", ".flac"])
def test_redownload_keeps_the_file_of_the_same_track(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, extension: str
) -> None:
    import app

    tags = _configure_download(monkeypatch, app, lambda _track_id: b"new-audio")
    tags[b"old-audio"] = {"comment": ["tidal:303"], "COMMENT": ["tidal:303"]}
    destination = tmp_path / "music"
    stored = destination / "Artist" / "Album" / f"Track{extension}"
    stored.parent.mkdir(parents=True)
    stored.write_bytes(b"old-audio")

    result = app._download_track_sync(
        _FakeDownloadApi({303: "Track"}), 303, "HIGH", "ignored", destination
    )

    assert stored.read_bytes() == b"old-audio"
    assert list(stored.parent.iterdir()) == [stored]
    assert Path(result["file_path"]) == stored


def test_file_that_appears_during_the_download_is_kept(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    destination = tmp_path / "music"
    stored = destination / "Artist" / "Album" / "Track.m4a"

    def import_meanwhile(_track_id: int) -> bytes:
        stored.write_bytes(b"imported")
        return b"new-audio"

    _configure_download(monkeypatch, app, import_meanwhile)

    result = app._download_track_sync(
        _FakeDownloadApi({8: "Track"}), 8, "HIGH", "ignored", destination
    )

    assert stored.read_bytes() == b"imported"
    assert list(stored.parent.iterdir()) == [stored]
    assert Path(result["file_path"]) == stored


def test_concurrent_colliding_downloads_use_unique_temps_and_preserve_both_tracks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    _configure_download(monkeypatch, app, lambda track_id: f"audio-{track_id}".encode())
    api = _FakeDownloadApi({101: "Track", 202: "Track"})
    destination = tmp_path / "music"
    write_barrier = threading.Barrier(2)
    temporary_paths: list[Path] = []
    failures: list[BaseException] = []

    def synchronized_write(urls: list[str], output: BinaryIO) -> None:
        output.write(f"audio-{urls[0]}".encode())
        temporary_paths.append(Path(output.name))
        write_barrier.wait(timeout=5)

    def download(track_id: int) -> None:
        try:
            app._download_track_sync(api, track_id, "HIGH", "ignored", destination)
        except BaseException as error:
            failures.append(error)

    monkeypatch.setattr(app, "write_audio_segments", synchronized_write)
    threads = [
        threading.Thread(target=download, args=(track_id,), daemon=True) for track_id in (101, 202)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=10)

    assert all(not thread.is_alive() for thread in threads)
    assert failures == []
    assert len(set(temporary_paths)) == 2
    installed = sorted((destination / "Artist" / "Album").glob("Track*.m4a"))
    assert len(installed) == 2
    assert {app._read_embedded_tidal_id(path) for path in installed} == {101, 202}
    for path in installed:
        embedded_id = app._read_embedded_tidal_id(path)
        assert path.read_bytes() == f"audio-{embedded_id}".encode()


def test_partial_temp_write_failure_removes_uuid_temp(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    _configure_download(monkeypatch, app, lambda _track_id: b"audio")
    destination = tmp_path / "music"
    temporary_paths: list[Path] = []

    def fail_after_partial_write(_urls: list[str], output: BinaryIO) -> None:
        temporary_paths.append(Path(output.name))
        output.write(b"au")
        raise OSError("partial write")

    monkeypatch.setattr(app, "write_audio_segments", fail_after_partial_write)

    with pytest.raises(OSError, match="partial write"):
        app._download_track_sync(_FakeDownloadApi({8: "Track"}), 8, "HIGH", "ignored", destination)

    assert len(temporary_paths) == 1
    assert not temporary_paths[0].exists()


def test_cover_fetch_runs_before_install_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    cover_lock_states: list[bool] = []
    embedded_covers: list[bytes | None] = []
    api = _FakeDownloadApi({8: "Track"}, cover="cover-id")
    _configure_download(monkeypatch, app, lambda _track_id: b"audio")

    write_tags = app.add_track_metadata

    def fetch_cover(_url: str) -> bytes:
        cover_lock_states.append(app._DOWNLOAD_INSTALL_LOCK.locked())
        return b"cover"

    monkeypatch.setattr(
        app,
        "Cover",
        lambda cover_id: types.SimpleNamespace(url=f"https://covers/{cover_id}"),
    )
    monkeypatch.setattr(app, "fetch_cover", fetch_cover)

    def record_cover(*, cover_data: bytes | None, **tags: Any) -> None:
        embedded_covers.append(cover_data)
        write_tags(**tags)

    monkeypatch.setattr(app, "add_track_metadata", record_cover)

    app._download_track_sync(api, 8, "HIGH", "ignored", tmp_path / "music")

    assert cover_lock_states == [False]
    assert embedded_covers == [b"cover"]


@pytest.mark.parametrize(
    ("filename", "payload", "tags"),
    [
        pytest.param("broken.flac", b"corrupted", {}, id="corrupted"),
        pytest.param("track.mp3", b"audio", {}, id="unsupported-suffix"),
        pytest.param("untagged.m4a", b"audio", {}, id="absent-tag"),
        pytest.param(
            "malformed.m4a",
            b"audio",
            {"comment": ["not-a-tidal-id"]},
            id="unparseable-tag",
        ),
    ],
)
def test_embedded_tidal_id_reader_returns_none_for_unreadable_inputs(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    filename: str,
    payload: bytes,
    tags: dict[str, list[str]],
) -> None:
    import app

    path = tmp_path / filename
    path.write_bytes(payload)
    tags_by_path = {payload: tags}
    monkeypatch.setattr(app, "EasyMP4", lambda item: _TaggedAudio(item, tags_by_path))
    monkeypatch.setattr(app, "FLAC", lambda item: _TaggedAudio(item, tags_by_path))

    assert app._read_embedded_tidal_id(path) is None


@pytest.mark.parametrize(
    ("filename", "tag_key"),
    [
        pytest.param("track.flac", "COMMENT", id="flac-vorbis-comment"),
        pytest.param("track.m4a", "comment", id="easy-mp4-comment"),
    ],
)
def test_embedded_tidal_id_reader_uses_tiddl_comment_keys(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    filename: str,
    tag_key: str,
) -> None:
    import app

    path = tmp_path / filename
    path.write_bytes(b"audio")
    tags_by_path = {path.read_bytes(): {tag_key: ["tidal:606"]}}
    monkeypatch.setattr(app, "EasyMP4", lambda item: _TaggedAudio(item, tags_by_path))
    monkeypatch.setattr(app, "FLAC", lambda item: _TaggedAudio(item, tags_by_path))

    assert app._read_embedded_tidal_id(path) == 606


def test_metadata_embed_receives_tidal_identity_comment(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    comments: list[str] = []
    _configure_download(monkeypatch, app, lambda _track_id: b"audio")
    write_tags = app.add_track_metadata

    def record_comment(*, comment: str, **tags: Any) -> None:
        comments.append(comment)
        write_tags(comment=comment, **tags)

    monkeypatch.setattr(app, "add_track_metadata", record_comment)

    app._download_track_sync(
        _FakeDownloadApi({505: "Track"}), 505, "HIGH", "ignored", tmp_path / "music"
    )

    assert comments == ["tidal:505"]


@pytest.mark.anyio
async def test_admin_downloads_keep_a_curated_file_and_their_response_shape(
    client: AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A curated file without a TIDAL identity stands for the downloaded track."""
    import app

    api = _FakeDownloadApi({8: "Track"})
    listed = types.SimpleNamespace(item=types.SimpleNamespace(id=8, title="Track", isrc="X"))
    monkeypatch.setattr(
        api,
        "get_album_items",
        lambda _album_id, **_kwargs: types.SimpleNamespace(items=[listed], totalNumberOfItems=1),
        raising=False,
    )
    _configure_download(monkeypatch, app, lambda _track_id: b"new")
    monkeypatch.setattr(app, "_build_api", lambda *_args: api)
    monkeypatch.setattr(app, "MUSIC_PATH", tmp_path)
    stored = tmp_path / "Artist" / "Album" / "Track.m4a"
    stored.parent.mkdir(parents=True)
    headers = {"Authorization": "Bearer token"}
    expected = {
        "track_id": 8,
        "title": "Track",
        "artist": "Artist",
        "album": "Album",
        "quality": "HIGH",
        "file_path": str(stored),
        "relative_path": "Artist/Album/Track.m4a",
        "file_size": 7,
        "existing_file": "other_file",
    }

    stored.write_bytes(b"curated")
    track = await client.post("/download/track", json={"track_id": 8}, headers=headers)
    assert track.json() == expected
    assert stored.read_bytes() == b"curated"

    album = await client.post("/download/album", json={"album_id": 22}, headers=headers)
    assert album.json()["tracks"] == [expected]
    assert stored.read_bytes() == b"curated"
