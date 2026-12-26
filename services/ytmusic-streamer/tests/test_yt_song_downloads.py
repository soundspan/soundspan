"""Behavioral coverage for single YouTube Music song lookup and downloads."""

from __future__ import annotations

import asyncio
import os
import threading
import time
import types
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from httpx import AsyncClient

pytestmark = pytest.mark.anyio

SONG_ID = "songATV0001"
LISTING_ID = "listingOMV1"
SONG = "/yt/download/song"


def _album_track(video_id: str | None, title: str, number: int, seconds: int) -> dict[str, Any]:
    return {
        "videoId": video_id,
        "title": title,
        "artists": [{"name": "Artist"}, {"name": "Guest"}],
        "trackNumber": number,
        "duration_seconds": seconds,
    }


class _PublicClient:
    """Answer the two public browse calls that a song lookup makes."""

    def __init__(self) -> None:
        self.queue: Any = {
            "tracks": [
                {
                    "videoId": SONG_ID,
                    "title": "Weird  Song",
                    "length": "3:07",
                    "album": {"name": "Album", "id": "MPREalbum"},
                }
            ]
        }
        self.album: Any = {
            "title": "Album",
            "artists": [{"name": "Artist"}],
            "year": "2007",
            "tracks": [
                _album_track("otherVideo1", "Opener", 1, 200),
                _album_track(LISTING_ID, "weird song", 2, 187),
            ],
        }

    def get_watch_playlist(self, *, videoId: str, limit: int) -> Any:
        assert (videoId, limit) == (SONG_ID, 1)
        return self.queue

    def get_album(self, browse_id: str) -> Any:
        assert browse_id == "MPREalbum"
        return self.album


@pytest.fixture()
def public(monkeypatch: pytest.MonkeyPatch) -> _PublicClient:
    import app

    public_client = _PublicClient()
    monkeypatch.setattr(app, "_get_public_ytmusic", lambda _strategy: public_client)
    return public_client


async def test_song_lookup_finds_the_album_track_by_title(
    client: AsyncClient, public: _PublicClient
) -> None:
    response = await client.get(f"/yt/song/{SONG_ID}")

    assert response.status_code == 200
    assert response.json() == {
        "video_id": SONG_ID,
        "title": "weird song",
        "artists": ["Artist", "Guest"],
        "album_browse_id": "MPREalbum",
        "album_title": "Album",
        "album_artist": "Artist",
        "year": "2007",
        "track_number": 2,
        "duration": 187,
    }


@pytest.mark.parametrize(
    ("tracks", "expected_number"),
    [
        pytest.param(
            [
                _album_track(SONG_ID, "Renamed", 4, 10),
                _album_track(LISTING_ID, "Weird Song", 5, 187),
            ],
            4,
            id="same-video-id-first",
        ),
        pytest.param(
            [
                _album_track(SONG_ID, "Weird Song (Edit)", 1, 236),
                _album_track(SONG_ID, "Weird Song", 2, 187),
            ],
            2,
            id="one-video-id-listed-for-several-tracks",
        ),
        pytest.param(
            [
                _album_track("shortCut001", "Weird Song", 1, 150),
                _album_track(LISTING_ID, "Weird Song", 2, 190),
            ],
            2,
            id="duplicate-titles-by-duration",
        ),
        pytest.param(
            [
                _album_track("firstCut001", "Weird Song", 1, 186),
                _album_track(LISTING_ID, "Weird Song", 2, 188),
            ],
            None,
            id="duplicate-titles-with-similar-durations",
        ),
        pytest.param(
            [
                _album_track("firstCut001", "Weird Song", 1, 183),
                _album_track(LISTING_ID, "Weird Song", 2, 191),
            ],
            None,
            id="duplicate-titles-with-other-durations",
        ),
        pytest.param(
            [_album_track(LISTING_ID, "Weird Song (Live)", 1, 187)], None, id="other-title"
        ),
    ],
)
async def test_song_lookup_never_guesses_the_album_track(
    client: AsyncClient,
    public: _PublicClient,
    tracks: list[dict[str, Any]],
    expected_number: int | None,
) -> None:
    public.album["tracks"] = tracks

    response = await client.get(f"/yt/song/{SONG_ID}")

    if expected_number is None:
        assert response.status_code == 404
    else:
        assert response.status_code == 200
        assert response.json()["track_number"] == expected_number


