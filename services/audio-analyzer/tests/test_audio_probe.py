"""Behavioral coverage for the audio check that runs before Essentia."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path
from types import ModuleType
from typing import Any

import audio_probe
import pytest

FLAC_STREAM = {"codec_name": "flac", "sample_rate": "44100", "channels": 2}


def _probe_json(**changes: Any) -> str:
    """Return ffprobe JSON for one FLAC stream with some fields replaced."""
    return json.dumps({"frames": [{"nb_samples": 4096}], "streams": [FLAC_STREAM | changes]})


def _fake_ffprobe(
    monkeypatch: pytest.MonkeyPatch,
    outcome: subprocess.CompletedProcess[str] | Exception,
) -> None:
    """Replace the ffprobe process with one fixed outcome."""

    def run(*_args: Any, **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    monkeypatch.setattr(audio_probe.shutil, "which", lambda _name: "/usr/bin/ffprobe")
    monkeypatch.setattr(audio_probe.subprocess, "run", run)


@pytest.fixture
def song(tmp_path: Path) -> str:
    """Return the path of a file that is not empty."""
    path = tmp_path / "song.flac"
    path.write_bytes(b"fLaC")
    return str(path)


def test_parse_probe_output_returns_the_first_audio_stream() -> None:
    """Convert the ffprobe strings to typed values."""
    assert audio_probe.parse_probe_output(_probe_json()) == {
        "codec": "flac",
        "sample_rate": 44100,
        "channels": 2,
    }


@pytest.mark.parametrize(
    "output",
    [
        "",
        "not json",
        "[]",
        '{"frames": [{"nb_samples": 1}], "streams": []}',
        '{"frames": [{"nb_samples": 1}], "streams": ["flac"]}',
        # A file that ends after its header has a stream but no audio frames.
        json.dumps({"frames": [], "streams": [FLAC_STREAM]}),
        # ffprobe reports a stream like this for an empty or junk .flac file.
        _probe_json(sample_rate="0", channels=0),
        _probe_json(sample_rate="0"),
        _probe_json(channels=0),
        _probe_json(sample_rate="N/A"),
        _probe_json(channels=None),
        _probe_json(codec_name=None),
    ],
)
def test_parse_probe_output_rejects_a_stream_that_cannot_play(output: str) -> None:
    """Never report a stream that would break the Essentia loader."""
    assert audio_probe.parse_probe_output(output) is None


def test_probe_rejects_an_empty_file_without_ffprobe_output(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Name the exact problem of a 0-byte file."""
    _fake_ffprobe(monkeypatch, AssertionError("ffprobe must not run"))
    empty = tmp_path / "empty.flac"
    empty.touch()

    with pytest.raises(audio_probe.AudioProbeError, match="empty"):
        audio_probe.probe_audio_stream(str(empty))


@pytest.mark.parametrize(
    ("outcome", "message"),
    [
        (subprocess.CompletedProcess([], 1, _probe_json(), "Invalid data"), "damaged"),
        (subprocess.CompletedProcess([], 0, '{"streams": []}', ""), "no readable audio"),
        (subprocess.TimeoutExpired("ffprobe", 60), "timed out"),
        (PermissionError("denied"), "PermissionError"),
    ],
)
def test_probe_reports_why_a_file_was_rejected(
    song: str,
    monkeypatch: pytest.MonkeyPatch,
    outcome: subprocess.CompletedProcess[str] | Exception,
    message: str,
) -> None:
    """Turn every ffprobe failure into one error type."""
    _fake_ffprobe(monkeypatch, outcome)

    with pytest.raises(audio_probe.AudioProbeError, match=message):
        audio_probe.probe_audio_stream(song)


def test_probe_fails_closed_without_ffprobe(song: str, monkeypatch: pytest.MonkeyPatch) -> None:
    """Do not hand an unchecked file to Essentia."""
    monkeypatch.setattr(audio_probe.shutil, "which", lambda _name: None)

    with pytest.raises(audio_probe.AudioProbeError, match="not installed"):
        audio_probe.probe_audio_stream(song)


