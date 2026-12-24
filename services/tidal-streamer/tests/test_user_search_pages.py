"""Behavioral tests for paged per-user TIDAL search."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest
from httpx import AsyncClient


def _track(index: int) -> SimpleNamespace:
    return SimpleNamespace(
        id=index,
        title=f"Song {index}",
        version="Live",
        artists=[SimpleNamespace(name="Test Artist")],
        album=SimpleNamespace(id=7, title="Test Album", cover="aa-bb"),
        duration=180,
        audioQuality="LOSSLESS",
        isrc=f"ISRC{index}",
        explicit=False,
    )


def _results(count: int) -> SimpleNamespace:
    """Build a provider result with `count` songs and artists."""
    artists = [SimpleNamespace(id=i, name=f"Artist {i}", picture=None) for i in range(count)]
    return SimpleNamespace(
        tracks=SimpleNamespace(items=[_track(i) for i in range(count)]),
        albums=SimpleNamespace(items=[]),
        artists=SimpleNamespace(items=artists),
    )


class _Provider:
    """Record how the route asks TIDAL for results."""

    country_code = "NZ"

    def __init__(self) -> None:
        self.default_queries: list[str] = []
        self.pages: list[tuple[str, dict[str, Any]]] = []
        self.client = SimpleNamespace(fetch=self._fetch)

    def get_search(self, query: str) -> SimpleNamespace:
        self.default_queries.append(query)
        return _results(60)

    def _fetch(
        self, _model: object, endpoint: str, params: dict[str, Any], expire_after: object
    ) -> SimpleNamespace:
        self.pages.append((endpoint, params))
        return _results(60)


@pytest.fixture()
def provider(monkeypatch: pytest.MonkeyPatch) -> _Provider:
    """Route searches to a recording provider."""
    import tidal_search

    fake = _Provider()

    async def run(_user_id: str, func: Any, operation: str) -> Any:
        return func(fake)

    monkeypatch.setattr(tidal_search, "_run_user_api_call", run)
    return fake


@pytest.mark.anyio
async def test_page_sends_limit_and_offset(client: AsyncClient, provider: _Provider) -> None:
    response = await client.post(
        "/user/search?user_id=u1", json={"query": "song", "limit": 50, "offset": 100}
    )

    assert response.status_code == 200
    assert provider.pages == [
        ("search", {"countryCode": "NZ", "query": "song", "limit": 50, "offset": 100})
    ]
    body = response.json()
    assert len(body["tracks"]) == 50
    assert len(body["artists"]) == 50
    assert body["tracks"][0]["version"] == "Live"
    assert body["tracks"][0]["thumbnailUrl"] == (
        "https://resources.tidal.com/images/aa/bb/320x320.jpg"
    )


@pytest.mark.anyio
async def test_search_without_limit_keeps_the_default_size(
    client: AsyncClient, provider: _Provider
) -> None:
    response = await client.post("/user/search?user_id=u1", json={"query": "song"})

    assert provider.default_queries == ["song"]
    assert provider.pages == []
    assert len(response.json()["tracks"]) == 20
    assert len(response.json()["artists"]) == 10


@pytest.mark.anyio
async def test_offset_alone_skips_rows(client: AsyncClient, provider: _Provider) -> None:
    await client.post("/user/search?user_id=u1", json={"query": "song", "offset": 20})

    assert provider.default_queries == []
    assert provider.pages[0][1]["offset"] == 20
    assert provider.pages[0][1]["limit"] == 20


@pytest.mark.anyio
@pytest.mark.parametrize("page", [{"limit": 0}, {"limit": 101}, {"offset": -1}, {"offset": 300}])
async def test_page_bounds_are_rejected(
    client: AsyncClient, provider: _Provider, page: dict[str, int]
) -> None:
    response = await client.post("/user/search?user_id=u1", json={"query": "song", **page})

    assert response.status_code == 422
    assert provider.pages == []
    assert provider.default_queries == []
