"""Decode native and TV search results in provider order without network or application state."""

from __future__ import annotations

import math
import re
from collections.abc import Iterator
from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from ytmusic_runtime import JsonList, JsonObject

_MAX_DEPTH = 15
_MAX_ITEMS = 100_000
_END = object()


class SearchResponseLimitError(ValueError):
    """A provider result exceeded the parser work budget before the requested page filled."""


@dataclass(slots=True)
class _Budget:
    remaining: int = _MAX_ITEMS

    def charge(self) -> None:
        if self.remaining <= 0:
            raise SearchResponseLimitError("Search response exceeds traversal budget")
        self.remaining -= 1

    def entries(self, value: object) -> Iterator[object]:
        if not isinstance(value, list):
            return
        for index in range(min(len(value), _MAX_ITEMS + 1)):
            self.charge()
            yield value[index]


def _record(value: object) -> JsonObject:
    return value if isinstance(value, dict) else {}


def _string(value: object) -> str:
    return value if isinstance(value, str) else ""


def _text(value: object, budget: _Budget) -> str:
    if isinstance(value, str):
        return value
    field = _record(value)
    simple = _string(field.get("simpleText"))
    if simple:
        return simple
    return "".join(_string(_record(run).get("text")) for run in budget.entries(field.get("runs")))


def duration_seconds(value: object) -> int:
    """Convert minute or hour clocks from a search result to whole seconds."""
    parts = _string(value).strip().split(":", 3)
    if len(parts) not in (2, 3) or not all(p.isdecimal() and len(p) <= 9 for p in parts):
        return 0
    hours = int(parts[0]) if len(parts) == 3 else 0
    return hours * 3600 + int(parts[-2]) * 60 + int(parts[-1])


def _duration_label(value: object) -> int:
    text = _string(value).lower()
    hours = re.search(r"(?<!\d)(\d{1,9})\s*hour", text)
    minutes = re.search(r"(?<!\d)(\d{1,9})\s*minute", text)
    seconds = re.search(r"(?<!\d)(\d{1,9})\s*second", text)
    return (
        (int(hours[1]) * 3600 if hours else 0)
        + (int(minutes[1]) * 60 if minutes else 0)
        + (int(seconds[1]) if seconds else 0)
    )


def _is_metadata_noise(text: str) -> bool:
    value = text.strip().lower()
    if not value or value == "•":
        return True
    return bool(re.search(r"\b(views?|ago|subscribers?|episodes?|songs?)\b", value))


def _thumbnail_list(container: object) -> object:
    source = _record(container)
    nested = _record(source.get("musicThumbnailRenderer"))
    thumb = _record(nested.get("thumbnail")) if nested else source
    return thumb.get("thumbnails")


def _images(item: JsonObject, budget: _Budget) -> JsonList:
    images: JsonList = []
    for candidate in budget.entries(item.get("thumbnails")):
        image = _record(candidate)
        url = _string(image.get("url"))
        if not url:
            continue
        fields: JsonObject = {"url": url}
        for dimension in ("width", "height"):
            size = image.get(dimension)
            if type(size) is int and size > 0:
                fields[dimension] = size
        images.append(fields)
    return images


def _byline_result(
    video: str,
    title: str,
    byline: str,
    thumbnails: object,
    duration: str = "",
    *,
    include_album: bool = False,
) -> JsonObject | None:
    if not video.strip():
        return None
    parts = byline.split("·", 2)
    artist = parts[0].strip()
    return {
        "type": "song",
        "videoId": video,
        "title": title,
        "artist": artist or "Unknown",
        "artists": [artist] if artist else [],
        "album": parts[1].strip() if include_album and len(parts) > 1 else None,
        "duration": duration,
        "duration_seconds": duration_seconds(duration),
        "thumbnails": thumbnails,
        "isExplicit": False,
    }


def _compact(data: JsonObject, budget: _Budget) -> JsonObject | None:
    return _byline_result(
        _string(data.get("videoId")),
        _text(data.get("title"), budget),
        _text(data.get("shortBylineText") or data.get("longBylineText"), budget),
        _thumbnail_list(data.get("thumbnail")),
        _text(data.get("lengthText"), budget),
        include_album=True,
    )


def _video(endpoint: object) -> str:
    return _string(_record(_record(endpoint).get("watchEndpoint")).get("videoId"))


def _card(data: JsonObject, budget: _Budget) -> JsonObject | None:
    title = _record(data.get("title"))
    runs = title.get("runs")
    if not isinstance(runs, list) or not runs:
        return None
    return _byline_result(
        _video(_record(runs[0]).get("navigationEndpoint")),
        _text(title, budget),
        _text(data.get("subtitle"), budget),
        _thumbnail_list(data.get("thumbnail")),
    )


@dataclass(slots=True)
class _Metadata:
    artist: str = ""
    album: str | None = None
    duration: str = ""
    seconds: int = 0


def _read_line(line: object, result: _Metadata, budget: _Budget) -> None:
    fields = _record(_record(line).get("lineRenderer"))
    values: list[str] = []
    for item in budget.entries(fields.get("items")):
        raw = _record(_record(item).get("lineItemRenderer")).get("text")
        text = _text(raw, budget)
        if re.fullmatch(r"\d{1,2}:\d{2}(:\d{2})?", text):
            result.duration = text
            result.seconds = duration_seconds(text)
        if len(values) < 2 and not _is_metadata_noise(text):
            values.append(text)
        accessible = _record(_record(raw).get("accessibility"))
        label = _record(accessible.get("accessibilityData")).get("label")
        result.seconds = max(result.seconds, _duration_label(label))
    if values and not result.artist:
        result.artist = values[0]
        if len(values) > 1:
            result.album = values[1]


