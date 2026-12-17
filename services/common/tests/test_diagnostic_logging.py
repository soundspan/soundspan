"""Exercise diagnostic text and provider metadata boundaries."""

import pytest

from services.common.logging_utils import private_exception, redact_diagnostic


@pytest.mark.parametrize(
    "text",
    [
        "/music/Artist@Live.2020/01 Song.flac",
        "yt-dlp@2026.01.01",
        "Is this a bug? Yes",
        "What?!",
        "/music/A#B/01.flac",
        "C# Minor.flac",
        "Song#2.mp3 not found",
        "title=Song#2.mp3",
        "title=Why? Yes",
        "token_type=Bearer expires_in=3600",
    ],
)
def test_readable_text(text: str) -> None:
    assert redact_diagnostic(text) == text


@pytest.mark.parametrize(
    "text",
    [
        "https://host/a?SECRET",
        "host.test/a#SECRET",
        "host.test/a?SECRET",
        "Bearer SECRET",
        "SAPISIDHASH abc=SECRET",
        "host/path?SECRET",
        "Authorization: Bearer abc.SECRET.ghi",
        "token%253DSECRET",
    ],
)
def test_private_text(text: str) -> None:
    assert "SECRET" not in redact_diagnostic(text)


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        (
            "request failed for /v1/tracks/1?ip=203.0.113.9&n=NSEC&ei=EISEC",
            "request failed for /v1/tracks/1",
        ),
        ("GET /videoplayback?expire=1&ip=203.0.113.9&lsig=S1&pot=S2 403", "GET /videoplayback 403"),
        ("see videoplayback?ip=203.0.113.9&n=NSEC", "see videoplayback"),
        ("host localhost:8080?ip=203.0.113.9", "host localhost:8080"),
        ("/music/A#B/01.flac?opaque", "/music/A#B/01.flac"),
        ("track?a-1._%~[]=NSEC", "track"),
        ("Authorization: Bearer x", "Authorization: [redacted]"),
        ("Bearer id=SEC", "Bearer [redacted]"),
        ("Bearer AbC123=xyzSEC", "Bearer [redacted]"),
        ("Bearer token=abc", "Bearer [redacted]"),
        ("Bearer YWJj=", "Bearer [redacted]"),
        ("Bearer abc.def.ghi", "Bearer [redacted]"),
        ("Bearer\tSEC", "Bearer [redacted]"),
    ],
)
def test_query_and_bearer_redaction(text: str, expected: str) -> None:
    assert redact_diagnostic(text) == expected


def test_decoding() -> None:
    assert redact_diagnostic("a%00b%1Bc%0Ad%0De%C2%85f %ZZ %E9 %2525") == "a b c d e f %ZZ � %"
    assert redact_diagnostic("%252541") == "%41"
    assert redact_diagnostic("alice@example.com") == "[email]"


def test_broken_status_properties() -> None:
    class ProviderError(Exception):
        @property
        def status(self) -> int:
            raise RuntimeError("unavailable")

        status_code = status
        response = status

    assert private_exception(ProviderError()) == "ProviderError"
