"""Check an audio file with ffprobe before Essentia opens it.

Essentia can crash the whole process when its loader rejects a file late: its cleanup
then frees a packet that it never initialized. A stream without a sample rate or
channels, such as an empty file, and a codec that Essentia cannot decode both cause it.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from typing import TypedDict

PROBE_TIMEOUT_SECONDS = 60
ESSENTIA_MAX_CHANNELS = 2

# The decoders that Essentia builds into its wheels, by ffprobe codec name.
# Source: FFMPEG_AUDIO_FLAGS in packaging/build_config.sh of MTG/essentia.
ESSENTIA_CODECS = frozenset(
    {
        "aac",
        "aac_latm",
        "ac3",
        "alac",
        "ape",
        "atrac1",
        "atrac3",
        "eac3",
        "flac",
        "gsm",
        "gsm_ms",
        "mp1",
        "mp2",
        "mp3",
        "mp3adu",
        "mp3on4",
        "mp4als",
        "musepack7",
        "musepack8",
        "pcm_alaw",
        "pcm_bluray",
        "pcm_dvd",
        "pcm_f32be",
        "pcm_f32le",
        "pcm_f64be",
        "pcm_f64le",
        "pcm_lxf",
        "pcm_mulaw",
        "pcm_s8",
        "pcm_s8_planar",
        "pcm_s16be",
        "pcm_s16be_planar",
        "pcm_s16le",
        "pcm_s16le_planar",
        "pcm_s24be",
        "pcm_s24daud",
        "pcm_s24le",
        "pcm_s24le_planar",
        "pcm_s32be",
        "pcm_s32le",
        "pcm_s32le_planar",
        "pcm_u8",
        "pcm_u16be",
        "pcm_u16le",
        "pcm_u24be",
        "pcm_u24le",
        "pcm_u32be",
        "pcm_u32le",
        "ra_144",
        "ra_288",
        "ralf",
        "shorten",
        "tak",
        "truehd",
        "tta",
        "vorbis",
        "wavpack",
        "wmalossless",
        "wmapro",
        "wmav1",
        "wmav2",
        "wmavoice",
    }
)


class AudioProbeError(RuntimeError):
    """Explain why a file cannot be analyzed."""


class AudioStream(TypedDict):
    """The first audio stream of a readable file."""

    codec: str
    sample_rate: int
    channels: int


def _positive_int(value: object) -> int | None:
    """Parse a positive whole number from an ffprobe field."""
    if isinstance(value, bool) or not isinstance(value, (int, str)):
        return None
    try:
        parsed = int(value)
    except ValueError:
        return None
    return parsed if parsed > 0 else None


def parse_probe_output(output: str) -> AudioStream | None:
    """Return the first audio stream if it has a usable format and decodes."""
    try:
        payload: object = json.loads(output)
    except json.JSONDecodeError:
        return None
    if not isinstance(payload, dict) or not payload.get("frames"):
        return None
    streams = payload.get("streams")
    if not isinstance(streams, list) or not streams or not isinstance(streams[0], dict):
        return None
    codec = streams[0].get("codec_name")
    sample_rate = _positive_int(streams[0].get("sample_rate"))
    channels = _positive_int(streams[0].get("channels"))
    if not isinstance(codec, str) or not codec or sample_rate is None or channels is None:
        return None
    return {"codec": codec, "sample_rate": sample_rate, "channels": channels}


def _run_ffprobe(ffprobe_path: str, file_path: str) -> str:
    """Return the JSON description of the first audio stream and the frames of 10 packets."""
    completed = subprocess.run(  # noqa: S603 -- fixed executable and arguments
        [
            ffprobe_path,
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-read_intervals",
            "%+#10",
            "-show_entries",
            "stream=codec_name,sample_rate,channels:frame=nb_samples",
            "-of",
            "json",
            "-i",
            file_path,
        ],
        check=False,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        stdin=subprocess.DEVNULL,
        timeout=PROBE_TIMEOUT_SECONDS,
    )
    return completed.stdout if completed.returncode == 0 else ""


def probe_audio_stream(file_path: str) -> AudioStream:
    """Return the first audio stream, or raise AudioProbeError if none is readable."""
    ffprobe_path = shutil.which("ffprobe")
    if ffprobe_path is None:
        raise AudioProbeError("Cannot check the audio file: ffprobe is not installed")
    try:
        if os.path.getsize(file_path) == 0:
            raise AudioProbeError("Audio file is empty (0 bytes)")
        output = _run_ffprobe(ffprobe_path, file_path)
    except subprocess.TimeoutExpired as error:
        raise AudioProbeError(
            f"Audio file check timed out after {PROBE_TIMEOUT_SECONDS} seconds"
        ) from error
    except OSError as error:
        raise AudioProbeError(f"Cannot check the audio file: {type(error).__name__}") from error
    stream = parse_probe_output(output)
    if stream is None:
        raise AudioProbeError("Audio file is damaged or has no readable audio")
    return stream


def essentia_supports(stream: AudioStream) -> bool:
    """Tell whether Essentia can read this codec and number of channels."""
    return stream["codec"] in ESSENTIA_CODECS and stream["channels"] <= ESSENTIA_MAX_CHANNELS
