"""Behavioral coverage for the split TIDAL sidecar module boundaries."""

from __future__ import annotations

from typing import Any

import pytest
from httpx import AsyncClient


@pytest.mark.anyio
async def test_entrypoint_routes_preserve_cross_module_overrides(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Overrides on the entrypoint reach handlers owned by split modules."""
    import app

    async def fake_user_api_call(*_args: Any, **_kwargs: Any) -> Any:
        class Results:
            tracks = type("Items", (), {"items": []})()
            albums = type("Items", (), {"items": []})()
            artists = type("Items", (), {"items": []})()

        return Results()

    monkeypatch.setattr(app, "_run_user_api_call", fake_user_api_call)

    response = await client.post("/user/search?user_id=boundary", json={"query": "x"})

    assert response.status_code == 200
    assert response.json() == {"tracks": [], "albums": [], "artists": []}
