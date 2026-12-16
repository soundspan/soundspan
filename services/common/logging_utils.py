"""Shared logging helpers for Python sidecar services."""

from __future__ import annotations

import asyncio
import functools
import logging
import os
import time
from collections.abc import Callable
from typing import Any, TypeVar

R = TypeVar("R")

_TRUTHY_VALUES = {"1", "true", "yes", "on"}
_DEFAULT_FORMAT = "%(asctime)s [%(name)s] %(levelname)s: %(message)s"
_VALID_LEVEL_NAMES = {
    "debug": logging.DEBUG,
    "info": logging.INFO,
    "warn": logging.WARNING,
    "warning": logging.WARNING,
    "error": logging.ERROR,
    "critical": logging.CRITICAL,
}


def _is_truthy(value: str | None) -> bool:
    if value is None:
        return False
    return value.strip().lower() in _TRUTHY_VALUES


def _resolve_level(
    *,
    default_level: str = "INFO",
    log_level_env: str = "LOG_LEVEL",
    debug_env: str = "DEBUG",
) -> int:
    configured = os.getenv(log_level_env, "").strip().lower()
    if configured:
        return _VALID_LEVEL_NAMES.get(configured, logging.INFO)

    if _is_truthy(os.getenv(debug_env)):
        return logging.DEBUG

    return _VALID_LEVEL_NAMES.get(default_level.strip().lower(), logging.INFO)


def configure_service_logger(
    service_name: str,
    *,
    default_level: str = "INFO",
    log_level_env: str = "LOG_LEVEL",
    debug_env: str = "DEBUG",
    fmt: str = _DEFAULT_FORMAT,
) -> logging.Logger:
    """Configure and return a named service logger."""
    level = _resolve_level(
        default_level=default_level,
        log_level_env=log_level_env,
        debug_env=debug_env,
    )
    logging.basicConfig(level=level, format=fmt)
    logger = logging.getLogger(service_name)
    logger.setLevel(level)
    return logger


_REQUEST_LOGGERS = ("uvicorn.access", "uvicorn.error", "uvicorn.asgi", "httpx")
_REQUEST_METHODS = frozenset(("GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"))


def _method(value: object) -> str:
    return value if isinstance(value, str) and value in _REQUEST_METHODS else "OTHER"


def _status(value: object) -> int | None:
    return value if type(value) is int and 100 <= value <= 599 else None


def _access_summary(record: logging.LogRecord) -> bool:
    args = record.args
    if not isinstance(args, tuple) or len(args) != 5:
        return False
    code = _status(args[4])
    if code is None:
        return False
    version = args[3] if args[3] in ("1.0", "1.1", "2", "3") else "-"
    # Uvicorn's AccessFormatter unpacks all five fields, even with a custom format.
    record.msg = '%s - "%s %s HTTP/%s" %d'
    record.args = ("-", _method(args[1]), "-", version, code)
    return True


def _client_summary(record: logging.LogRecord) -> bool:
    args = record.args
    if not isinstance(args, tuple) or len(args) != 5:
        return False
    code = _status(args[3])
    if code is None:
        return False
    record.msg = "HTTP %s status %d"
    record.args = (_method(args[0]), code)
    return True


_SERVER_MESSAGES = frozenset(
    (
        "Server started",
        "Waiting for application startup.",
        "Application startup complete.",
        "Application startup failed. Exiting.",
        "Shutting down",
        "Waiting for application shutdown.",
        "Application shutdown complete.",
        "Application shutdown failed. Exiting.",
        "Invalid HTTP request received.",
    )
)


def _server_summary(record: logging.LogRecord) -> bool:
    # WebSocket events use this logger even on HTTP-only apps. Never pass
    # unrecognized messages, request parameters or preformatted tracebacks.
    message = record.msg if isinstance(record.msg, str) else ""
    if message in _SERVER_MESSAGES:
        record.args = ()
        return True
    if message in ("Started server process [%d]", "Finished server process [%d]"):
        args = record.args
        return isinstance(args, tuple) and len(args) == 1 and type(args[0]) is int
    record.args = ()
    if message.startswith("Uvicorn running on "):
        record.msg = "Uvicorn listening"
    elif record.levelno >= logging.ERROR:
        record.msg = "ASGI server error"
    elif record.levelno >= logging.WARNING:
        record.msg = "ASGI server warning"
    else:
        return False
    return True


