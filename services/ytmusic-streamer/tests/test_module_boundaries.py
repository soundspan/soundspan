"""Behavioral coverage for the split sidecar module boundaries."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from httpx import AsyncClient


@pytest.mark.anyio
async def test_entrypoint_routes_preserve_cross_module_overrides(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Overrides on the entrypoint reach handlers owned by split modules."""
    import app

    async def no_download(*_args: Any, **_kwargs: Any) -> None:
        return None

    monkeypatch.setattr(app, "_search_with_mode_fallback", lambda *_args, **_kwargs: ([], "native"))
    monkeypatch.setattr(app, "_run_yt_download_job", no_download)
    monkeypatch.setattr(app, "YT_DOWNLOAD_DIR", str(tmp_path))
    app._yt_download_jobs.clear()

    search_response = await client.post("/search?user_id=boundary", json={"query": "x"})
    download_response = await client.post(
        "/yt/download",
        json={"video_id": "boundary001", "format": "mp3", "quality": "HIGH"},
    )

    assert search_response.status_code == 200
    assert search_response.json() == {"results": [], "total": 0}
    assert download_response.status_code == 200
    assert download_response.json()["status"] == "queued"
