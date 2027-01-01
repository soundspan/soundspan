"""TIDAL album downloads over real HTTP, checked with real ffmpeg and real tags."""

from __future__ import annotations

import asyncio
import errno
import json
import os
import shutil
import subprocess
import sys
import threading
import types
from base64 import b64decode, b64encode
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from httpx import AsyncClient

pytestmark = [
    pytest.mark.anyio,
    pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg is required for real audio"),
]

ALBUM = "Artist/Album"
SECONDS = 6
ERROR_PAGE = b"<html><title>403 Forbidden</title></html>"
KEPT = ".soundspan-replaced"
# A scripted status for an answer that never comes.
STALL = 0


def _ffmpeg(*arguments: str) -> None:
    subprocess.run(  # noqa: S603 -- code-owned ffmpeg arguments
        ["ffmpeg", "-nostdin", "-y", "-loglevel", "error", *arguments],  # noqa: S607
        check=True,
        timeout=30,
    )


def _tone(path: Path, seconds: int, *codec: str) -> bytes:
    source = f"sine=frequency=440:sample_rate=44100:duration={seconds}"
    _ffmpeg("-f", "lavfi", "-i", source, *codec, str(path))
    return path.read_bytes()


@pytest.fixture(scope="module")
def audio(tmp_path_factory: pytest.TempPathFactory) -> dict[str, bytes]:
    """Encode each kind of answer once."""
    folder = tmp_path_factory.mktemp("audio")
    fragments = ("-movflags", "+frag_keyframe+empty_moov+default_base_moof")
    video = folder / "video.mp4"
    _ffmpeg("-f", "lavfi", "-i", "color=size=64x64:duration=1", "-c:v", "mpeg4", str(video))
    return {
        "video": video.read_bytes(),
        "flac": _tone(folder / "full.flac", SECONDS),
        "short": _tone(folder / "short.flac", SECONDS - 3),
        "aac": _tone(folder / "full.m4a", SECONDS, "-c:a", "aac"),
        "flac-in-mp4": _tone(
            folder / "flac.mp4", SECONDS, "-c:a", "flac", "-strict", "-2", *fragments
        ),
    }


