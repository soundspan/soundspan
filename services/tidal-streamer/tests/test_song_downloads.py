"""Behavioral coverage for saving one TIDAL song without touching library files."""

from __future__ import annotations

import shutil
import subprocess
import sys
import types
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, BinaryIO

import pytest
from httpx import AsyncClient, Response

pytestmark = pytest.mark.anyio

ALBUM = "Artist/Album"


@dataclass
class _Provider:
    """A fake TIDAL whose tags live in the audio bytes, so they follow the file."""

    root: Path
    audio: bytes = b"new"
    extension: str = ".m4a"
    extract: Callable[[Path], Path] | None = None
    on_fetch: Callable[[], None] = lambda: None
    fetches: int = 0
    tagged: list[Path] = field(default_factory=list)
    checked: list[int | None] = field(default_factory=list)
    covers: list[bytes | None] = field(default_factory=list)
    cover: str | None = None

    def get_track(self, track_id: int) -> Any:
        return types.SimpleNamespace(
            id=track_id,
            title="Track",
            duration=187,
            album=types.SimpleNamespace(id=22),
            artists=[types.SimpleNamespace(name="Artist")],
        )

    def get_album(self, _album_id: int) -> Any:
        return types.SimpleNamespace(title="Album", cover=self.cover, releaseDate=None)

    def get_track_stream(self, *, track_id: int, quality: str) -> Any:
        return types.SimpleNamespace(audioQuality=quality, track_id=track_id)

    def fetch(self, _urls: list[str], output: BinaryIO) -> None:
        self.fetches += 1
        self.on_fetch()
        output.write(self.audio)

    def extract_flac(self, source: Path) -> Path:
        assert self.extract is not None
        return self.extract(source)

    def tag(self, *, path: Path, comment: str, cover_data: bytes | None, **_kwargs: Any) -> None:
        self.tagged.append(path)
        self.covers.append(cover_data)
        path.write_bytes(path.read_bytes() + b"|" + comment.encode())

    def store(self, name: str, payload: bytes) -> None:
        path = self.root / ALBUM / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(payload)

    def files(self) -> dict[str, bytes]:
        return {
            path.relative_to(self.root / ALBUM).as_posix(): path.read_bytes()
            for path in self.root.rglob("*")
            if path.is_file()
        }


class _FakeFFmpegError(RuntimeError):
    """Represent the tiddl extraction failure handled by the downloader."""


def _read_tagged_id(path: Path) -> int | None:
    _audio, marker, identity = path.read_bytes().partition(b"|tidal:")
    return int(identity) if marker else None