class _RequestLogFilter(logging.Filter):
    """Keep transport outcomes without formatting request data or exception chains."""

    def filter(self, record: logging.LogRecord) -> bool:
        """Sanitize records before server and application handlers receive them."""
        if record.name == "uvicorn.asgi":
            return False
        record.exc_info = record.exc_text = record.stack_info = None
        for key in ("message", "color_message", "request_line", "client_addr", "status_code"):
            record.__dict__.pop(key, None)
        if record.name == "uvicorn.error":
            return _server_summary(record)
        if record.name == "uvicorn.access":
            return _access_summary(record)
        if record.name == "httpx":
            return _client_summary(record)
        return True


def install_request_log_filters() -> None:
    """Apply request-safe logging to each emitting logger once per sidecar process."""
    # HTTP Core children inherit their level and can include redirect headers in DEBUG.
    transport = logging.getLogger("httpcore")
    if transport.level < logging.WARNING:
        transport.setLevel(logging.WARNING)
    for name in _REQUEST_LOGGERS:
        logger = logging.getLogger(name)
        if not any(isinstance(item, _RequestLogFilter) for item in logger.filters):
            logger.addFilter(_RequestLogFilter())


def with_log_context(logger: logging.Logger, **context: Any) -> logging.LoggerAdapter[Any]:
    """Attach persistent context fields to all emitted records."""
    return logging.LoggerAdapter(logger, context)


def log_exceptions(
    logger: logging.Logger,
    message: str,
    *,
    level: int = logging.ERROR,
) -> Callable[[Callable[..., R]], Callable[..., R]]:
    """Decorator that logs unexpected exceptions and re-raises."""

    def decorator(func: Callable[..., R]) -> Callable[..., R]:
        if asyncio.iscoroutinefunction(func):

            @functools.wraps(func)
            async def async_wrapper(*args: Any, **kwargs: Any) -> R:
                try:
                    # iscoroutinefunction establishes the awaitable result, but its
                    # type guard does not preserve the generic decorator return type.
                    return await func(*args, **kwargs)  # type: ignore[no-any-return]
                except Exception:
                    logger.log(level, message, exc_info=True)
                    raise

            return async_wrapper  # type: ignore[return-value]  # decorator preserves an async callable

        @functools.wraps(func)
        def wrapper(*args: Any, **kwargs: Any) -> R:
            try:
                return func(*args, **kwargs)
            except Exception:
                logger.log(level, message, exc_info=True)
                raise

        return wrapper

    return decorator


def log_timing(
    logger: logging.Logger,
    operation: str,
    *,
    level: int = logging.INFO,
) -> Callable[[Callable[..., R]], Callable[..., R]]:
    """Decorator that logs operation duration for sync or async functions."""

    def decorator(func: Callable[..., R]) -> Callable[..., R]:
        if asyncio.iscoroutinefunction(func):

            @functools.wraps(func)
            async def async_wrapper(*args: Any, **kwargs: Any) -> R:
                start = time.perf_counter()
                try:
                    result = await func(*args, **kwargs)
                    logger.log(
                        level,
                        "%s completed in %.2fms",
                        operation,
                        (time.perf_counter() - start) * 1000.0,
                    )
                    # iscoroutinefunction establishes the awaitable result, but its
                    # type guard does not preserve the generic decorator return type.
                    return result  # type: ignore[no-any-return]
                except Exception:
                    logger.exception(
                        "%s failed after %.2fms",
                        operation,
                        (time.perf_counter() - start) * 1000.0,
                    )
                    raise

            return async_wrapper  # type: ignore[return-value]  # decorator preserves an async callable

        @functools.wraps(func)
        def wrapper(*args: Any, **kwargs: Any) -> R:
            start = time.perf_counter()
            try:
                result = func(*args, **kwargs)
                logger.log(
                    level,
                    "%s completed in %.2fms",
                    operation,
                    (time.perf_counter() - start) * 1000.0,
                )
                return result
            except Exception:
                logger.exception(
                    "%s failed after %.2fms",
                    operation,
                    (time.perf_counter() - start) * 1000.0,
                )
                raise

        return wrapper

    return decorator