class _Cdn:
    """Serve one scripted answer for each track number."""

    def __init__(self) -> None:
        self.answers: dict[int, tuple[int, bytes, int | None]] = {}
        self.requests: list[int] = []
        self.on_request: Callable[[], object] = lambda: None
        self.closing = threading.Event()
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                number = int(self.path.strip("/"))
                owner.requests.append(number)
                owner.on_request()
                status, body, declared = owner.answers[number]
                if status == STALL:
                    owner.closing.wait(30)
                    return
                self.send_response(status)
                self.send_header("Content-Length", str(declared or len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:
                return

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def url(self, number: int) -> str:
        return f"http://127.0.0.1:{self._server.server_port}/{number}"

    def close(self) -> None:
        self.closing.set()
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


class _Tidal:
    """Describe an album of three tracks whose audio comes from the local CDN."""

    def __init__(self, cdn: _Cdn) -> None:
        self._cdn = cdn
        self.codec = "flac"

    def get_track(self, track_id: int) -> Any:
        return types.SimpleNamespace(
            id=track_id,
            isrc="X",
            title=f"Track {track_id}",
            duration=SECONDS,
            album=types.SimpleNamespace(id=22),
            artists=[types.SimpleNamespace(name="Artist")],
        )

    def get_album(self, _album_id: int) -> Any:
        return types.SimpleNamespace(title="Album", cover=None, releaseDate=None)

    def get_album_items(self, _album_id: int, **_page: int) -> Any:
        items = [types.SimpleNamespace(item=self.get_track(number)) for number in (1, 2, 3)]
        return types.SimpleNamespace(items=items, totalNumberOfItems=3)

    def get_track_stream(self, *, track_id: int, quality: str) -> Any:
        manifest = {"codecs": self.codec, "urls": [self._cdn.url(track_id)]}
        return types.SimpleNamespace(
            audioQuality=quality,
            manifestMimeType="application/vnd.tidal.bts",
            manifest=b64encode(json.dumps(manifest).encode()).decode(),
        )


def _parse_stream(stream: Any) -> tuple[list[str], str]:
    manifest = json.loads(b64decode(stream.manifest))
    return manifest["urls"], ".flac" if manifest["codecs"] == "flac" else ".m4a"


def _write_tags(*, path: Path, comment: str, **_tags: Any) -> None:
    """Write the identity with mutagen, in the fields that tiddl uses."""
    from mutagen.easymp4 import EasyMP4
    from mutagen.flac import FLAC

    tags: Any = FLAC(path) if path.suffix == ".flac" else EasyMP4(path)
    tags["comment"] = comment
    tags.save()


def _extract_flac(source: Path) -> Path:
    """Extract as tiddl does: keep another codec as .m4a and fail on anything else."""
    import app

    if app._probe_audio_codec(source) not in {"flac", None}:
        return source.replace(source.with_suffix(".m4a"))
    partial = source.with_suffix(".tmp.flac")
    try:
        _ffmpeg("-i", str(source), "-c", "copy", str(partial))
    except subprocess.CalledProcessError as error:
        raise _ExtractionError("ffmpeg failed") from error
    source.unlink()
    return partial.replace(source.with_suffix(".flac"))


class _ExtractionError(RuntimeError):
    """Stand for the error that tiddl raises when ffmpeg fails."""


@pytest.fixture()
def cdn(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[_Cdn]:
    import app
    import tidal_segments

    server = _Cdn()
    tidal = _Tidal(server)
    ffmpeg = types.ModuleType("tiddl.core.utils.ffmpeg")
    ffmpeg.__dict__.update(extract_flac=_extract_flac, FFmpegError=_ExtractionError)
    monkeypatch.setitem(sys.modules, "tiddl.core.utils.ffmpeg", ffmpeg)
    monkeypatch.setenv("TIDAL_TRACK_DELAY", "0")
    monkeypatch.setattr(tidal_segments, "_RETRY_DELAYS", (0.0,))
    monkeypatch.setattr(tidal_segments, "_READ_TIMEOUT_SECONDS", 0.3)
    monkeypatch.setattr(app, "MUSIC_PATH", tmp_path)
    monkeypatch.setattr(app, "_build_api", lambda *_args: tidal)
    monkeypatch.setattr(app, "format_template", lambda **kwargs: f"{ALBUM}/{kwargs['item'].title}")
    monkeypatch.setattr(app, "parse_track_stream", _parse_stream)
    monkeypatch.setattr(app, "add_track_metadata", _write_tags)
    yield server
    server.close()


@pytest.fixture()
def good(cdn: _Cdn, audio: dict[str, bytes]) -> _Cdn:
    """Answer all three tracks with complete audio."""
    cdn.answers = dict.fromkeys((1, 2, 3), (200, audio["flac"], None))
    return cdn


async def _download(client: AsyncClient) -> Any:
    response = await client.post(
        "/download/album", json={"album_id": 22}, headers={"Authorization": "Bearer token"}
    )
    assert response.status_code == 200
    return response.json()


def _files(root: Path) -> list[str]:
    return sorted(str(path.relative_to(root)) for path in root.rglob("*") if path.is_file())


def _plays(path: Path) -> bool:
    """Decode a file independently of the code under test."""
    result = subprocess.run(  # noqa: S603 -- code-owned ffmpeg arguments
        ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-i", str(path), "-f", "null", "-"],  # noqa: S607
        capture_output=True,
        timeout=30,
    )
    return result.returncode == 0 and not result.stderr


def _store(root: Path, name: str, content: bytes, track_id: int | None = None) -> Path:
    path = root / ALBUM / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    if track_id is not None:
        _write_tags(path=path, comment=f"tidal:{track_id}")
    return path


async def test_a_good_album_is_downloaded_and_then_kept(
    client: AsyncClient, good: _Cdn, tmp_path: Path
) -> None:
    first = await _download(client)

    names = [f"{ALBUM}/Track {number}.flac" for number in (1, 2, 3)]
    assert (first["total_tracks"], first["downloaded"], first["failed"]) == (3, 3, 0)
    assert [track["relative_path"] for track in first["tracks"]] == names
    assert _files(tmp_path) == names
    assert all(_plays(tmp_path / name) for name in names)
    before = {name: (tmp_path / name).stat() for name in names}

    second = await _download(client)

    assert [track["existing_file"] for track in second["tracks"]] == ["same_track"] * 3
    assert {name: (tmp_path / name).stat().st_mtime_ns for name in names} == {
        name: state.st_mtime_ns for name, state in before.items()
    }
    assert good.requests == [1, 2, 3]


@pytest.mark.parametrize(
    "case", ["forbidden", "server-error", "cut-off-body", "short-audio", "stalled"]
)
async def test_a_bad_track_fails_alone_and_leaves_no_file(
    client: AsyncClient, good: _Cdn, audio: dict[str, bytes], tmp_path: Path, case: str
) -> None:
    good.answers[2] = {
        "forbidden": (403, ERROR_PAGE, None),
        "server-error": (500, ERROR_PAGE, None),
        "cut-off-body": (200, audio["flac"][:-999], len(audio["flac"])),
        "short-audio": (200, audio["short"], None),
        "stalled": (STALL, b"", None),
    }[case]

    result = await asyncio.wait_for(_download(client), timeout=20)

    assert (result["downloaded"], result["failed"]) == (2, 1)
    assert result["errors"] == [{"track_id": 2, "title": "Track 2", "error": "Download failed"}]
    assert _files(tmp_path) == [f"{ALBUM}/Track 1.flac", f"{ALBUM}/Track 3.flac"]


@pytest.mark.parametrize("answer", ["flac-in-mp4", "error-page"])
async def test_a_failed_flac_extraction_fails_the_track(
    client: AsyncClient,
    good: _Cdn,
    audio: dict[str, bytes],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    answer: str,
) -> None:
    def fail(_source: Path) -> Path:
        raise _ExtractionError("ffmpeg failed")

    monkeypatch.setattr(sys.modules["tiddl.core.utils.ffmpeg"], "extract_flac", fail)
    good.answers[2] = (200, audio.get(answer, ERROR_PAGE), None)

    result = await _download(client)

    assert [error["track_id"] for error in result["errors"]] == [2]
    assert f"{ALBUM}/Track 2.flac" not in _files(tmp_path)


async def test_flac_in_mp4_and_lossy_audio_keep_their_own_format(
    client: AsyncClient, good: _Cdn, audio: dict[str, bytes], tmp_path: Path
) -> None:
    """TIDAL can answer a lossless request with AAC, which is a valid download."""
    good.answers[1] = (200, audio["flac-in-mp4"], None)
    good.answers[2] = (200, audio["aac"], None)

    result = await _download(client)

    assert result["failed"] == 0
    assert _files(tmp_path) == [
        f"{ALBUM}/Track 1.flac",
        f"{ALBUM}/Track 2.m4a",
        f"{ALBUM}/Track 3.flac",
    ]
    assert (tmp_path / ALBUM / "Track 1.flac").read_bytes()[:4] == b"fLaC"


@pytest.mark.parametrize(
    "damage",
    [
        "error-page",
        "empty",
        "container-without-audio",
        "video-only",
        "cut-off",
        "header-only",
        "shortened",
    ],
)
async def test_a_retry_replaces_a_broken_file_and_keeps_the_old_one_aside(
    client: AsyncClient, good: _Cdn, audio: dict[str, bytes], tmp_path: Path, damage: str
) -> None:
    container = audio["flac-in-mp4"]
    content = {
        "error-page": ERROR_PAGE,
        "empty": b"",
        "container-without-audio": container[: container.index(b"moof") - 4] + ERROR_PAGE,
        "video-only": audio["video"],
        # Most of what is left does not decode, which has its own exit code in ffmpeg.
        "cut-off": audio["flac"][:8500],
        "header-only": audio["flac"][:100],
        "shortened": audio["short"],
    }[damage]
    path = _store(tmp_path, "Track 2.flac", content, 2 if damage == "shortened" else None)
    broken = path.read_bytes()

    result = await _download(client)

    assert (result["downloaded"], result["failed"]) == (3, 0)
    assert result["tracks"][1]["existing_file"] is None
    assert result["tracks"][1]["relative_path"] == f"{ALBUM}/Track 2.flac"
    assert _plays(path)
    assert (tmp_path / KEPT / ALBUM / "Track 2.flac").read_bytes() == broken
    assert len(_files(tmp_path)) == 4


async def test_a_broken_file_stays_when_its_replacement_fails(
    client: AsyncClient, good: _Cdn, tmp_path: Path
) -> None:
    path = _store(tmp_path, "Track 2.flac", ERROR_PAGE)
    good.answers[2] = (403, ERROR_PAGE, None)

    result = await _download(client)

    assert [error["track_id"] for error in result["errors"]] == [2]
    assert path.read_bytes() == ERROR_PAGE
    assert not (tmp_path / KEPT).exists()


async def test_a_file_that_plays_is_never_replaced(
    client: AsyncClient, good: _Cdn, audio: dict[str, bytes], tmp_path: Path
) -> None:
    """A file without a TIDAL identity can be another edit, so its length proves nothing."""
    path = _store(tmp_path, "Track 2.flac", audio["short"])

    result = await _download(client)

    assert result["tracks"][1]["existing_file"] == "other_file"
    assert path.read_bytes() == audio["short"]
    assert good.requests == [1, 3]


async def test_a_playable_file_in_the_other_format_is_kept_beside_a_broken_one(
    client: AsyncClient, good: _Cdn, audio: dict[str, bytes], tmp_path: Path
) -> None:
    _store(tmp_path, "Track 2.flac", ERROR_PAGE)
    _store(tmp_path, "Track 2.m4a", audio["aac"])

    result = await _download(client)

    assert result["tracks"][1]["relative_path"] == f"{ALBUM}/Track 2.m4a"
    assert good.requests == [1, 3]
    assert not (tmp_path / KEPT).exists()


async def test_a_file_is_kept_when_it_cannot_be_checked(
    client: AsyncClient, good: _Cdn, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No decoder and no permission say nothing about the audio."""
    path = _store(tmp_path, "Track 2.flac", ERROR_PAGE)
    monkeypatch.setenv("PATH", "")

    result = await _download(client)

    assert [track["track_id"] for track in result["tracks"]] == [2]
    assert path.read_bytes() == ERROR_PAGE


async def test_a_file_that_changes_during_the_download_is_not_moved(
    client: AsyncClient,
    good: _Cdn,
    audio: dict[str, bytes],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Another download can have repaired it. Not even a moment without its name is right."""
    path = _store(tmp_path, "Track 2.flac", ERROR_PAGE)
    good.on_request = lambda: good.requests[-1] == 2 and path.write_bytes(audio["short"])
    claims: list[Path] = []
    _before_claim(monkeypatch, path, lambda: claims.append(path))

    result = await _download(client)

    assert result["tracks"][1]["existing_file"] == "other_file"
    assert path.read_bytes() == audio["short"]
    assert not (tmp_path / KEPT).exists()
    assert claims == []


async def test_files_set_aside_earlier_are_not_overwritten(
    client: AsyncClient, good: _Cdn, tmp_path: Path
) -> None:
    _store(tmp_path / KEPT, "Track 2.flac", b"kept earlier")
    _store(tmp_path, "Track 2.flac", ERROR_PAGE)

    assert (await _download(client))["failed"] == 0

    kept = [path.read_bytes() for path in (tmp_path / KEPT).rglob("*.flac")]
    assert sorted(kept) == sorted([b"kept earlier", ERROR_PAGE])


async def test_a_broken_file_that_appears_during_the_download_is_not_a_success(
    client: AsyncClient, good: _Cdn, tmp_path: Path
) -> None:
    """Another program can still be writing it, so it stays, but it does not count."""
    good.on_request = lambda: _store(tmp_path, "Track 2.flac", ERROR_PAGE)

    result = await _download(client)

    assert [error["track_id"] for error in result["errors"]] == [2]
    assert (tmp_path / ALBUM / "Track 2.flac").read_bytes() == ERROR_PAGE


async def test_a_broken_file_gets_its_name_back_when_it_cannot_be_kept(
    client: AsyncClient, good: _Cdn, tmp_path: Path
) -> None:
    """A link could lead the old file out of the library."""
    path = _store(tmp_path, "Track 2.flac", ERROR_PAGE)
    outside = tmp_path.parent / f"{tmp_path.name}-outside"
    outside.mkdir()
    (tmp_path / KEPT).symlink_to(outside, target_is_directory=True)

    result = await _download(client)

    assert [error["track_id"] for error in result["errors"]] == [2]
    assert path.read_bytes() == ERROR_PAGE
    assert _files(tmp_path) == [f"{ALBUM}/Track {number}.flac" for number in (1, 2, 3)]
    assert list(outside.iterdir()) == []


async def test_a_broken_file_that_disappears_during_the_download_is_no_problem(
    client: AsyncClient, good: _Cdn, tmp_path: Path
) -> None:
    path = _store(tmp_path, "Track 2.flac", ERROR_PAGE)
    good.on_request = lambda: path.unlink(missing_ok=True) if good.requests[-1] == 2 else None

    result = await _download(client)

    assert result["failed"] == 0
    assert _plays(path)
    assert len(_files(tmp_path)) == 3


def _before_claim(
    monkeypatch: pytest.MonkeyPatch, path: Path, action: Callable[[], object]
) -> None:
    """Let another program act between the last look at a path and the move."""
    rename = Path.rename

    def act_first(source: Path, destination: Path) -> Path:
        if source == path:
            action()
        return rename(source, destination)

    monkeypatch.setattr(Path, "rename", act_first)


@pytest.mark.parametrize("links", [True, False])
@pytest.mark.parametrize("disguised", [False, True])
async def test_a_file_swapped_in_at_the_last_moment_gets_its_name_back(
    client: AsyncClient,
    good: _Cdn,
    audio: dict[str, bytes],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    links: bool,
    disguised: bool,
) -> None:
    """An import can even keep the size and the time of the broken file."""
    path = _store(tmp_path, "Track 2.flac", ERROR_PAGE.ljust(len(audio["short"])))
    state = path.stat()

    def swap() -> None:
        path.write_bytes(audio["short"])
        if disguised:
            os.utime(path, ns=(state.st_atime_ns, state.st_mtime_ns))

    _before_claim(monkeypatch, path, swap)
    if not links:
        _forbid_safe_publication(monkeypatch)

    result = await _download(client)

    assert result["tracks"][1]["existing_file"] == "other_file"
    assert path.read_bytes() == audio["short"]
    assert len(_files(tmp_path)) == 3


async def test_an_unfinished_import_that_arrives_at_the_last_moment_stays(
    client: AsyncClient, good: _Cdn, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """It does not play yet, but it is not the file that was inspected."""
    path = _store(tmp_path, "Track 2.flac", ERROR_PAGE)
    _before_claim(monkeypatch, path, lambda: path.write_bytes(b"fLaC and more to come"))

    result = await _download(client)

    assert [error["track_id"] for error in result["errors"]] == [2]
    assert path.read_bytes() == b"fLaC and more to come"
    assert not (tmp_path / KEPT).exists()


async def test_an_untagged_edit_swapped_in_for_a_short_tagged_file_is_kept(
    client: AsyncClient,
    good: _Cdn,
    audio: dict[str, bytes],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The length counts only for a file that still has the identity of the track."""
    path = _store(tmp_path, "Track 2.flac", audio["short"], 2)
    state = path.stat()
    edit = audio["short"].ljust(state.st_size, b"\0")

    def swap() -> None:
        path.write_bytes(edit)
        os.utime(path, ns=(state.st_atime_ns, state.st_mtime_ns))

    _before_claim(monkeypatch, path, swap)

    result = await _download(client)

    assert result["tracks"][1]["existing_file"] == "other_file"
    assert path.read_bytes() == edit
    assert not (tmp_path / KEPT).exists()


async def test_a_folder_that_became_a_link_is_not_repaired(
    client: AsyncClient, good: _Cdn, tmp_path: Path
) -> None:
    """Somebody can move the album away and leave a link while the track downloads."""
    path = _store(tmp_path, "Track 1.flac", ERROR_PAGE)
    outside = tmp_path.parent / f"{tmp_path.name}-outside"

    def move_away() -> None:
        if not outside.exists():
            path.parent.rename(outside)
            path.parent.symlink_to(outside, target_is_directory=True)

    good.on_request = move_away

    await _download(client)

    assert (outside / "Track 1.flac").read_bytes() == ERROR_PAGE
    assert not (tmp_path / KEPT).exists()


async def test_a_folder_that_became_a_link_during_the_check_keeps_its_file(
    client: AsyncClient, good: _Cdn, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import tidal_broken_files

    from services.common.audio_completeness import require_complete_audio

    path = _store(tmp_path, "Track 2.flac", ERROR_PAGE)
    outside = tmp_path.parent / f"{tmp_path.name}-outside"

    def move_away_first(checked: Path, seconds: int | None) -> None:
        if checked.parent.name.startswith(".soundspan-"):
            path.parent.rename(outside)
            path.parent.symlink_to(outside, target_is_directory=True)
        require_complete_audio(checked, seconds)

    monkeypatch.setattr(tidal_broken_files, "require_complete_audio", move_away_first)

    await _download(client)

    assert (outside / "Track 2.flac").read_bytes() == ERROR_PAGE
    assert not (tmp_path / KEPT).exists()


async def test_a_folder_that_became_a_link_receives_no_file_back(
    client: AsyncClient, good: _Cdn, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from services.common.library_publish import LibraryTarget

    path = _store(tmp_path, "Track 2.flac", ERROR_PAGE)
    outside = tmp_path.parent / f"{tmp_path.name}-outside"
    outside.mkdir()

    def link_folder_and_fail(*_args: Any, **_kwargs: Any) -> None:
        if not path.parent.is_symlink():
            shutil.rmtree(path.parent)
            path.parent.symlink_to(outside, target_is_directory=True)
        raise ValueError("Download path resolves outside MUSIC_PATH")

    monkeypatch.setattr(LibraryTarget, "publish", link_folder_and_fail)
    good.answers[1] = good.answers[3] = (403, ERROR_PAGE, None)

    await _download(client)

    assert list(outside.iterdir()) == []
    assert (tmp_path / KEPT / ALBUM / "Track 2.flac").read_bytes() == ERROR_PAGE


async def test_a_link_in_the_place_of_the_replaced_files_is_not_read_back(
    client: AsyncClient, good: _Cdn, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from services.common.library_publish import LibraryTarget

    path = _store(tmp_path, "Track 2.flac", ERROR_PAGE)
    outside = tmp_path.parent / f"{tmp_path.name}-outside"

    def redirect_and_fail(*_args: Any, **_kwargs: Any) -> None:
        if (tmp_path / KEPT).exists() and not outside.exists():
            (tmp_path / KEPT).rename(outside)
            (tmp_path / KEPT).symlink_to(outside, target_is_directory=True)
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(LibraryTarget, "publish", redirect_and_fail)

    await _download(client)

    assert (outside / ALBUM / "Track 2.flac").read_bytes() == ERROR_PAGE
    assert not path.exists()


async def test_a_link_swapped_in_at_the_last_moment_gets_its_name_back(
    client: AsyncClient, good: _Cdn, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = _store(tmp_path, "Track 2.flac", ERROR_PAGE)
    other = _store(tmp_path, "Else.flac", ERROR_PAGE)

    def swap() -> None:
        path.unlink()
        path.symlink_to("Else.flac")

    _before_claim(monkeypatch, path, swap)

    await _download(client)

    assert path.read_bytes() == other.read_bytes() == ERROR_PAGE
    assert not (tmp_path / KEPT).exists()
    assert not list((tmp_path / ALBUM).glob(".soundspan-*"))


async def test_a_broken_file_of_another_track_gets_its_name_back(
    client: AsyncClient,
    good: _Cdn,
    audio: dict[str, bytes],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = _store(tmp_path, "Track 2.flac", audio["short"], 2)
    state = path.stat()

    def swap() -> None:
        _write_tags(path=path, comment="tidal:9")
        assert path.stat().st_size == state.st_size
        os.utime(path, ns=(state.st_atime_ns, state.st_mtime_ns))

    _before_claim(monkeypatch, path, swap)

    result = await _download(client)

    assert result["tracks"][1]["relative_path"] == f"{ALBUM}/Track 2 [tidal-2].flac"
    assert path.exists()
    assert not (tmp_path / KEPT).exists()


async def test_a_broken_file_comes_back_when_another_broken_one_takes_the_place(
    client: AsyncClient, good: _Cdn, tmp_path: Path
) -> None:
    path = _store(tmp_path, "Track 2.flac", ERROR_PAGE)
    good.on_request = lambda: _store(tmp_path, "Track 2.m4a", ERROR_PAGE)

    result = await _download(client)

    assert [error["track_id"] for error in result["errors"]] == [2]
    assert path.read_bytes() == ERROR_PAGE
    assert not list((tmp_path / KEPT).rglob("*.flac"))


def _forbid_safe_publication(monkeypatch: pytest.MonkeyPatch) -> None:
    """Act like a filesystem without hard links and no-replace renames."""
    from services.common import library_publish

    def refuse(*_args: Any) -> None:
        raise OSError(errno.EOPNOTSUPP, "not supported")

    monkeypatch.setattr(os, "link", refuse)
    monkeypatch.setattr(library_publish, "_rename_without_replacing", refuse)


async def test_a_broken_file_comes_back_when_the_new_one_cannot_be_published(
    client: AsyncClient, good: _Cdn, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from services.common.library_publish import LibraryTarget

    def fail(*_args: Any, **_kwargs: Any) -> None:
        raise OSError(errno.ENOSPC, "No space left on device")

    path = _store(tmp_path, "Track 2.flac", ERROR_PAGE)
    monkeypatch.setattr(LibraryTarget, "publish", fail)

    result = await _download(client)

    assert result["failed"] == 3
    assert path.read_bytes() == ERROR_PAGE
    assert _files(tmp_path) == [f"{ALBUM}/Track 2.flac"]


async def test_a_link_to_another_library_file_is_not_repaired(
    client: AsyncClient, good: _Cdn, tmp_path: Path
) -> None:
    other = _store(tmp_path / "Somewhere", "Else.flac", ERROR_PAGE)
    link = _store(tmp_path, "Track 1.flac", b"").with_name("Track 2.flac")
    link.symlink_to(other)

    result = await _download(client)

    assert [error["track_id"] for error in result["errors"]] == [2]
    assert link.is_symlink()
    assert other.read_bytes() == ERROR_PAGE


async def test_saving_a_song_does_not_move_a_broken_file(
    client: AsyncClient, good: _Cdn, tmp_path: Path
) -> None:
    """Automatic saves promise never to change a file."""
    path = _store(tmp_path, "Track 2.flac", ERROR_PAGE)

    response = await client.post(
        "/download/song", json={"track_id": 2}, headers={"Authorization": "Bearer token"}
    )

    assert response.json()["existing_file"] == "other_file"
    assert path.read_bytes() == ERROR_PAGE
    assert good.requests == []