@pytest.mark.parametrize(
    "tracks",
    [
        pytest.param([{"videoId": SONG_ID, "title": "DJ set", "album": None}], id="pasted-video"),
        pytest.param(
            [{"videoId": "another0001", "title": "Next", "album": {"id": "MPREalbum"}}],
            id="another-video",
        ),
        pytest.param([], id="nothing-playable"),
    ],
)
async def test_song_lookup_rejects_a_video_that_is_not_a_catalog_song(
    client: AsyncClient, public: _PublicClient, tracks: list[dict[str, Any]]
) -> None:
    public.queue = {"tracks": tracks}

    response = await client.get(f"/yt/song/{SONG_ID}")

    assert response.status_code == 404
    assert response.json() == {"error": "not_a_catalog_song"}


@pytest.mark.parametrize("method_name", ["get_watch_playlist", "get_album"])
@pytest.mark.parametrize("failure", ["raises", "times-out", "malformed"])
async def test_song_lookup_reports_an_upstream_failure_as_502(
    client: AsyncClient,
    public: _PublicClient,
    monkeypatch: pytest.MonkeyPatch,
    method_name: str,
    failure: str,
) -> None:
    import app

    def fail(*_args: Any, **_kwargs: Any) -> Any:
        if failure == "raises":
            raise RuntimeError("provider outage")
        if failure == "times-out":
            time.sleep(0.2)
        return {}

    monkeypatch.setattr(app, "BROWSE_TIMEOUT", 0.05 if failure == "times-out" else 5)
    monkeypatch.setattr(public, method_name, fail)

    assert (await client.get(f"/yt/song/{SONG_ID}")).status_code == 502


@pytest.mark.parametrize("video_id", ["short", "twelveChars1", "bad.char.id"])
async def test_song_routes_reject_an_invalid_video_id(client: AsyncClient, video_id: str) -> None:
    assert (await client.get(f"/yt/song/{video_id}")).status_code == 400
    assert (await client.post(SONG, json={"video_id": video_id})).status_code == 400


@pytest.mark.parametrize("option", [{"format": "wav"}, {"quality": "ULTRA"}])
async def test_song_download_rejects_unknown_options(
    client: AsyncClient, option: dict[str, str]
) -> None:
    assert (await client.post(SONG, json={"video_id": SONG_ID, **option})).status_code == 422


def _read_identity(path: Path) -> str | None:
    """Read the identity that the fake tagger appends to audio bytes."""
    _audio, marker, identity = path.read_bytes().partition(b"|ytmusic:")
    return identity.decode() if marker else None


