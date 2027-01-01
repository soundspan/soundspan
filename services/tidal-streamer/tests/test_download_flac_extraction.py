"""Behavioral coverage for TIDAL FLAC extraction and codec detection."""

from __future__ import annotations

import logging
import sys
import types
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest


class _FakeDownloadApi:
    """Provide the minimal provider behavior needed for a track download."""

    def get_track(self, track_id: int) -> Any:
        return types.SimpleNamespace(
            id=track_id,
            title="Track",
            album=types.SimpleNamespace(id=22),
            artists=[types.SimpleNamespace(name="Artist")],
        )

    def get_album(self, _album_id: int) -> Any:
        return types.SimpleNamespace(title="Album", cover=None, releaseDate=None)

    def get_track_stream(self, *, track_id: int, quality: str) -> Any:
        return types.SimpleNamespace(audioQuality=quality)


class _FakeFFmpegError(RuntimeError):
    """Represent the tiddl extraction failure handled by the downloader."""


def _tag_staged(*, path: Path, comment: str, **_kwargs: Any) -> None:
    """Keep the identity beside the audio, so that its bytes stay as delivered."""
    path.with_name("identity").write_text(comment.removeprefix("tidal:"))


def _read_staged_id(path: Path) -> int | None:
    """Read the identity of a staged file. Library files have none."""
    identity = path.with_name("identity")
    return int(identity.read_text()) if identity.exists() else None


def _configure_flac_download(
    monkeypatch: pytest.MonkeyPatch,
    app: Any,
    extract_flac: Callable[..., Path],
) -> None:
    """Stub the audio source and its checks while preserving filesystem writes."""
    monkeypatch.setattr(app, "write_audio_segments", lambda _urls, output: output.write(b"audio"))
    monkeypatch.setattr(app, "require_complete_audio", lambda *_args: None)
    monkeypatch.setattr(app, "_read_embedded_tidal_id", _read_staged_id)

    ffmpeg_module = types.ModuleType("tiddl.core.utils.ffmpeg")
    ffmpeg_module.__dict__["extract_flac"] = extract_flac
    ffmpeg_module.__dict__["FFmpegError"] = _FakeFFmpegError
    monkeypatch.setitem(sys.modules, "tiddl.core.utils.ffmpeg", ffmpeg_module)

    monkeypatch.setattr(app, "format_template", lambda **_kwargs: "Artist/Album/01. Track")
    monkeypatch.setattr(app, "parse_track_stream", lambda _stream: (["url"], ".flac"))
    monkeypatch.setattr(app, "add_track_metadata", _tag_staged)


def test_flac_extraction_uses_one_path_and_moves_converted_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    calls: list[tuple[Path, ...]] = []

    def extract_flac(*args: Path) -> Path:
        calls.append(args)
        source = args[0]
        converted = source.with_suffix(".flac")
        source.replace(converted)
        return converted

    destination = tmp_path / "music"
    _configure_flac_download(monkeypatch, app, extract_flac)

    result = app._download_track_sync(_FakeDownloadApi(), 1, "LOSSLESS", "ignored", destination)

    expected = destination / "Artist" / "Album" / "01. Track.flac"
    temporary = calls[0][0]
    intermediate = temporary.with_suffix(".flac")
    assert calls == [(temporary,)]
    assert temporary.parent.parent == expected.parent
    assert list(expected.parent.iterdir()) == [expected]
    assert expected.read_bytes() == b"audio"
    assert not temporary.exists()
    assert not intermediate.exists()
    assert Path(result["file_path"]) == expected
    assert result["relative_path"] == "Artist/Album/01. Track.flac"
    assert result["file_size"] == len(b"audio")