@pytest.mark.parametrize(
    ("codec", "channels", "expected"),
    [
        ("flac", 2, True),
        ("mp3", 1, True),
        ("eac3", 2, True),
        ("pcm_s24le", 2, True),
        ("eac3", 6, False),
        ("opus", 2, False),
        ("speex", 1, False),
        ("adpcm_ms", 2, False),
        ("pcm_s64le", 2, False),
    ],
)
def test_essentia_supports_its_own_codecs_up_to_stereo(
    codec: str,
    channels: int,
    expected: bool,
) -> None:
    """Keep every file that Essentia cannot read away from its loader."""
    stream: audio_probe.AudioStream = {
        "codec": codec,
        "sample_rate": 48000,
        "channels": channels,
    }
    assert audio_probe.essentia_supports(stream) is expected


@pytest.mark.skipif(shutil.which("ffprobe") is None, reason="ffprobe is not installed")
@pytest.mark.parametrize("name", ["junk.flac", "junk.mp3", "junk.m4a"])
def test_real_ffprobe_rejects_junk(tmp_path: Path, name: str) -> None:
    """Reject bytes that are not audio, whatever the file is called."""
    path = tmp_path / name
    path.write_bytes(bytes(2000))

    with pytest.raises(audio_probe.AudioProbeError):
        audio_probe.probe_audio_stream(str(path))


class _FakeEssentia:
    """Record the files that reach the Essentia loader, and reject each one."""

    def __init__(self) -> None:
        self.opened: list[str] = []

    def MonoLoader(self, filename: str, **_options: int) -> None:
        """Reject a file like Essentia does when its header is wrong."""
        self.opened.append(filename)
        raise RuntimeError("could not load audio")


@pytest.fixture
def essentia(loaded_analyzer: ModuleType, monkeypatch: pytest.MonkeyPatch) -> _FakeEssentia:
    """Run queued songs through the analyzer with a fake loader and fixed loudness."""
    fake = _FakeEssentia()
    monkeypatch.setattr(loaded_analyzer, "ESSENTIA_AVAILABLE", False)
    monkeypatch.setattr(loaded_analyzer, "_process_analyzer", loaded_analyzer.AudioAnalyzer())
    monkeypatch.setattr(loaded_analyzer, "ESSENTIA_AVAILABLE", True)
    monkeypatch.setattr(loaded_analyzer, "es", fake, raising=False)
    monkeypatch.setattr(loaded_analyzer, "_resolve_music_path", lambda path: path)
    monkeypatch.setattr(loaded_analyzer, "compute_fingerprint", lambda _path: None)
    monkeypatch.setattr(
        loaded_analyzer,
        "measure_loudness",
        lambda _path, _timeout: {"loudnessLufs": -17.6, "truePeakDb": -0.7},
    )
    return fake


def test_queued_empty_file_fails_before_essentia_opens_it(
    loaded_analyzer: ModuleType,
    essentia: _FakeEssentia,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Report an empty file as failed instead of completed without values."""
    monkeypatch.setattr(audio_probe.shutil, "which", lambda _name: "/usr/bin/ffprobe")
    empty = tmp_path / "empty.flac"
    empty.touch()

    _, _, features = loaded_analyzer._analyze_track_in_process(("track-1", str(empty)))

    assert features == {"_error": "Audio file is empty (0 bytes)"}
    assert essentia.opened == []


@pytest.mark.parametrize(("codec", "channels"), [("opus", 2), ("eac3", 6)])
def test_queued_song_that_essentia_does_not_support_keeps_its_loudness(
    loaded_analyzer: ModuleType,
    essentia: _FakeEssentia,
    song: str,
    monkeypatch: pytest.MonkeyPatch,
    codec: str,
    channels: int,
) -> None:
    """Complete good Opus and surround songs without the Essentia features."""
    output = _probe_json(codec_name=codec, channels=channels)
    _fake_ffprobe(monkeypatch, subprocess.CompletedProcess([], 0, output, ""))

    _, _, features = loaded_analyzer._analyze_track_in_process(("track-1", song))

    assert "_error" not in features
    assert features["loudnessLufs"] == -17.6
    assert features["bpm"] is None
    assert essentia.opened == []


def test_queued_song_that_essentia_rejects_fails(
    loaded_analyzer: ModuleType,
    essentia: _FakeEssentia,
    song: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Do not complete a supported song that could not be loaded."""
    _fake_ffprobe(monkeypatch, subprocess.CompletedProcess([], 0, _probe_json(), ""))

    _, _, features = loaded_analyzer._analyze_track_in_process(("track-1", song))

    assert features == {"_error": "could not load audio"}
    assert essentia.opened == [song]