@pytest.fixture()
def library(
    public: _PublicClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> types.SimpleNamespace:
    """Download into a temporary library with a fake extractor and tagger."""
    import app
    import yt_dlp

    state = types.SimpleNamespace(
        root=tmp_path, fetched=[], staged=[], clients=[], tags=[], checked=[], on_fetch=None
    )

    class Extractor:
        def __init__(self, options: dict[str, Any]) -> None:
            self.output = Path(str(options["outtmpl"]).replace("%(ext)s", "mp3"))
            state.clients.append(options["extractor_args"]["youtube"]["player_client"])

        def __enter__(self) -> Extractor:
            return self

        def __exit__(self, *_args: object) -> None:
            return None

        def extract_info(self, url: str, *, download: bool) -> dict[str, Any]:
            assert download
            state.fetched.append(url.rsplit("=", maxsplit=1)[-1])
            state.staged.append(self.output)
            self.output.write_bytes(b"new")
            if state.on_fetch is not None:
                state.on_fetch()
            return {"id": "ignored"}

    def stamp(filepath: str, tags: dict[str, str], _logger: object) -> None:
        state.tags.append(tags)
        path = Path(filepath)
        path.write_bytes(path.read_bytes() + b"|" + tags["comment"].encode())

    monkeypatch.setattr(yt_dlp, "YoutubeDL", Extractor)
    monkeypatch.setattr(app, "_extract_pacer", types.SimpleNamespace(wait=lambda: 0.0))
    monkeypatch.setattr(app, "_stamp_audio_tags", stamp)
    monkeypatch.setattr(app, "_read_embedded_video_id", _read_identity)
    monkeypatch.setattr(app, "MUSIC_PATH", tmp_path)
    monkeypatch.setattr(
        app,
        "require_complete_audio",
        lambda _path, seconds, tolerance: state.checked.append((seconds, tolerance)),
    )
    return state


async def _finish_download(client: AsyncClient) -> dict[str, Any]:
    """Start one song job and return its terminal status."""
    created = await client.post(SONG, json={"video_id": SONG_ID})
    assert created.status_code == 200
    assert set(created.json()) == {"job_id", "status"}
    async with asyncio.timeout(5):
        while True:
            response = await client.get(f"{SONG}/{created.json()['job_id']}")
            assert response.status_code == 200
            job: dict[str, Any] = response.json()
            if job["status"] in {"completed", "failed", "cancelled"}:
                return job
            await asyncio.sleep(0.01)


def _library_files(root: Path) -> dict[str, bytes]:
    return {
        path.relative_to(root).as_posix(): path.read_bytes()
        for path in root.rglob("*")
        if path.is_file()
    }


async def test_song_download_fetches_the_requested_video_and_stores_the_listing_id(
    client: AsyncClient, library: types.SimpleNamespace
) -> None:
    job = await _finish_download(client)

    created_at = job.pop("created_at")
    assert isinstance(created_at, float)
    assert len(job.pop("job_id")) == 32
    assert job == {
        "video_id": SONG_ID,
        "status": "completed",
        "progress_pct": 100.0,
        "relative_path": "Artist/Album/02. weird song.mp3",
        "existing_file": None,
        "title": "weird song",
        "error": None,
    }
    assert library.fetched == [SONG_ID]
    assert library.checked == [(187, 2.0)]
    assert _library_files(library.root) == {
        "Artist/Album/02. weird song.mp3": f"new|ytmusic:{LISTING_ID}".encode()
    }
    assert library.tags == [
        {
            "artist": "Artist, Guest",
            "album_artist": "Artist",
            "album": "Album",
            "title": "weird song",
            "track": "2",
            "date": "2007",
            "comment": f"ytmusic:{LISTING_ID}",
        }
    ]
    # The scanner skips dot directories, so it never sees the untagged file.
    assert library.staged[0].parent.name.startswith(".")


async def test_album_download_recognises_a_song_that_was_saved_alone(
    client: AsyncClient, library: types.SimpleNamespace
) -> None:
    """Both flows share files but not players: songs follow the playback policy."""
    import app

    await _finish_download(client)
    saved = _library_files(library.root)
    library.fetched.clear()
    job = app._new_yt_album_download_job("MPREalbum")

    await app._run_yt_album_download_job(job, "mp3", "HIGH", library.root)

    assert job["downloaded"] == 2
    assert library.fetched == ["otherVideo1"]
    assert library.clients == [list(app.YTMUSIC_INFO_PLAYER_CLIENTS), app.YT_PLAYER_CLIENTS]
    files = _library_files(library.root)
    assert files.pop("Artist/Album/01. Opener.mp3")
    assert files == saved


@pytest.mark.parametrize(
    ("payload", "existing_file"),
    [
        pytest.param(b"curated", "other_file", id="unidentified"),
        pytest.param(f"old|ytmusic:{LISTING_ID}".encode(), "same_track", id="same-id"),
    ],
)
@pytest.mark.parametrize("appears_during_download", [False, True])
async def test_song_download_keeps_a_library_file(
    client: AsyncClient,
    library: types.SimpleNamespace,
    payload: bytes,
    existing_file: str,
    appears_during_download: bool,
) -> None:
    relative_path = "Artist/Album/02. weird song.mp3"

    def store() -> None:
        target = library.root / relative_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(payload)

    if appears_during_download:
        library.on_fetch = store
    else:
        store()

    job = await _finish_download(client)

    assert (job["status"], job["existing_file"]) == ("completed", existing_file)
    assert job["relative_path"] == relative_path
    assert _library_files(library.root) == {relative_path: payload}
    assert library.fetched == ([SONG_ID] if appears_during_download else [])


async def test_song_download_saves_beside_a_different_known_song(
    client: AsyncClient, library: types.SimpleNamespace
) -> None:
    album = library.root / "Artist" / "Album"
    album.mkdir(parents=True)
    (album / "02. weird song.mp3").write_bytes(b"old|ytmusic:another0001")

    job = await _finish_download(client)

    saved_path = f"Artist/Album/02. weird song [{LISTING_ID}].mp3"
    assert (job["relative_path"], job["existing_file"]) == (saved_path, None)
    assert _library_files(library.root) == {
        "Artist/Album/02. weird song.mp3": b"old|ytmusic:another0001",
        saved_path: f"new|ytmusic:{LISTING_ID}".encode(),
    }


async def test_song_download_uses_the_requested_id_when_the_listing_has_none(
    client: AsyncClient, public: _PublicClient, library: types.SimpleNamespace
) -> None:
    public.album["tracks"] = [_album_track(None, "Weird Song", 2, 187)]

    job = await _finish_download(client)

    assert job["status"] == "completed"
    assert library.tags[0]["comment"] == f"ytmusic:{SONG_ID}"


async def test_song_job_fails_for_a_pasted_video(
    client: AsyncClient, public: _PublicClient, library: types.SimpleNamespace
) -> None:
    public.queue = {"tracks": [{"videoId": SONG_ID, "title": "DJ set", "album": None}]}

    job = await _finish_download(client)

    assert (job["status"], job["error"]) == ("failed", "not_a_catalog_song")
    assert job["relative_path"] is None
    assert os.listdir(library.root) == []


async def test_song_job_failure_leaves_no_file_and_hides_provider_secrets(
    client: AsyncClient, library: types.SimpleNamespace
) -> None:
    def interrupt() -> None:
        raise RuntimeError("timeout cookie=private-marker")

    library.on_fetch = interrupt

    job = await _finish_download(client)

    assert job["status"] == "failed"
    assert job["error"].startswith("Song download failed: RuntimeError: timeout")
    assert "private-marker" not in str(job)
    assert _library_files(library.root) == {}


@pytest.mark.parametrize(
    ("listing_id", "listed_seconds", "expected"),
    [
        pytest.param(SONG_ID, 200, (200, 2.0), id="same-video"),
        pytest.param(LISTING_ID, 200, (200, 50.0), id="title-match"),
        pytest.param(LISTING_ID, 4, (4, 2.0), id="short-title-match"),
        pytest.param(LISTING_ID, None, (None, 2.0), id="no-duration-anywhere"),
    ],
)
async def test_song_length_falls_back_to_the_album_listing(
    client: AsyncClient,
    public: _PublicClient,
    library: types.SimpleNamespace,
    listing_id: str,
    listed_seconds: int | None,
    expected: tuple[int | None, float],
) -> None:
    """A title match can be the music video, so only a clearly shorter file is rejected."""
    del public.queue["tracks"][0]["length"]
    track = _album_track(listing_id, "Weird Song", 2, 0)
    public.album["tracks"] = [{**track, "duration_seconds": listed_seconds}]

    assert (await _finish_download(client))["status"] == "completed"
    assert library.checked == [expected]


async def test_song_job_fails_when_audio_is_missing(
    client: AsyncClient, library: types.SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    from services.common.audio_completeness import IncompleteAudioError

    def reject(_path: Path, _seconds: int | None, _tolerance: float) -> None:
        raise IncompleteAudioError("short")

    monkeypatch.setattr(app, "require_complete_audio", reject)

    job = await _finish_download(client)

    assert job["status"] == "failed"
    assert job["error"].startswith("Song download failed: IncompleteAudioError")
    assert _library_files(library.root) == {}


@pytest.mark.parametrize("is_song", [True, False], ids=["song", "album"])
async def test_only_song_extraction_fails_on_a_missing_stream_fragment(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, is_song: bool
) -> None:
    """Run the installed yt-dlp against a local HLS stream without its second fragment."""
    import app
    import yt_dlp

    def answer(handler: BaseHTTPRequestHandler) -> None:
        body = {
            "/a.m3u8": b"#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n1.aac\n"
            b"#EXTINF:4,\n2.aac\n#EXTINF:4,\n3.aac\n#EXT-X-ENDLIST\n",
            "/1.aac": b"one-",
            "/3.aac": b"three",
        }.get(handler.path)
        handler.send_response(404 if body is None else 200)
        handler.end_headers()
        handler.wfile.write(body or b"")

    handler_type = type(
        "Handler",
        (BaseHTTPRequestHandler,),
        {"do_GET": answer, "log_message": lambda *_args: None},
    )
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler_type)
    threading.Thread(target=server.serve_forever, daemon=True).start()

    class LocalYoutubeDL(yt_dlp.YoutubeDL):  # type: ignore[misc,no-any-unimported]
        """Replace the YouTube lookup and ffmpeg steps, and keep the real downloader."""

        def __init__(self, options: dict[str, Any]) -> None:
            super().__init__({**options, "postprocessors": [], "writethumbnail": False})

        def extract_info(self, _url: str, *, download: bool) -> Any:
            stream = {
                "id": SONG_ID,
                "title": "Song",
                "ext": "mp3",
                "protocol": "m3u8_native",
                "acodec": "mp3",
                "vcodec": "none",
                "url": f"http://127.0.0.1:{server.server_port}/a.m3u8",
            }
            return self.process_ie_result(stream, download=download)

    monkeypatch.setattr(yt_dlp, "YoutubeDL", LocalYoutubeDL)
    monkeypatch.setattr(app, "_extract_pacer", types.SimpleNamespace(wait=lambda: 0.0))
    staged = tmp_path / "audio.mp3"

    def extract() -> None:
        if is_song:
            app._extract_song({}, SONG_ID, staged, "mp3", "HIGH")
        else:
            app._extract_album_track({}, SONG_ID, staged, "mp3", "HIGH")

    try:
        if is_song:
            with pytest.raises(yt_dlp.utils.DownloadError):
                await asyncio.to_thread(extract)
            assert os.listdir(tmp_path).count(staged.name) == 0
        else:
            await asyncio.to_thread(extract)
            assert await asyncio.to_thread(staged.read_bytes) == b"one-three"
    finally:
        await asyncio.to_thread(server.shutdown)
        server.server_close()


async def test_song_job_fails_closed_without_safe_publication(
    client: AsyncClient, library: types.SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    from services.common import library_publish

    def refuse(*_args: Any, **_kwargs: Any) -> None:
        raise library_publish.NoSafePublishError

    monkeypatch.setattr(library_publish, "publish_without_replacing", refuse)

    job = await _finish_download(client)

    assert (job["status"], job["error"]) == ("failed", "no_safe_publish")
    assert job["relative_path"] is None
    assert _library_files(library.root) == {}


@pytest.mark.parametrize("fallback_enabled", [True, False])
async def test_song_download_follows_the_javascript_client_fallback_flag(
    client: AsyncClient,
    library: types.SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    fallback_enabled: bool,
) -> None:
    import app
    import ytmusic_js_fallback

    leftovers: list[bool] = []

    def fail_first_attempt() -> None:
        partial = library.staged[-1].with_suffix(".webm.part")
        leftovers.append(partial.exists())
        if len(leftovers) == 1:
            partial.write_bytes(b"another format")
            raise RuntimeError("primary clients failed")

    monkeypatch.setattr(ytmusic_js_fallback, "JS_CLIENT_FALLBACK_ENABLED", fallback_enabled)
    library.on_fetch = fail_first_attempt

    job = await _finish_download(client)

    primary = list(app.YTMUSIC_INFO_PLAYER_CLIENTS)
    if fallback_enabled:
        assert job["status"] == "completed"
        assert library.clients == [primary, list(app.YTMUSIC_INFO_FALLBACK_PLAYER_CLIENTS)]
        # yt-dlp would resume the first attempt's partial file with another format.
        assert leftovers == [False, False]
    else:
        assert job["status"] == "failed"
        assert library.clients == [primary]


@pytest.mark.parametrize("fallback_enabled", [True, False])
async def test_shutdown_during_a_song_download_installs_nothing(
    client: AsyncClient,
    library: types.SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    fallback_enabled: bool,
) -> None:
    import app
    import ytmusic_js_fallback

    monkeypatch.setattr(ytmusic_js_fallback, "JS_CLIENT_FALLBACK_ENABLED", fallback_enabled)
    library.on_fetch = app._song_tasks.close

    job = await _finish_download(client)

    assert (job["status"], job["error"]) == ("cancelled", None)
    assert library.fetched == [SONG_ID]
    assert _library_files(library.root) == {}


async def test_active_song_job_is_reused(
    client: AsyncClient, library: types.SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    release = asyncio.Event()

    async def wait(job: dict[str, Any], *_args: Any) -> None:
        await release.wait()
        job["status"] = "completed"

    monkeypatch.setattr(app, "_run_yt_song_download_job", wait)
    first = (await client.post(SONG, json={"video_id": SONG_ID})).json()
    second = (await client.post(SONG, json={"video_id": SONG_ID})).json()
    other = (await client.post(SONG, json={"video_id": "another0001"})).json()
    release.set()
    await asyncio.wait_for(app.shutdown(), 2)

    assert second["job_id"] == first["job_id"]
    assert other["job_id"] != first["job_id"]


async def test_unknown_song_job_returns_404(client: AsyncClient) -> None:
    response = await client.get(f"{SONG}/missing")

    assert response.status_code == 404
    assert response.json() == {"error": "Song download job not found"}
