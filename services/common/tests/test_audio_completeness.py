"""Behavioral coverage for rejecting audio with missing content."""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

from services.common.audio_completeness import IncompleteAudioError, require_complete_audio

_FFMPEG = shutil.which("ffmpeg")
pytestmark = pytest.mark.skipif(_FFMPEG is None, reason="ffmpeg is required for real audio")


def _boxes(data: bytes) -> list[tuple[bytes, bytes]]:
    """Split an MP4 file into its top-level boxes."""
    boxes: list[tuple[bytes, bytes]] = []
    while data:
        size = int.from_bytes(data[:4], "big")
        boxes.append((data[4:8], data[:size]))
        data = data[size:]
    return boxes


def _fragmented_flac(path: Path, missing_fragment: int | None) -> None:
    """Write 20 seconds of FLAC in 4-second MP4 fragments, optionally without one."""
    assert _FFMPEG is not None
    subprocess.run(  # noqa: S603 -- resolved ffmpeg path and code-owned arguments
        [
            *(_FFMPEG, "-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=r=44100"),
            *("-t", "20", "-c:a", "flac", "-strict", "-2", "-frag_duration", "4000000"),
            *("-movflags", "frag_keyframe+empty_moov+default_base_moof", str(path)),
        ],
        check=True,
        timeout=30,
    )
    if missing_fragment is None:
        return
    boxes = _boxes(path.read_bytes())
    start = [i for i, (kind, _box) in enumerate(boxes) if kind == b"moof"][missing_fragment]
    path.write_bytes(
        b"".join(box for i, (_kind, box) in enumerate(boxes) if i - start not in (0, 1))
    )


@pytest.mark.parametrize("expected_seconds", [18, 20, 21, 22, None])
def test_complete_audio_is_accepted(tmp_path: Path, expected_seconds: int | None) -> None:
    """Providers round the duration, and some do not report one."""
    audio = tmp_path / "audio.mp4"
    _fragmented_flac(audio, None)

    require_complete_audio(audio, expected_seconds)


@pytest.mark.parametrize("missing_fragment", [2, -1], ids=["middle", "last"])
@pytest.mark.parametrize("remuxed", [False, True])
def test_audio_without_one_fragment_is_rejected(
    tmp_path: Path, missing_fragment: int, remuxed: bool
) -> None:
    """A hole in the middle keeps the container duration, so samples must be counted."""
    audio = tmp_path / "audio.mp4"
    _fragmented_flac(audio, missing_fragment)
    if remuxed:
        assert _FFMPEG is not None
        source, audio = audio, tmp_path / "audio.flac"
        subprocess.run(  # noqa: S603 -- resolved ffmpeg path and code-owned arguments
            [_FFMPEG, "-loglevel", "error", "-i", str(source), "-c", "copy", str(audio)],
            check=True,
            timeout=30,
        )

    with pytest.raises(IncompleteAudioError):
        require_complete_audio(audio, 20)


@pytest.mark.parametrize("expected_seconds", [20, None])
@pytest.mark.parametrize("payload", [b"", b"<html>Service Unavailable</html>"])
def test_undecodable_audio_is_rejected(
    tmp_path: Path, payload: bytes, expected_seconds: int | None
) -> None:
    audio = tmp_path / "audio.flac"
    audio.write_bytes(payload)

    with pytest.raises(IncompleteAudioError):
        require_complete_audio(audio, expected_seconds)
