"""Exercise public YouTube Music search with in-memory provider responses."""

from __future__ import annotations

import logging
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock

import pytest
from httpx import AsyncClient

MARKER = "private-search-fixture"


def compact(video: str, title: str = "Tune") -> dict[str, object]:
    """A playable compact renderer with distinct byline fields."""
    return {
        "compactVideoRenderer": {
            "videoId": video,
            "title": {"runs": [{"text": title}]},
            "shortBylineText": {"simpleText": "Artist · Record"},
            "lengthText": "1:02:03",
            "thumbnail": {"thumbnails": [{"url": "https://example.invalid/cover", "width": 80}]},
        }
    }


def card(children: list[object]) -> dict[str, object]:
    """A card yields its own track, then only its explicit contents."""
    run = {"text": "Top", "navigationEndpoint": {"watchEndpoint": {"videoId": "card"}}}
    return {
        "musicCardShelfRenderer": {
            "title": {"runs": [run]},
            "subtitle": "Author · Topic",
            "contents": children,
            "unused": compact("unreachable"),
        }
    }


def tile() -> dict[str, object]:
    """A TV metadata tile with an accessible time label."""
    values: list[object] = [
        "Artist",
        "•",
        "Record",
        "8 views",
        {"accessibility": {"accessibilityData": {"label": "1 hour, 2 minutes, 5 seconds"}}},
    ]
    items = [{"lineItemRenderer": {"text": value}} for value in values]
    line = {"lineRenderer": {"items": items}}
    return {
        "tileRenderer": {
            "navigationEndpoint": {"watchEndpoint": {"videoId": "tile"}},
            "metadata": {"tileMetadataRenderer": {"title": "Live", "lines": [line]}},
        }
    }


def public_client(monkeypatch: pytest.MonkeyPatch, response: object) -> Mock:
    """Keep all provider work offline and deterministic."""
    import app

    send = Mock(return_value=response)
    client = SimpleNamespace(_send_request=send)
    monkeypatch.setattr(app, "_get_public_ytmusic", lambda *_: client)
    monkeypatch.setattr(app, "SEARCH_MODE", "tv")
    return send


async def query(client: AsyncClient, limit: int = 20) -> list[dict[str, Any]]:
    """Read normalized results through the actual sidecar endpoint."""
    reply = await client.post(
        "/search?user_id=listener", json={"query": MARKER, "limit": limit, "filter": "songs"}
    )
    assert reply.status_code == 200
    body = reply.json()
    assert len(body["results"]) == body["total"]
    return list(body["results"])


