"""Exercise credential file safety using temporary roots and a network-free SDK."""

from __future__ import annotations

import asyncio
import json
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import pytest
import requests
from fastapi import HTTPException
from httpx import AsyncClient
from ytmusicapi import OAuthCredentials

_OAUTH = "oauth_person.json"
_CLIENT = "client_creds_person.json"


@pytest.fixture()
def private(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    import app

    root = tmp_path / "data"
    root.mkdir()
    monkeypatch.setattr(app, "DATA_PATH", root)
    monkeypatch.setattr(app, "SEARCH_MODE", "native")
    monkeypatch.setattr(app, "_ytmusic_instances", {})

    def offline(*_args: object, **_kwargs: object) -> None:
        pytest.fail("Credential test unexpectedly started a network request")

    monkeypatch.setattr(requests.Session, "send", offline)
    (root / _OAUTH).write_text(
        json.dumps(
            {
                "access_token": "expired",
                "token_type": "Bearer",
                "expires_at": 1,
                "expires_in": 1,
                "scope": "fixture",
                "refresh_token": "fixture",
            }
        )
    )
    (root / _CLIENT).write_text(json.dumps({"client_id": "fixture", "client_secret": "fixture"}))
    return root


@pytest.mark.parametrize("prefix", ["other", "folder/oauth", "/oauth", "client_creds/../oauth"])
def test_credential_names_only_use_the_two_supported_types(private: Path, prefix: str) -> None:
    import app

    with pytest.raises(HTTPException) as error:
        app.credential_path(private, prefix, "person")
    assert error.value.status_code == 400
    assert app._oauth_file("person") == private / _OAUTH
    assert app._client_creds_file("person") == private / _CLIENT


@pytest.mark.parametrize("filename", [_OAUTH, _CLIENT])
@pytest.mark.parametrize("kind", ["link", "alias", "hardlink"])
def test_linked_credentials_never_construct_a_client(
    private: Path, monkeypatch: pytest.MonkeyPatch, filename: str, kind: str
) -> None:
    import app

    source = private / filename
    target = (private if kind == "alias" else private.parent) / "other.json"
    source.replace(target)
    if kind == "hardlink":
        source.hardlink_to(target)
    else:
        source.symlink_to(target)
    created: list[bool] = []
    monkeypatch.setattr(app, "YTMusic", lambda *_args, **_kw: created.append(True))
    with pytest.raises(HTTPException):
        app._get_ytmusic("person")
    assert created == []
    assert "person" not in app._ytmusic_instances


@pytest.mark.parametrize("filename", [_OAUTH, _CLIENT])
def test_credential_checks_reject_a_link_without_resolving_its_target(
    private: Path, monkeypatch: pytest.MonkeyPatch, filename: str
) -> None:
    import app

    link = private / filename
    link.unlink()
    link.symlink_to(private.parent / "outside")
    readlink = os.readlink
    followed: list[bool] = []

    def observe(path: Any, **options: Any) -> Any:
        if os.fsdecode(path) == str(link):
            followed.append(True)
        return readlink(path, **options)

    monkeypatch.setattr(os, "readlink", observe)
    with pytest.raises(HTTPException) as error:
        app._get_ytmusic("person")
    assert error.value.status_code in (401, 409)
    assert not followed
    assert "person" not in app._ytmusic_instances


@pytest.mark.parametrize("clear", [False, True])
def test_concurrent_sdk_requests_share_renewal_outcome(
    private: Path,
    monkeypatch: pytest.MonkeyPatch,
    clear: bool,
) -> None:
    import app

    started = threading.Event()
    resume = threading.Event()
    entered = threading.Event()
    calls = []

    def renew(*_args: object, **_kwargs: object) -> dict[str, Any]:
        calls.append(True)
        started.set()
        assert resume.wait(timeout=2)
        return {
            "access_token": "renewed",
            "token_type": "Bearer",
            "scope": "fixture",
            "expires_in": 3600,
        }

    monkeypatch.setattr(OAuthCredentials, "refresh_token", renew)
    service = app._get_ytmusic("person")
    call_refresh = app.StoredOAuth.refresh_token

    def observe(*args: Any, **kwargs: Any) -> Any:
        entered.set()
        return call_refresh(*args, **kwargs)

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(lambda: service._token.access_token)
        assert started.wait(timeout=2)
        monkeypatch.setattr(app.StoredOAuth, "refresh_token", observe)
        second = pool.submit(lambda: service._token.access_token)
        try:
            assert entered.wait(timeout=2)
            if clear:
                app._clear_credential_files("person")
        finally:
            resume.set()
        for future in (first, second):
            if clear:
                with pytest.raises(HTTPException):
                    future.result(timeout=2)
            else:
                assert future.result(timeout=2) == "renewed"
    assert len(calls) == 1
    assert (private / _OAUTH).exists() is not clear


@pytest.mark.anyio
@pytest.mark.parametrize("filename", [_OAUTH, _CLIENT])
async def test_restore_refuses_linked_files_before_installing_either(
    private: Path, client: AsyncClient, filename: str
) -> None:
    source = private / filename
    target = private.parent / "unrelated"
    source.replace(target)
    source.symlink_to(target)
    before = {name: (private / name).read_bytes() for name in (_OAUTH, _CLIENT)}
    response = await client.post(
        "/auth/restore?user_id=person",
        json={"oauth_json": "{}", "client_id": "second", "client_secret": "second"},
    )
    assert response.status_code in (400, 409)
    assert "person" not in response.text
    assert before == {name: (private / name).read_bytes() for name in (_OAUTH, _CLIENT)}


def test_replacement_uses_a_private_new_file(private: Path) -> None:
    import app

    path = private / _OAUTH
    with path.open("rb") as previous:
        old = previous.read()
        previous.seek(0)
        app._write_private_file(path, "{}")
        assert previous.read() == old
        assert path.read_text() == "{}"
        assert path.stat().st_mode & 0o777 == 0o600


@pytest.mark.anyio
@pytest.mark.parametrize("field", ["access_token", "client_secret"])
async def test_oversized_exchange_is_terminal_and_keeps_the_pair(
    private: Path,
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    field: str,
) -> None:
    from types import SimpleNamespace

    import app

    before = [(private / name).read_bytes() for name in (_OAUTH, _CLIENT)]
    token = {"access_token": "replacement"}
    request = {"client_id": "fixture", "client_secret": "new", "device_code": "test"}
    if field == "access_token":
        token[field] = "x" * 1_048_576
    else:
        request[field] = "x" * 1_048_576
    oauth = SimpleNamespace(token_from_code=lambda _code: token)
    monkeypatch.setattr(app, "OAuthCredentials", lambda **_kwargs: oauth)
    response = await client.post("/auth/device-code/poll?user_id=person", json=request)
    assert response.status_code == 200
    assert response.json()["status"] == "error"
    assert all(
        (private / name).read_bytes() == previous
        for name, previous in zip((_OAUTH, _CLIENT), before, strict=True)
    )


def test_partial_pair_cannot_publish_a_client(
    private: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    write = app._write_private_file

    def check_between(path: Path, content: str) -> None:
        if path.name == _CLIENT:
            with pytest.raises(HTTPException):
                app._get_ytmusic("person")
        write(path, content)

    monkeypatch.setattr(app, "YTMusic", lambda *_args, **_kw: object())
    monkeypatch.setattr(app, "_write_private_file", check_between)
    app._write_credential_files("person", "{}", "new", "new")
    assert "person" not in app._ytmusic_instances


def test_client_write_failure_never_pairs_an_installed_token_with_the_old_settings(
    private: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import app

    previous = [(private / name).read_bytes() for name in (_OAUTH, _CLIENT)]
    write = app._write_private_file

    def fail_second(path: Path, content: str) -> None:
        if path.name == _CLIENT:
            raise OSError("simulated client write failure")
        write(path, content)

    monkeypatch.setattr(app, "_write_private_file", fail_second)
    with pytest.raises(OSError):
        app._write_credential_files("person", "{}", "new", "new")
    assert all(
        (private / name).read_bytes() == before
        for name, before in zip((_OAUTH, _CLIENT), previous, strict=True)
    )


def test_failed_first_write_keeps_the_previous_file_version(
    private: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import app

    def fail(_path: Path, _content: str) -> None:
        raise OSError("simulated first write failure")

    monkeypatch.setattr(app, "_write_private_file", fail)
    with (private / _OAUTH).open("rb") as previous:
        with pytest.raises(OSError):
            app._write_credential_files("person", "{}", "new", "new")
        assert os.path.samestat(os.fstat(previous.fileno()), (private / _OAUTH).stat())


def test_oversized_credentials_are_refused_before_write_or_client_creation(
    private: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    path = private / _OAUTH
    original = path.read_bytes()
    oversized = json.dumps({"fixture": "x" * 1_048_576})
    with pytest.raises(HTTPException):
        app._write_private_file(path, oversized)
    assert path.read_bytes() == original
    path.write_text(oversized)
    constructed: list[bool] = []
    monkeypatch.setattr(app, "YTMusic", lambda *_args, **_kw: constructed.append(True))
    with pytest.raises(HTTPException):
        app._get_ytmusic("person")
    assert not constructed


def test_storage_error_keeps_the_previous_file_and_removes_staging(
    private: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    path = private / _OAUTH
    previous = path.read_bytes()

    def fail(*_args: object, **_kwargs: object) -> None:
        raise OSError("write interrupted")

    monkeypatch.setattr(os, "replace", fail)
    with pytest.raises(OSError):
        app._write_private_file(path, "{}")
    assert path.read_bytes() == previous
    assert {item.name for item in private.iterdir()} == {_OAUTH, _CLIENT}


def test_client_gets_parsed_credentials_not_a_reopenable_path(
    private: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    captured = []
    monkeypatch.setattr(app, "YTMusic", lambda auth, **_kw: captured.append(auth))
    app._get_ytmusic("person")
    assert len(captured) == 1
    assert isinstance(captured[0], dict)
    assert captured[0] == json.loads((private / _OAUTH).read_text())


def test_clear_during_construction_cannot_publish_a_stale_client(
    private: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import app

    def delayed(*_args: object, **_kwargs: object) -> object:
        app._clear_credential_files("person")
        app._invalidate_ytmusic("person")
        return object()

    monkeypatch.setattr(app, "YTMusic", delayed)
    with pytest.raises(HTTPException):
        app._get_ytmusic("person")
    assert "person" not in app._ytmusic_instances


@pytest.mark.parametrize("cached", [True, False])
def test_one_listener_renewal_does_not_block_another_listener(
    private: Path, monkeypatch: pytest.MonkeyPatch, cached: bool
) -> None:
    import app

    for name in (_OAUTH, _CLIENT):
        (private / name.replace("person", "second")).write_bytes((private / name).read_bytes())
    first = app._get_ytmusic("person")
    second = app._get_ytmusic("second") if cached else None
    writing, release = hold_renewal_write(monkeypatch)
    with ThreadPoolExecutor(max_workers=2) as pool:
        renewal = pool.submit(lambda: first._token.access_token)
        try:
            assert writing.wait(timeout=2)
            other = pool.submit(app._get_ytmusic, "second").result(timeout=1)
            assert other is not first
            assert second is None or other is second
        finally:
            release.set()
        assert renewal.result(timeout=2) == "renewed"


def hold_renewal_write(monkeypatch: pytest.MonkeyPatch) -> tuple[threading.Event, threading.Event]:
    import ytmusic_credentials as credentials

    writing = threading.Event()
    release = threading.Event()
    replace = credentials._replace

    def delayed(path: Path, raw: bytes) -> Any:
        writing.set()
        assert release.wait(timeout=2)
        return replace(path, raw)

    def renew(*_args: object, **_kwargs: object) -> dict[str, Any]:
        return {
            "access_token": "renewed",
            "token_type": "Bearer",
            "scope": "fixture",
            "expires_in": 3600,
        }

    monkeypatch.setattr(OAuthCredentials, "refresh_token", renew)
    monkeypatch.setattr(credentials, "_replace", delayed)
    return writing, release


@pytest.mark.anyio
@pytest.mark.parametrize("clear", [True, False])
async def test_retirement_drains_the_current_write_off_the_event_loop(
    private: Path, monkeypatch: pytest.MonkeyPatch, clear: bool
) -> None:
    import app

    client = app._get_ytmusic("person")
    writing, release = hold_renewal_write(monkeypatch)
    renewal = asyncio.create_task(asyncio.to_thread(lambda: client._token.access_token))
    assert await asyncio.to_thread(writing.wait, 1)
    operation = app.auth_clear(user_id="person") if clear else app.shutdown()
    retiring = asyncio.create_task(operation)
    try:
        await asyncio.sleep(0.05)
        assert not renewal.done()
        assert not retiring.done()
        assert not release.is_set()
    finally:
        release.set()
        await asyncio.wait_for(asyncio.gather(renewal, retiring), timeout=2)
    assert "person" not in app._ytmusic_instances
    assert (private / _OAUTH).exists() is not clear


@pytest.mark.anyio
@pytest.mark.parametrize("clear", [True, False])
async def test_retirement_deadline_reports_an_unsettled_write(
    private: Path, monkeypatch: pytest.MonkeyPatch, clear: bool
) -> None:
    import app
    import ytmusic_auth
    import ytmusic_lifecycle

    client = app._get_ytmusic("person")
    writing, release = hold_renewal_write(monkeypatch)
    renewal = asyncio.create_task(asyncio.to_thread(lambda: client._token.access_token))
    try:
        assert await asyncio.to_thread(writing.wait, 1)
        # Only the blocked write gets an artificial deadline. Recovery uses the normal one.
        with monkeypatch.context() as deadline:
            owner = ytmusic_auth if clear else ytmusic_lifecycle
            deadline.setattr(owner, "CREDENTIAL_MUTATION_SETTLEMENT_TIMEOUT_SECONDS", 0.05)
            if clear:
                with pytest.raises(HTTPException) as error:
                    await asyncio.wait_for(app.auth_clear(user_id="person"), timeout=1)
                assert error.value.status_code == 503
            else:
                with pytest.raises(TimeoutError):
                    await app.shutdown()
                with pytest.raises(HTTPException) as stopped:
                    app._get_ytmusic("person")
                assert stopped.value.status_code == 503
            assert not renewal.done()
    finally:
        release.set()
        await asyncio.wait_for(renewal, timeout=2)
    if clear:
        await asyncio.wait_for(app.auth_clear(user_id="person"), timeout=1)
        assert not (private / _OAUTH).exists()
    assert "person" not in app._ytmusic_instances


@pytest.mark.anyio
async def test_shutdown_also_retires_credential_writers(
    private: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app

    old = app._get_ytmusic("person")
    previous = (private / _OAUTH).read_bytes()
    await app.shutdown()
    calls: list[bool] = []
    monkeypatch.setattr(OAuthCredentials, "refresh_token", lambda *_args: calls.append(True))
    with pytest.raises(HTTPException):
        _ = old._token.access_token
    assert not calls
    assert (private / _OAUTH).read_bytes() == previous


@pytest.mark.parametrize("during", [False, True])
def test_retirement_fences_a_refresh_without_removing_credentials(
    private: Path, monkeypatch: pytest.MonkeyPatch, during: bool
) -> None:
    import app

    path = private / _OAUTH
    previous = path.read_bytes()
    old = app._get_ytmusic("person")
    replacements = []
    calls = []

    def retry() -> None:
        app._invalidate_ytmusic("person")
        replacements.append(app._get_ytmusic("person"))

    def renew(*_args: object, **_kwargs: object) -> dict[str, Any]:
        calls.append(True)
        if not replacements:
            retry()
        return {
            "access_token": "renewed",
            "token_type": "Bearer",
            "scope": "fixture",
            "expires_in": 3600,
        }

    monkeypatch.setattr(OAuthCredentials, "refresh_token", renew)
    if not during:
        retry()
    with pytest.raises(HTTPException) as error:
        _ = old._token.access_token
    assert error.value.status_code == 409
    assert len(calls) == int(during)
    assert path.read_bytes() == previous
    assert app._get_ytmusic("person") is replacements[0]
    assert replacements[0]._token.access_token == "renewed"
    assert json.loads(path.read_text())["access_token"] == "renewed"


def test_replaced_same_contents_also_invalidates_a_late_refresh(
    private: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import app

    path = private / _OAUTH
    previous = path.read_text()

    def renew(*_args: object, **_kwargs: object) -> dict[str, Any]:
        app._write_private_file(path, previous)
        return {
            "access_token": "renewed",
            "token_type": "Bearer",
            "scope": "fixture",
            "expires_in": 3600,
        }

    monkeypatch.setattr(OAuthCredentials, "refresh_token", renew)
    service = app._get_ytmusic("person")
    with pytest.raises(HTTPException):
        _ = service._token.access_token
    assert path.read_text() == previous


@pytest.mark.parametrize("reconnect", [False, True])
def test_delayed_file_read_cannot_join_a_new_listener_session(
    private: Path,
    monkeypatch: pytest.MonkeyPatch,
    reconnect: bool,
) -> None:
    import app

    started = threading.Event()
    release = threading.Event()
    read = app.read_credentials

    def delayed_read(path: Path) -> Any:
        if not started.is_set():
            started.set()
            assert release.wait(timeout=2)
        return read(path)

    def renew(*_args: object, **_kwargs: object) -> dict[str, Any]:
        return {
            "access_token": "renewed",
            "token_type": "Bearer",
            "scope": "fixture",
            "expires_in": 3600,
        }

    monkeypatch.setattr(app, "read_credentials", delayed_read)
    monkeypatch.setattr(OAuthCredentials, "refresh_token", renew)
    with ThreadPoolExecutor(max_workers=1) as executor:
        delayed = executor.submit(app._get_ytmusic, "person")
        try:
            assert started.wait(timeout=2)
            if reconnect:
                app._invalidate_ytmusic("person")
                app._write_credential_files("person", (private / _OAUTH).read_text(), "new", "new")
            winner = app._get_ytmusic("person")
            assert winner._token.access_token == "renewed"
        finally:
            release.set()
        if reconnect:
            with pytest.raises(HTTPException):
                delayed.result(timeout=2)
        else:
            assert delayed.result(timeout=2) is winner
    assert app._get_ytmusic("person") is winner


@pytest.mark.parametrize("reconnect", [False, True])
def test_delayed_constructor_only_joins_an_install_from_the_same_files(
    private: Path,
    monkeypatch: pytest.MonkeyPatch,
    reconnect: bool,
) -> None:
    import app

    started = threading.Event()
    release = threading.Event()
    construct = app.YTMusic
    closed: list[bool] = []

    def build(*args: Any, **kwargs: Any) -> Any:
        client = construct(*args, **kwargs)
        if not started.is_set():
            old_close = kwargs["requests_session"].close

            def close() -> None:
                closed.append(True)
                old_close()

            kwargs["requests_session"].close = close
            started.set()
            assert release.wait(timeout=2)
        return client

    def renew(*_args: object, **_kwargs: object) -> dict[str, Any]:
        return {
            "access_token": "renewed",
            "token_type": "Bearer",
            "scope": "fixture",
            "expires_in": 3600,
        }

    monkeypatch.setattr(app, "YTMusic", build)
    monkeypatch.setattr(OAuthCredentials, "refresh_token", renew)
    with ThreadPoolExecutor(max_workers=1) as executor:
        delayed = executor.submit(app._get_ytmusic, "person")
        try:
            assert started.wait(timeout=2)
            if reconnect:
                app._invalidate_ytmusic("person")
                app._write_credential_files(
                    "person", (private / _OAUTH).read_text(), "other", "other"
                )
            winner = app._get_ytmusic("person")
            assert winner._token.access_token == "renewed"
        finally:
            release.set()
        if reconnect:
            with pytest.raises(HTTPException):
                delayed.result(timeout=2)
        else:
            assert delayed.result(timeout=2) is winner
    assert closed == [True]
    assert app._get_ytmusic("person") is winner


@pytest.mark.parametrize("change", ["none", "clear", "replace", "alias", "replace_client"])
def test_automatic_refresh_can_only_update_the_original_file(
    private: Path, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    import app

    path = private / _OAUTH
    other = private.parent / "unrelated"
    other.write_text("unchanged")

    def renew(*_args: object, **_kwargs: object) -> dict[str, Any]:
        if change == "clear":
            app._clear_credential_files("person")
        if change == "replace":
            app._write_private_file(path, '{"different":true}')
        if change == "replace_client":
            app._write_private_file(private / _CLIENT, '{"different":true}')
        if change == "alias":
            path.unlink()
            path.symlink_to(other)
        return {
            "access_token": "renewed",
            "token_type": "Bearer",
            "scope": "fixture",
            "expires_in": 3600,
        }

    monkeypatch.setattr(OAuthCredentials, "refresh_token", renew)
    service = app._get_ytmusic("person")
    if change == "none":
        assert service._token.access_token == "renewed"
        stored = json.loads(path.read_text())
        assert stored["access_token"] == "renewed"
        assert stored["refresh_token"] == "fixture"
        assert stored["expires_at"] > 1
        assert path.stat().st_mode & 0o777 == 0o600
    else:
        with pytest.raises(HTTPException):
            _ = service._token.access_token
        assert other.read_text() == "unchanged"
        if change == "replace_client":
            assert json.loads(path.read_text())["access_token"] == "expired"
        if change == "clear":
            assert not path.exists()
        if change == "replace":
            assert json.loads(path.read_text()) == {"different": True}