def test_aac_detection_uses_m4a_final_path_and_metadata_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    metadata_paths: list[Path] = []
    temporary_paths: list[Path] = []

    def extract_flac(source: Path) -> Path:
        temporary_paths.append(source)
        converted = source.with_suffix(".m4a")
        source.replace(converted)
        return converted

    destination = tmp_path / "music"
    _configure_flac_download(monkeypatch, app, extract_flac)

    def record_path(*, path: Path, **tags: Any) -> None:
        metadata_paths.append(path)
        _tag_staged(path=path, **tags)

    monkeypatch.setattr(app, "add_track_metadata", record_path)

    result = app._download_track_sync(_FakeDownloadApi(), 2, "LOSSLESS", "ignored", destination)

    planned = destination / "Artist" / "Album" / "01. Track.flac"
    expected = planned.with_suffix(".m4a")
    temporary = temporary_paths[0]
    intermediate = temporary.with_suffix(".m4a")
    assert expected.read_bytes() == b"audio"
    assert Path(result["file_path"]).resolve() == expected.resolve()
    assert not planned.exists()
    assert not temporary.exists()
    assert not intermediate.exists()
    assert metadata_paths == [intermediate]
    assert list(expected.parent.iterdir()) == [expected]
    assert result["relative_path"] == "Artist/Album/01. Track.m4a"
    assert result["file_size"] == len(b"audio")


def test_aac_detection_disambiguates_existing_m4a_for_different_track(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    def extract_flac(source: Path) -> Path:
        converted = source.with_suffix(".m4a")
        source.replace(converted)
        return converted

    destination = tmp_path / "music"
    existing = destination / "Artist" / "Album" / "01. Track.m4a"
    existing.parent.mkdir(parents=True)
    existing.write_bytes(b"different-track")
    _configure_flac_download(monkeypatch, app, extract_flac)
    monkeypatch.setattr(
        app,
        "_read_embedded_tidal_id",
        lambda path: 700 if path == existing else _read_staged_id(path),
    )

    result = app._download_track_sync(_FakeDownloadApi(), 8, "LOSSLESS", "ignored", destination)

    disambiguated = existing.with_name("01. Track [tidal-8].m4a")
    assert existing.read_bytes() == b"different-track"
    assert disambiguated.read_bytes() == b"audio"
    assert Path(result["file_path"]) == disambiguated
    assert result["relative_path"] == "Artist/Album/01. Track [tidal-8].m4a"


def test_ffmpeg_error_logs_warning_and_fails_audio_that_does_not_play(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    import app

    from services.common.audio_completeness import IncompleteAudioError, require_complete_audio

    def extract_flac(source: Path) -> Path:
        source.with_suffix(".tmp.flac").write_bytes(b"partial-flac")
        raise _FakeFFmpegError("ffmpeg failed")

    destination = tmp_path / "music"
    destination.mkdir()
    _configure_flac_download(monkeypatch, app, extract_flac)
    monkeypatch.setattr(app, "require_complete_audio", require_complete_audio)

    with (
        caplog.at_level(logging.WARNING, logger="tidal-streamer"),
        pytest.raises(IncompleteAudioError),
    ):
        app._download_track_sync(_FakeDownloadApi(), 3, "LOSSLESS", "ignored", destination)

    assert list(destination.iterdir()) == []
    assert "track 3" in caplog.text
    assert "ffmpeg failed" in caplog.text


def test_outside_converted_path_warns_and_falls_back_without_touching_outside_file(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    import app

    outside = tmp_path / "outside.flac"
    outside.write_bytes(b"outside-audio")

    def extract_flac(_source: Path) -> Path:
        return outside

    destination = tmp_path / "music"
    _configure_flac_download(monkeypatch, app, extract_flac)

    with caplog.at_level(logging.WARNING, logger="tidal-streamer"):
        result = app._download_track_sync(_FakeDownloadApi(), 6, "LOSSLESS", "ignored", destination)

    expected = destination / "Artist" / "Album" / "01. Track.flac"
    assert expected.read_bytes() == b"audio"
    assert outside.read_bytes() == b"outside-audio"
    assert Path(result["file_path"]) == expected
    assert "outside MUSIC_PATH" in caplog.text


def test_failed_install_removes_the_staged_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    from services.common import library_publish

    def extract_flac(source: Path) -> Path:
        source.with_suffix(".tmp.flac").write_bytes(b"partial-flac")
        raise _FakeFFmpegError("ffmpeg failed")

    def fail(*_args: Any, **_kwargs: Any) -> None:
        raise OSError("storage")

    destination = tmp_path / "music"
    destination.mkdir()
    _configure_flac_download(monkeypatch, app, extract_flac)
    monkeypatch.setattr(library_publish, "publish_without_replacing", fail)

    with pytest.raises(OSError, match="storage"):
        app._download_track_sync(_FakeDownloadApi(), 7, "LOSSLESS", "ignored", destination)

    assert list(destination.iterdir()) == []