@pytest.mark.anyio
async def test_renderers_keep_order_fields_and_requested_limit(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Keep depth-first order and legacy title, album and duration fallbacks."""
    send = public_client(
        monkeypatch, {"first": [card([compact("child"), tile()])], "last": compact("last")}
    )
    results = await query(client, 3)
    assert [item["videoId"] for item in results] == ["card", "child", "tile"]
    assert results[0]["artists"] == ["Author"]
    assert results[1]["album"] == "Record"
    assert results[1]["duration_seconds"] == 3723
    assert results[1]["thumbnails"] == [{"url": "https://example.invalid/cover", "width": 80}]
    assert results[2]["artist"] == "Artist"
    assert results[2]["album"] == "Record"
    assert results[2]["duration"] == "62:05"
    assert results[2]["duration_seconds"] == 3725
    assert send.call_count == 1
    assert send.call_args.args[0] == "search"
    assert "params" in send.call_args.args[1]


@pytest.mark.anyio
async def test_depth_limit_keeps_later_siblings(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Retain depth fifteen, skip deeper candidates and continue scanning siblings."""
    edge: object = compact("edge")
    for _ in range(14):
        edge = [edge]
    public_client(monkeypatch, [[edge], edge, compact("after")])
    assert [item["videoId"] for item in await query(client)] == ["edge", "after"]


@pytest.mark.anyio
@pytest.mark.parametrize(
    "broken",
    [
        {"compactVideoRenderer": None},
        {"compactVideoRenderer": {"videoId": {"x": 1}}},
        {"tileRenderer": {"navigationEndpoint": None}},
        {"musicCardShelfRenderer": {"title": {"runs": []}}},
        {"musicCardShelfRenderer": {"title": None, "contents": None}},
    ],
)
async def test_bad_candidate_cannot_hide_the_next_song(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, broken: object
) -> None:
    """Discard malformed provider structures without losing a valid sibling."""
    public_client(monkeypatch, [broken, compact("ok")])
    assert [item["videoId"] for item in await query(client, 1)] == ["ok"]


@pytest.mark.anyio
async def test_too_much_work_rejects_partial_results_without_retry_or_cache(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A traversal limit is a data error. Rebuilding the client cannot fix it."""
    import app

    send = public_client(monkeypatch, [compact("partial"), *[None] * 100_001])
    reply = await client.post(
        "/search?user_id=listener", json={"query": MARKER, "filter": "songs", "limit": 20}
    )
    assert reply.status_code == 500
    assert reply.json() == {"error": "Search failed"}
    assert send.call_count == 1
    assert not app._search_cache
    send.return_value = [compact("recovered")]
    assert [item["videoId"] for item in await query(client)] == ["recovered"]


@pytest.mark.anyio
async def test_full_page_stops_before_visiting_an_excessively_wide_sibling(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A bounded prefix should not pay for unused siblings."""
    public_client(monkeypatch, [compact("only"), [None] * 100_001])
    assert [item["videoId"] for item in await query(client, 1)] == ["only"]


@pytest.mark.anyio
async def test_excessive_nested_metadata_fails_as_one_search(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The traversal budget covers runs inside an otherwise valid compact renderer."""
    public_client(
        monkeypatch,
        {
            "compactVideoRenderer": {
                "videoId": "too-many",
                "title": {"runs": [{"text": "a"}] * 100_001},
            }
        },
    )
    reply = await client.post("/search?user_id=listener", json={"query": MARKER})
    assert reply.status_code == 500
    assert reply.json() == {"error": "Search failed"}


@pytest.mark.anyio
async def test_public_rebuilds_and_cache_hits_omit_private_inputs(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Check logger arguments as well as their visible representation."""
    import app

    caplog.set_level(logging.DEBUG, logger=app.log.name)
    send = public_client(monkeypatch, None)
    send.side_effect = [ValueError(MARKER), [compact("hit")]]
    assert await query(client) == await query(client)
    assert send.call_count == 2
    records = [r for r in caplog.records if r.name == app.log.name]
    assert any("cache hit" in r.getMessage().lower() for r in records)
    assert all(MARKER not in r.getMessage() + repr(r.args) and not r.exc_info for r in records)


@pytest.mark.anyio
async def test_batch_redacts_retries_and_fallback_but_preserves_the_failed_position(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Keep batch positions and provider failures private during mode changes."""
    import app

    caplog.set_level(logging.DEBUG, logger=app.log.name)
    client_stub = SimpleNamespace(
        search=Mock(side_effect=ValueError(MARKER)),
        _send_request=Mock(side_effect=ValueError(MARKER)),
    )
    monkeypatch.setattr(app, "_get_public_ytmusic", lambda *_: client_stub)
    monkeypatch.setattr(app, "BATCH_DELAY_MIN", 0)
    monkeypatch.setattr(app, "BATCH_DELAY_MAX", 0)
    monkeypatch.setattr(app, "SEARCH_MODE", "auto")
    response = await client.post(
        f"/search/batch?user_id={MARKER}", json={"queries": [{"query": MARKER}]}
    )
    assert response.json() == {"results": [{"results": [], "total": 0, "error": "search failed"}]}
    assert client_stub.search.call_count == 2
    assert client_stub._send_request.call_count == 2
    records = [r for r in caplog.records if r.name == app.log.name]
    assert records
    assert all(MARKER not in r.getMessage() + repr(r.args) and not r.exc_info for r in records)


@pytest.mark.parametrize(
    ("value", "text", "seconds"),
    [
        (225, "225", 225),
        (225.5, "225.5", 225),
        (True, "", 0),
        (float("inf"), "", 0),
        (float("nan"), "", 0),
        ("4:02", "4:02", 242),
    ],
)
def test_native_duration_preserves_numeric_and_clock_fallbacks(
    value: object,
    text: str,
    seconds: int,
) -> None:
    """Track matching needs duration when both explicit seconds fields are absent."""
    from ytmusic_search_parser import parse_native_search

    results = parse_native_search([{"videoId": "track", "duration": value}], 1)
    assert results[0]["duration"] == text
    assert results[0]["duration_seconds"] == seconds


def test_public_hits_never_reuse_authenticated_search_results(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Protect cache ownership even when the listener and strategy are identical."""
    import app

    monkeypatch.setattr(
        app,
        "_run_ytmusic_with_auth_retry",
        lambda *_args, **_kwargs: [{"videoId": "listener-only"}],
    )
    send = public_client(monkeypatch, [compact("public")])
    first = app._search_once("one", "query", None, 5, "tv")
    second = app._search_once("one", "query", None, 5, "tv", use_unauth_client=True)
    assert first[0]["videoId"] == "listener-only"
    assert second[0]["videoId"] == "public"
    assert send.call_count == 1


@pytest.mark.anyio
async def test_native_projection_skips_unusable_ids_and_nested_nontext(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Use typed playable identifiers and preserve normalized native media fields."""
    import app

    item = {
        "resultType": "Video",
        "videoId": "only",
        "title": "Title",
        "artists": [{"name": ["not", "text"]}, {"name": "Artist"}, "Second"],
        "album": {"name": "Record"},
        "duration": "3:20",
        "isExplicit": True,
        "thumbnails": [None, {"url": "https://example.invalid/image", "width": 120, "height": 80}],
    }
    fake = SimpleNamespace(search=Mock(return_value=[{"videoId": ["bad"]}, item]))
    monkeypatch.setattr(app, "_get_public_ytmusic", lambda *_: fake)
    monkeypatch.setattr(app, "SEARCH_MODE", "native")
    assert await query(client, 1) == [
        {
            "type": "video",
            "videoId": "only",
            "title": "Title",
            "artist": "Artist",
            "artists": ["Artist", "Second"],
            "album": "Record",
            "duration": "3:20",
            "duration_seconds": 200,
            "isExplicit": True,
            "thumbnails": [{"url": "https://example.invalid/image", "width": 120, "height": 80}],
        }
    ]


@pytest.mark.anyio
async def test_native_result_budget_covers_artists_without_changing_strategy(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Over-budget data stops the search without warming fallback or cache state."""
    import app

    fake = SimpleNamespace(
        search=Mock(return_value=[{"videoId": "x", "artists": [None] * 100_001}])
    )
    monkeypatch.setattr(app, "_get_public_ytmusic", lambda *_: fake)
    monkeypatch.setattr(app, "SEARCH_MODE", "auto")
    response = await client.post("/search?user_id=listener", json={"query": MARKER})
    assert response.status_code == 500
    assert fake.search.call_count == 1
    assert not app._search_cache
    assert "listener" not in app._ytmusic_auto_tv_fallback_users


@pytest.mark.anyio
async def test_native_result_limit_stops_before_unrequested_rows(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Do not normalize items beyond the requested page."""
    import app

    fake = SimpleNamespace(
        search=Mock(
            return_value=[{"videoId": "one"}, {"videoId": "two", "durationSeconds": float("inf")}]
        )
    )
    monkeypatch.setattr(app, "_get_public_ytmusic", lambda *_: fake)
    monkeypatch.setattr(app, "SEARCH_MODE", "native")
    assert [item["videoId"] for item in await query(client, 1)] == ["one"]


def test_cache_keys_do_not_confuse_fields_with_separators() -> None:
    """One listener and strategy cannot match another listener's cache entry."""
    import app

    app._set_cached_search("one", "two:native:query", None, 5, "native", [{"videoId": "one"}])
    assert app._get_cached_search("one:native:two", "query", None, 5, "native") is None
    assert app._get_cached_search("one", "two:native:query", None, 5, "native") == [
        {"videoId": "one"}
    ]


def search_clients(
    monkeypatch: pytest.MonkeyPatch, *, native: Mock, tv_reply: object
) -> dict[str, Mock]:
    """Offer one public client per strategy, without delays between batch items."""
    import app

    tv = Mock(return_value=tv_reply)
    clients = {"native": SimpleNamespace(search=native), "tv": SimpleNamespace(_send_request=tv)}
    monkeypatch.setattr(app, "_get_public_ytmusic", clients.__getitem__)
    monkeypatch.setattr(app, "SEARCH_MODE", "auto")
    monkeypatch.setattr(app, "BATCH_DELAY_MIN", 0)
    monkeypatch.setattr(app, "BATCH_DELAY_MAX", 0)
    return {"native": native, "tv": tv}


@pytest.mark.anyio
@pytest.mark.parametrize("path", ["/search", "/search/batch"])
async def test_rejected_account_keeps_native_public_search(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, path: str
) -> None:
    """A library call that YouTube rejects must not change the public search."""
    import app

    clients = search_clients(
        monkeypatch, native=Mock(return_value=[{"videoId": "found"}]), tv_reply={}
    )
    app._ytmusic_auto_tv_fallback_users.add("listener")
    app._set_cached_search("listener", MARKER, "songs", 20, "tv", [])
    item = {"query": MARKER, "filter": "songs", "limit": 20}
    body = item if path == "/search" else {"queries": [item]}
    response = await client.post(f"{path}?user_id=listener", json=body)
    assert response.status_code == 200
    data = response.json()
    found = data if path == "/search" else data["results"][0]
    assert [song["videoId"] for song in found["results"]] == ["found"]
    clients["tv"].assert_not_called()


@pytest.mark.anyio
async def test_failed_native_search_uses_tv_for_one_request(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The next search tries native again, and the account keeps its own client."""
    import app

    native = Mock(side_effect=[RuntimeError("down"), RuntimeError("down"), [{"videoId": "back"}]])
    search_clients(monkeypatch, native=native, tv_reply=compact("tv"))
    replies = [
        await client.post("/search?user_id=listener", json={"query": text}) for text in ("a", "b")
    ]
    assert [reply.json()["results"][0]["videoId"] for reply in replies] == ["tv", "back"]
    assert "listener" not in app._ytmusic_auto_tv_fallback_users


@pytest.mark.anyio
async def test_empty_tv_answer_does_not_hide_a_failed_search(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The caller must not store a failure as a search without results."""
    import app

    native = Mock(side_effect=RuntimeError("native is down"))
    clients = search_clients(monkeypatch, native=native, tv_reply={})
    for _ in range(2):
        response = await client.post("/search?user_id=listener", json={"query": MARKER})
        assert response.status_code == 500
    clients["tv"].assert_called_once()
    batch = await client.post(
        "/search/batch?user_id=listener", json={"queries": [{"query": MARKER}]}
    )
    assert batch.json()["results"] == [{"results": [], "total": 0, "error": "search failed"}]
    with pytest.raises(RuntimeError, match="native is down"):
        app._search_with_mode_fallback("listener", MARKER, None, 20)
