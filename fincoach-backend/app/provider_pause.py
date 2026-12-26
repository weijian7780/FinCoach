"""Try a model provider last for a while after it answers HTTP 429.

When a provider says "too many requests", the next coach requests would
otherwise keep spending a call (and their limited attempts) on it before
falling back. A 429 marks that provider as paused for the delay it asked for
(Retry-After) or a default pause; provider lists then try paused providers
last. Nothing is blocked: a paused provider is still used when it is the only
one left, the existing short wait-and-retry rules are unchanged, and any
successful call clears the mark immediately.

The mark is per process and per (host, model) and always expires.
"""
from __future__ import annotations

import json
import logging
import os
from threading import Lock
from time import monotonic
from typing import Callable, TypeVar
from urllib.parse import urlparse

logger = logging.getLogger("uvicorn.error")

T = TypeVar("T")

DEFAULT_PAUSE_SECONDS = float(os.environ.get("COACH_RATE_LIMIT_PAUSE_SECONDS", "60"))
MAX_PAUSE_SECONDS = 300.0

_lock = Lock()
_paused_until: dict[tuple[str, str], float] = {}


def _key(base_url: str, model: str) -> tuple[str, str]:
    return ((urlparse(base_url or "").hostname or "").casefold(), str(model or ""))


def _status_code(error: Exception) -> int | None:
    response = getattr(error, "response", None)
    return getattr(error, "status_code", None) or getattr(response, "status_code", None)


def _pause_seconds(error: Exception) -> float:
    response = getattr(error, "response", None)
    headers = getattr(response, "headers", {}) or {}
    raw = headers.get("retry-after") or headers.get("Retry-After")
    try:
        seconds = float(raw)
    except (TypeError, ValueError):
        seconds = DEFAULT_PAUSE_SECONDS
    return max(0.0, min(MAX_PAUSE_SECONDS, seconds))


def remaining_pause(base_url: str, model: str) -> float:
    key = _key(base_url, model)
    with _lock:
        until = _paused_until.get(key)
        if until is None:
            return 0.0
        left = until - monotonic()
        if left <= 0:
            _paused_until.pop(key, None)
            return 0.0
        return left


def is_paused(base_url: str, model: str) -> bool:
    return remaining_pause(base_url, model) > 0


def note_failure(base_url: str, model: str, error: Exception) -> None:
    """Start a pause when ``error`` is an HTTP 429; ignore every other error."""
    if _status_code(error) != 429:
        return
    seconds = _pause_seconds(error)
    if seconds <= 0:
        return
    key = _key(base_url, model)
    with _lock:
        _paused_until[key] = max(_paused_until.get(key, 0.0), monotonic() + seconds)
    logger.warning(json.dumps({"event": "coach_provider_paused", "host": key[0],
                               "model": key[1], "pause_seconds": seconds}))


def note_success(base_url: str, model: str) -> None:
    with _lock:
        _paused_until.pop(_key(base_url, model), None)


def guarded(base_url: str, model: str, call: Callable[[], T]) -> T:
    """Run one provider call and record whether it was rate limited."""
    try:
        result = call()
    except Exception as error:
        note_failure(base_url, model, error)
        raise
    note_success(base_url, model)
    return result


def paused_last(items: list, *, base_url=lambda item: getattr(item, "base_url", ""),
                model=lambda item: getattr(item, "model", "")) -> list:
    """Same order, except paused providers move to the end."""
    return sorted(items, key=lambda item: is_paused(base_url(item) or "", model(item) or ""))


def reset() -> None:
    """Clear all pauses (tests)."""
    with _lock:
        _paused_until.clear()