def _tile(data: JsonObject, budget: _Budget) -> JsonObject | None:
    video = _video(data.get("onSelectCommand")) or _video(data.get("navigationEndpoint"))
    if not video.strip():
        return None
    header = _record(_record(data.get("header")).get("tileHeaderRenderer"))
    metadata = _record(_record(data.get("metadata")).get("tileMetadataRenderer"))
    title = (
        _text(header.get("title"), budget)
        or _text(metadata.get("title"), budget)
        or _text(_record(data.get("overlayMetadata")).get("primaryText"), budget)
        or "Unknown"
    )
    result = _Metadata()
    for line in budget.entries(metadata.get("lines")):
        _read_line(line, result, budget)
    if not result.artist and " - " in title:
        result.artist = title.split(" - ", 1)[0].strip()
    if result.seconds > 0 and not result.duration:
        minutes, seconds = divmod(result.seconds, 60)
        result.duration = f"{minutes}:{seconds:02d}"
    return {
        "type": "song",
        "videoId": video,
        "title": title,
        "artist": result.artist or "Unknown",
        "artists": [result.artist] if result.artist and result.artist != "Unknown" else [],
        "album": result.album,
        "duration": result.duration,
        "duration_seconds": result.seconds,
        "thumbnails": _thumbnail_list(data.get("contentImage")),
        "isExplicit": False,
    }


def _render(node: object, budget: _Budget) -> tuple[JsonObject | None, Iterator[object] | None]:
    if isinstance(node, list):
        return None, iter(node)
    if not isinstance(node, dict):
        return None, None
    if "compactVideoRenderer" in node:
        return _compact(_record(node["compactVideoRenderer"]), budget), None
    if "tileRenderer" in node:
        return _tile(_record(node["tileRenderer"]), budget), None
    if "musicCardShelfRenderer" in node:
        data = _record(node["musicCardShelfRenderer"])
        contents = data.get("contents")
        children = iter(contents) if isinstance(contents, list) else None
        return _card(data, budget), children
    return None, iter(node.values())


def _artist_names(value: object, budget: _Budget) -> list[str]:
    names: list[str] = []
    for raw in budget.entries(value):
        name = _string(raw if isinstance(raw, str) else _record(raw).get("name")).strip()
        if name:
            names.append(name)
    return names


def _numeric_duration(value: object) -> int | float | None:
    if type(value) is int and value > 0:
        return value
    if isinstance(value, float) and math.isfinite(value) and value > 0:
        return value
    return None


def _duration_fields(item: JsonObject) -> tuple[str, int]:
    raw = item.get("duration")
    numeric = _numeric_duration(raw)
    text = str(numeric) if numeric is not None else _string(raw)
    value = item.get("duration_seconds")
    if type(value) is not int:
        value = item.get("durationSeconds")
    if value is None:
        value = raw
    seconds = _numeric_duration(value)
    return text, int(seconds) if seconds is not None else duration_seconds(value)


def _normalize(item: JsonObject, budget: _Budget) -> JsonObject | None:
    video_id = _string(item.get("videoId")).strip()
    if not video_id:
        return None
    names = _artist_names(item.get("artists"), budget)
    author = _string(item.get("artist") or item.get("author")).strip()
    album = item.get("album")
    if isinstance(album, dict):
        album = album.get("name")
    duration, seconds = _duration_fields(item)
    result_type = _string(item.get("resultType") or item.get("type"))
    return {
        "type": result_type.strip().lower() or "unknown",
        "videoId": video_id,
        "title": _string(item.get("title")).strip() or "Unknown",
        "artist": names[0] if names else author or "Unknown",
        "artists": names,
        "album": _string(album).strip() or None,
        "duration": duration,
        "duration_seconds": seconds,
        "thumbnails": _images(item, budget),
        "isExplicit": item.get("isExplicit") is True,
    }


def parse_native_search(raw: object, limit: int) -> JsonList:
    """Normalize only enough valid native candidates to fill the caller's page."""
    if limit <= 0:
        return []
    budget = _Budget()
    items: JsonList = []
    for value in budget.entries(raw):
        result = _normalize(_record(value), budget)
        if result is not None:
            items.append(result)
            if len(items) >= limit:
                break
    return items


def parse_tv_search(raw: object, limit: int) -> JsonList:
    """Visit renderers depth-first with one iterator per level and a shared metadata budget."""
    if limit <= 0:
        return []
    budget = _Budget()
    stack: list[Iterator[object]] = [iter((raw,))]
    items: JsonList = []
    # Each charged visit can push at most one iterator. The root adds one final pop.
    for _ in range(2 * _MAX_ITEMS + 1):
        node = next(stack[-1], _END)
        if node is _END:
            stack.pop()
            if not stack:
                return items
            continue
        budget.charge()
        candidate, children = _render(node, budget)
        result = _normalize(candidate, budget) if candidate is not None else None
        if result is not None:
            items.append(result)
            if len(items) >= limit:
                return items
        if children is not None and len(stack) <= _MAX_DEPTH:
            stack.append(children)
    raise SearchResponseLimitError("Search response exceeds traversal budget")