@pytest.fixture()
def provider(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> _Provider:
    import app

    fake = _Provider(tmp_path)
    ffmpeg_module = types.ModuleType("tiddl.core.utils.ffmpeg")
    ffmpeg_module.__dict__.update(extract_flac=fake.extract_flac, FFmpegError=_FakeFFmpegError)
    monkeypatch.setitem(sys.modules, "tiddl.core.utils.ffmpeg", ffmpeg_module)
    monkeypatch.setattr(app, "MUSIC_PATH", tmp_path)
    monkeypatch.setattr(app, "_build_api", lambda *_args: fake)
    monkeypatch.setattr(app, "format_template", lambda **_kwargs: f"{ALBUM}/Track")
    monkeypatch.setattr(app, "parse_track_stream", lambda _stream: (["url"], fake.extension))
    monkeypatch.setattr(app, "write_audio_segments", fake.fetch)
    monkeypatch.setattr(app, "add_track_metadata", fake.tag)
    monkeypatch.setattr(app, "_read_embedded_tidal_id", _read_tagged_id)
    monkeypatch.setattr(
        app, "require_complete_audio", lambda _path, seconds: fake.checked.append(seconds)
    )
    return fake


async def _save(client: AsyncClient, **options: object) -> Response:
    return await client.post(
        "/download/song",
        json={"track_id": 8, **options},
        headers={"Authorization": "Bearer token"},
    )


async def test_song_is_tagged_in_hidden_staging_and_saved(
    client: AsyncClient, provider: _Provider
) -> None:
    response = await _save(client)

    assert response.status_code == 200
    assert response.json() == {
        "track_id": 8,
        "title": "Track",
        "artist": "Artist",
        "album": "Album",
        "quality": "HIGH",
        "file_path": str(provider.root / ALBUM / "Track.m4a"),
        "relative_path": f"{ALBUM}/Track.m4a",
        "file_size": len(b"new|tidal:8"),
        "existing_file": None,
    }
    assert provider.files() == {"Track.m4a": b"new|tidal:8"}
    # The scanner skips dot directories, so it never sees the untagged file.
    assert [path.parent.name[0] for path in provider.tagged] == ["."]
    assert provider.checked == [187]


@pytest.mark.parametrize(
    ("name", "payload", "existing_file"),
    [
        pytest.param("Track.m4a", b"curated", "other_file", id="unidentified"),
        pytest.param("Track.flac", b"curated", "other_file", id="unidentified-other-codec"),
        pytest.param("Track.m4a", b"old|tidal:8", "same_track", id="same-id"),
        pytest.param("Track.flac", b"old|tidal:8", "same_track", id="same-id-other-codec"),
    ],
)
@pytest.mark.parametrize("appears_during_download", [False, True])
async def test_song_keeps_a_library_file(
    client: AsyncClient,
    provider: _Provider,
    name: str,
    payload: bytes,
    existing_file: str,
    appears_during_download: bool,
) -> None:
    if appears_during_download:
        provider.on_fetch = lambda: provider.store(name, payload)
    else:
        provider.store(name, payload)

    response = await _save(client)

    assert response.status_code == 200
    assert response.json()["existing_file"] == existing_file
    assert response.json()["relative_path"] == f"{ALBUM}/{name}"
    assert provider.files() == {name: payload}
    assert provider.fetches == int(appears_during_download)


async def test_song_is_saved_beside_a_different_known_track(
    client: AsyncClient, provider: _Provider
) -> None:
    provider.store("Track.m4a", b"old|tidal:9")

    response = await _save(client)

    assert response.json()["relative_path"] == f"{ALBUM}/Track [tidal-8].m4a"
    assert response.json()["existing_file"] is None
    assert provider.files() == {
        "Track.m4a": b"old|tidal:9",
        "Track [tidal-8].m4a": b"new|tidal:8",
    }


async def test_song_without_an_identity_tag_is_not_saved(
    client: AsyncClient, provider: _Provider, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    def fail_tagging(**_kwargs: Any) -> None:
        raise ValueError("unreadable audio")

    monkeypatch.setattr(app, "add_track_metadata", fail_tagging)

    assert (await _save(client)).status_code == 500
    assert provider.files() == {}


@pytest.mark.parametrize("available", [True, False])
async def test_song_is_tagged_whether_or_not_its_cover_is_available(
    client: AsyncClient, provider: _Provider, monkeypatch: pytest.MonkeyPatch, available: bool
) -> None:
    import app
    import tidal_segments

    def fetch_cover(url: str) -> bytes:
        assert url == "https://covers/cover-id"
        if not available:
            raise tidal_segments.CoverDownloadError("ReadTimeout")
        return b"jpeg"

    provider.cover = "cover-id"
    monkeypatch.setattr(
        app, "Cover", lambda uid: types.SimpleNamespace(url=f"https://covers/{uid}")
    )
    monkeypatch.setattr(app, "fetch_cover", fetch_cover)

    assert (await _save(client)).status_code == 200
    assert provider.files() == {"Track.m4a": b"new|tidal:8"}
    assert provider.covers == [b"jpeg" if available else None]


@pytest.mark.parametrize("quality", ["LOW", "HIGH"])
async def test_a_lossy_stream_is_rejected_before_any_write(
    client: AsyncClient, provider: _Provider, quality: str
) -> None:
    response = await _save(client, quality=quality, require_lossless=True)

    assert response.status_code == 409
    assert response.json() == {"detail": {"code": "lossless_unavailable"}}
    assert provider.fetches == 0
    assert list(provider.root.iterdir()) == []


def _converted(suffix: str) -> Callable[[Path], Path]:
    return lambda source: source.replace(source.with_suffix(suffix))


def _failed(source: Path) -> Path:
    source.with_suffix(".tmp.flac").write_bytes(b"partial")
    raise _FakeFFmpegError("ffmpeg failed")


@pytest.mark.parametrize("stream_extension", [".flac", ".m4a"])
@pytest.mark.parametrize(
    ("extract", "audio", "codec", "status"),
    [
        pytest.param(_converted(".flac"), b"fLaC-audio", None, 200, id="flac"),
        pytest.param(_failed, b"fLaC-audio", None, 200, id="native-flac-without-extraction"),
        pytest.param(_converted(".m4a"), b"ftyp-aac", "aac", 409, id="aac"),
        pytest.param(_failed, b"ftyp-aac", "aac", 409, id="aac-after-failed-extraction"),
        pytest.param(_failed, b"ftyp-flac", "flac", 500, id="flac-left-in-mp4"),
        pytest.param(_failed, b"ftyp-unknown", None, 500, id="unknown-codec"),
    ],
)
async def test_require_lossless_saves_only_real_flac(
    client: AsyncClient,
    provider: _Provider,
    monkeypatch: pytest.MonkeyPatch,
    stream_extension: str,
    extract: Callable[[Path], Path],
    audio: bytes,
    codec: str | None,
    status: int,
) -> None:
    """Only a confirmed lossy codec is final. A failed extraction is worth a retry."""
    import app

    monkeypatch.setattr(app, "_probe_audio_codec", lambda _path: codec)
    provider.extension = stream_extension
    provider.extract = extract
    provider.audio = audio

    response = await _save(client, quality="HI_RES_LOSSLESS", require_lossless=True)

    assert response.status_code == status
    if status == 200:
        assert provider.files() == {"Track.flac": audio + b"|tidal:8"}
        return
    assert provider.files() == {}
    assert response.json() == (
        {"detail": {"code": "lossless_unavailable"}}
        if status == 409
        else {"error": "Download failed"}
    )


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg is required for real audio")
@pytest.mark.parametrize(("encoder", "codec"), [("aac", "aac"), ("flac", "flac"), (None, None)])
def test_codec_probe_reads_the_delivered_container(
    tmp_path: Path, encoder: str | None, codec: str | None
) -> None:
    import tidal_song_downloads

    audio = tmp_path / "audio.mp4"
    audio.write_bytes(b"not audio")
    if encoder is not None:
        subprocess.run(  # noqa: S603 -- code-owned ffmpeg arguments
            [
                *("ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "anullsrc"),
                *("-t", "0.2", "-c:a", encoder, "-strict", "-2", str(audio)),
            ],
            check=True,
            timeout=30,
        )
    # A failed extraction leaves the container under the FLAC name.
    staged = audio.rename(tmp_path / "audio.flac") if encoder is not None else audio

    assert tidal_song_downloads._probe_audio_codec(staged) == codec


@pytest.mark.parametrize(
    ("extract", "name"),
    [(_converted(".flac"), "Track.flac"), (_converted(".m4a"), "Track.m4a")],
)
async def test_song_is_saved_with_the_codec_that_was_delivered(
    client: AsyncClient, provider: _Provider, extract: Callable[[Path], Path], name: str
) -> None:
    provider.extension = ".flac"
    provider.extract = extract

    assert (await _save(client, quality="LOSSLESS")).status_code == 200
    assert provider.files() == {name: b"new|tidal:8"}


@pytest.mark.parametrize("stage", ["segments", "duration"])
async def test_incomplete_audio_is_a_retryable_failure(
    client: AsyncClient, provider: _Provider, monkeypatch: pytest.MonkeyPatch, stage: str
) -> None:
    """A transport failure must not look like a track without lossless audio."""
    import app
    import tidal_segments

    from services.common.audio_completeness import IncompleteAudioError

    def fail_segments(_urls: list[str], output: BinaryIO) -> None:
        output.write(b"first segment")
        raise tidal_segments.SegmentDownloadError("Audio segment 2 of 2 failed")

    def reject_audio(_path: Path, _seconds: int | None) -> None:
        raise IncompleteAudioError("short")

    provider.extract = _converted(".m4a")
    if stage == "segments":
        monkeypatch.setattr(app, "write_audio_segments", fail_segments)
    else:
        monkeypatch.setattr(app, "require_complete_audio", reject_audio)

    response = await _save(client, quality="LOSSLESS", require_lossless=True)

    assert response.status_code == 500
    assert response.json() == {"error": "Download failed"}
    assert list(provider.root.iterdir()) == []


async def test_song_fails_closed_without_safe_publication(
    client: AsyncClient,
    provider: _Provider,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    from services.common import library_publish

    def refuse(*_args: Any, **_kwargs: Any) -> None:
        raise library_publish.NoSafePublishError

    monkeypatch.setattr(library_publish, "publish_without_replacing", refuse)

    response = await _save(client)

    assert response.status_code == 409
    assert response.json() == {"detail": {"code": "no_safe_publish"}}
    assert provider.files() == {}
    assert "track_id=8" in caplog.text


async def test_song_rejects_a_template_that_leaves_the_library(
    client: AsyncClient, provider: _Provider, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    monkeypatch.setattr(app, "format_template", lambda **_kwargs: "../outside/Track")

    assert (await _save(client)).status_code == 500
    assert provider.fetches == 0
    assert not (provider.root.parent / "outside").exists()
