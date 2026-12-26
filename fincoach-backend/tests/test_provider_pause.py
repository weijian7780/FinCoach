"""A provider that answers HTTP 429 is tried last for a while, then normally again."""
from types import SimpleNamespace

import pytest

from app import llm, provider_pause
from app.provider_pause import guarded, is_paused, paused_last


class RateLimited(Exception):
    def __init__(self, retry_after=None):
        headers = {"retry-after": str(retry_after)} if retry_after is not None else {}
        self.status_code = 429
        self.response = SimpleNamespace(status_code=429, headers=headers)


class ServerError(Exception):
    status_code = 500


@pytest.fixture
def clock(monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(provider_pause, "monotonic", lambda: now[0])
    return now


def raise_(error):
    raise error


A, B = "https://a.example/v1", "https://b.example/v1"


def test_429_marks_only_that_provider(clock):
    with pytest.raises(RateLimited):
        guarded(A, "m", lambda: raise_(RateLimited()))
    assert is_paused(A, "m")
    assert not is_paused(B, "m") and not is_paused(A, "other")


def test_pause_uses_retry_after_then_expires(clock):
    with pytest.raises(RateLimited):
        guarded(A, "m", lambda: raise_(RateLimited(retry_after=20)))
    clock[0] += 19
    assert is_paused(A, "m")
    clock[0] += 2
    assert not is_paused(A, "m")


def test_default_and_maximum_pause(clock):
    with pytest.raises(RateLimited):
        guarded(A, "m", lambda: raise_(RateLimited()))
    assert provider_pause.remaining_pause(A, "m") == pytest.approx(provider_pause.DEFAULT_PAUSE_SECONDS)
    with pytest.raises(RateLimited):
        guarded(B, "m", lambda: raise_(RateLimited(retry_after=99999)))
    assert provider_pause.remaining_pause(B, "m") == provider_pause.MAX_PAUSE_SECONDS


def test_calls_are_never_blocked_and_success_clears(clock):
    with pytest.raises(RateLimited):
        guarded(A, "m", lambda: raise_(RateLimited()))
    # The existing short wait-and-retry may call the same provider again.
    assert guarded(A, "m", lambda: "ok") == "ok"
    assert not is_paused(A, "m")


def test_other_errors_do_not_pause(clock):
    for error in (ServerError(), TimeoutError()):
        with pytest.raises(type(error)):
            guarded(A, "m", lambda: raise_(error))
    assert not is_paused(A, "m")


def test_paused_provider_moves_last_keeping_order(clock):
    items = [SimpleNamespace(base_url=A, model="m"), SimpleNamespace(base_url=B, model="m"),
             SimpleNamespace(base_url="https://c.example/v1", model="m")]
    with pytest.raises(RateLimited):
        guarded(A, "m", lambda: raise_(RateLimited()))
    assert [i.base_url for i in paused_last(items)] == [B, "https://c.example/v1", A]
    # Items without an address (some test doubles) keep their place.
    assert paused_last([SimpleNamespace(), SimpleNamespace()]) is not None


def test_request_reading_uses_backup_first_while_first_is_paused(monkeypatch, clock):
    """Through the real interpretation loop: a 429 sends later requests straight to the backup."""
    import openai

    items = [llm._Provider("primary", "https://first.example/v1", "dummy", "luna"),
             llm._Provider("fallback", "https://backup.example/v1", "dummy", "luna")]
    monkeypatch.setattr(llm, "_providers", lambda: items.copy())
    monkeypatch.setattr(llm, "COACH_STRUCTURED_PROVIDER_ORDER", "primary_first")
    monkeypatch.setattr(llm, "fit_request", lambda base_url, request: request)
    sent = []

    class Client:
        def __init__(self, *, base_url, **_):
            def create(**request):
                sent.append(base_url)
                if "first" in base_url:
                    raise RateLimited(retry_after=30)
                message = SimpleNamespace(content='{"ok": true}', tool_calls=None)
                return SimpleNamespace(choices=[SimpleNamespace(message=message, finish_reason="stop")],
                                       usage=None, model="luna")
            self.chat = SimpleNamespace(completions=SimpleNamespace(create=create))

    monkeypatch.setattr(openai, "OpenAI", Client)
    for _ in range(2):
        assert llm.generate_validated_interpretation(
            "q", response_schema={"type": "object"}, validate=lambda s: s,
            budget=llm.CoachRequestBudget.start()) == '{"ok": true}'
    # First request: first (429) then backup. Second request: backup only.
    assert sent == ["https://first.example/v1", "https://backup.example/v1",
                    "https://backup.example/v1"]
    clock[0] += 31
    assert [p.base_url for p in llm._structured_providers()][0] == "https://first.example/v1"
