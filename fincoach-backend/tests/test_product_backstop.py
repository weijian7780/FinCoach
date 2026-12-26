"""Product check on model-written replies: by meaning, with an on/off setting.

Casual, personal and agent replies are not research answers, so their only
product check was a word pattern. It misread ordinary advice ("open a savings
account with automatic transfers") and missed pushes without its trigger words
("sign up for <brand>"). The checker now judges by meaning:

* setting off: only replies the word check flags are judged;
* setting on: every model-written reply is judged, except a clarification
  question, which keeps the word check first so ordinary questions add no wait.

Only a clear "allowed" keeps the advice. A confirmed recommendation gets the
product redirect; anything unresolved gets an honest "couldn't double-check"
message. Verified figures stay either way. The sentences are test data only.
"""
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from app.config import COACH_PRODUCT_RECHECK_SECONDS
from app.llm import LLMResult
from app.rag import service, verifier
from app.rag.grounding import GroundingClaim, contains_specific_product_recommendation, unchecked_advice_message
from app.rag.routing import CoachingRoute, route_coach_message

QUESTION = "any tips for me today?"
ORDINARY = ("Open a separate savings account with automatic transfers for the RM400 "
            "savings portion each payday.")
PUSH = "You should open a Maybank savings account today."
HIDDEN_PUSH = "Sign up for StashAway and put your savings there."
UNFLAGGED = "Track your spending every week and set a small savings goal."
REDIRECT = "does not recommend or rank"
HONEST = "couldn't double-check this advice"


def _send(monkeypatch, draft, verdict, *, every_reply=False):
    calls = []

    def judge(question, text, claims, *, timeout_seconds):
        calls.append({"question": question, "text": text,
                      "claims": [claim.text for claim in claims], "timeout": timeout_seconds})
        if isinstance(verdict, Exception):
            raise verdict
        return verdict

    monkeypatch.setattr(service, "judge_product_policy", judge)
    monkeypatch.setattr(service, "COACH_PRODUCT_CHECK_EVERY_REPLY", every_reply)
    repository = MagicMock(user_id="user-1")
    repository.require_session.return_value = {"id": "session-1", "title": "New conversation"}
    repository.find_user_message.return_value = None
    repository.insert_user_message.return_value = {
        "id": "message-1", "session_id": "session-1", "role": "user", "content": QUESTION}
    repository.list_messages.return_value = []
    repository.complete_turn.side_effect = lambda **kwargs: kwargs["assistant_payload"]
    with (patch("app.rag.service.retrieve"),
          patch("app.rag.service.generate_result", return_value=LLMResult(draft, "test-model"))):
        result = service.CoachingService(repository, MagicMock()).send_message(
            "session-1", "message-1", QUESTION)
    return result["assistant_message"]["content"], calls


# ---- Setting off: the word check decides what is checked ----------------------------

def test_the_word_check_flags_ordinary_advice_and_misses_a_hidden_push():
    # Documents both word-check failures; the word check itself is unchanged.
    assert route_coach_message(QUESTION) == CoachingRoute.CASUAL
    assert contains_specific_product_recommendation(ORDINARY)
    assert not contains_specific_product_recommendation(HIDDEN_PUSH)
    assert not contains_specific_product_recommendation(UNFLAGGED)


def test_ordinary_advice_reaches_the_user_when_the_checker_allows_it(monkeypatch):
    content, calls = _send(monkeypatch, ORDINARY, ("allowed", (), None))
    assert "automatic transfers" in content
    assert REDIRECT not in content and HONEST not in content
    assert len(calls) == 1


def test_a_confirmed_push_gets_the_product_redirect(monkeypatch):
    content, calls = _send(monkeypatch, PUSH, ("recommendation", (1,), "Maybank"))
    assert "Maybank" not in content
    assert REDIRECT in content
    assert len(calls) == 1


@pytest.mark.parametrize("verdict", ["uncertain", "unavailable", "invalid", "contradictory"])
def test_an_unresolved_check_leaves_the_advice_out_honestly(monkeypatch, verdict):
    # Never more than before: the advice is still left out. The message now says
    # what happened instead of claiming a product was recommended.
    content, _ = _send(monkeypatch, ORDINARY, (verdict, (), None))
    assert "automatic transfers" not in content
    assert HONEST in content and REDIRECT not in content


def test_unflagged_reply_costs_no_checker_call_with_the_setting_off(monkeypatch):
    content, calls = _send(monkeypatch, UNFLAGGED, ("recommendation", (1,), "x"))
    assert "Track your spending every week" in content
    assert calls == []


def test_checker_gets_the_question_and_masked_amounts_within_its_time_limit(monkeypatch):
    _, calls = _send(monkeypatch, ORDINARY, ("allowed", (), None))
    sent = calls[0]
    assert sent["question"] == QUESTION
    assert "RM[number]" in sent["text"] and "400" not in sent["text"]
    assert sent["claims"] and all("400" not in claim for claim in sent["claims"])
    assert 0 < sent["timeout"] <= COACH_PRODUCT_RECHECK_SECONDS


# ---- Setting on: every model-written reply is judged by meaning ---------------------

def test_every_reply_checking_catches_a_push_the_word_check_misses(monkeypatch):
    content, calls = _send(monkeypatch, HIDDEN_PUSH, ("recommendation", (1,), "StashAway"), every_reply=True)
    assert "StashAway" not in content
    assert REDIRECT in content
    assert len(calls) == 1


def test_every_reply_checking_keeps_ordinary_advice_it_allows(monkeypatch):
    content, calls = _send(monkeypatch, UNFLAGGED, ("allowed", (), None), every_reply=True)
    assert "Track your spending every week" in content
    assert len(calls) == 1


def test_every_reply_checking_is_honest_when_the_check_cannot_finish(monkeypatch):
    content, _ = _send(monkeypatch, UNFLAGGED, ("unavailable", (), None), every_reply=True)
    assert "Track your spending every week" not in content
    assert HONEST in content and REDIRECT not in content


def _clarify(monkeypatch, question, verdict):
    from test_semantic_reads import _interpreted
    from test_semantic_reads import _send as send_read
    calls = []

    def judge(*args, **kwargs):
        calls.append(args)
        return verdict

    monkeypatch.setattr(service, "judge_product_policy", judge)
    monkeypatch.setattr(service, "COACH_PRODUCT_CHECK_EVERY_REPLY", True)
    _interpreted(monkeypatch, {"route": "personal_finance", "read": {
        "operation": "get_spending_summary", "category": {"decision": "unclear"}},
        "clarification": question})
    return send_read("how much did i spend on that"), calls


def test_an_ordinary_clarification_question_adds_no_check(monkeypatch):
    question = "Which category do you mean?"
    message, calls = _clarify(monkeypatch, question, ("recommendation", (1,), "x"))
    assert calls == []
    assert message["content"] == question
    assert (message.get("ui_payload") or {}).get("question") == question


@pytest.mark.parametrize("verdict,expected", [
    (("recommendation", (1,), "maybank"), REDIRECT),
    (("unavailable", (), None), HONEST),
])
def test_a_push_hidden_in_a_question_is_caught_and_not_saved(monkeypatch, verdict, expected):
    question = "Open a savings account with maybank first - which category do you mean?"
    message, calls = _clarify(monkeypatch, question, verdict)
    assert len(calls) == 1
    assert "maybank" not in message["content"].lower()
    assert expected in message["content"]
    # The replaced question must not stay saved behind the reply. The
    # interpreter's own notes for the next turn (intent_context, never shown)
    # are kept as they are for every interpreted turn.
    payload = message.get("ui_payload") or {}
    assert "question" not in payload and payload.get("type") != "clarification"
    shown = {key: value for key, value in payload.items() if key != "intent_context"}
    assert "maybank" not in json.dumps(shown).lower()


# ---- Personal replies keep their verified figures --------------------------------

@pytest.mark.parametrize("every_reply", [False, True])
@pytest.mark.parametrize("checker,advice_shown", [
    (TypeError("unhashable type: 'list'"), False),
    (("unavailable", (), None), False),
    (("allowed", (), None), True),
])
def test_personal_reply_keeps_verified_figures(monkeypatch, every_reply, checker, advice_shown):
    from test_semantic_reads import SEPTEMBER_SPENDING, _explanation, _interpreted
    from test_semantic_reads import _send as send_read

    def judge(*args, **kwargs):
        if isinstance(checker, Exception):
            raise checker
        return checker
    monkeypatch.setattr(service, "judge_product_policy", judge)
    monkeypatch.setattr(service, "COACH_PRODUCT_CHECK_EVERY_REPLY", every_reply)
    _interpreted(monkeypatch, SEPTEMBER_SPENDING)
    monkeypatch.setattr(service, "generate_result", _explanation(
        "Open a savings account with automatic transfers so part of your allowance is saved first."))
    content = send_read("how much did i spend in september")["content"]
    assert content.startswith("Recorded expenses from 2026-09-01 to 2026-09-30: RM350.00")
    assert ("automatic transfers" in content) is advice_shown
    assert HONEST not in content


# ---- A broken or contradictory checker answer is never read as allowed -------------

def _fake_checker(monkeypatch, reply):
    requests = []

    class Completions:
        def create(self, **kwargs):
            requests.append(kwargs)
            return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=reply))])

    monkeypatch.setattr(verifier, "_verifier_settings",
                        lambda fallback=False: ("https://checker.test/v1", "test-key", "test-model", {}))
    monkeypatch.setattr(verifier, "fit_request", lambda base_url, request: request)
    monkeypatch.setattr(verifier, "_create_verifier_client",
                        lambda **kwargs: SimpleNamespace(chat=SimpleNamespace(completions=Completions())))
    return requests


@pytest.mark.parametrize("policy,expected", [
    ({"verdict": "allowed", "claim_ids": [], "named_entity": None}, ("allowed", (), None)),
    ({"verdict": "allowed", "claim_ids": [1], "named_entity": "Maybank"}, ("contradictory", (1,), "Maybank")),
    ({"verdict": "allowed", "claim_ids": [1], "named_entity": "Somebody"}, ("invalid", (), None)),
    ({"verdict": "allowed", "claim_ids": [], "named_entity": "Maybank"}, ("invalid", (), None)),
    ({"verdict": "uncertain", "claim_ids": [1], "named_entity": "Maybank"}, ("uncertain", (), None)),
    ({"verdict": "recommendation", "claim_ids": [1], "named_entity": "Maybank"},
     ("recommendation", (1,), "Maybank")),
    ({"verdict": "recommendation", "claim_ids": [1], "named_entity": "Somebody"}, ("uncertain", (), None)),
])
def test_how_each_verdict_is_read(policy, expected):
    assert verifier._read_product_policy({"product_policy": policy}, {1}, PUSH) == expected


@pytest.mark.parametrize("verdict", [["allowed"], {"value": "allowed"}, 1, None])
def test_a_verdict_that_is_not_a_word_is_invalid_not_a_crash(monkeypatch, verdict):
    _fake_checker(monkeypatch, json.dumps({"product_policy": {"verdict": verdict}}))
    claims = [GroundingClaim(1, ORDINARY, ())]
    assert verifier.judge_product_policy(QUESTION, ORDINARY, claims, timeout_seconds=5)[0] == "invalid"
    # Research answers read their checker's verdict with the same function.
    assert verifier._read_product_policy({"product_policy": {"verdict": verdict}}, {1}, ORDINARY) == (
        "invalid", (), None)


def test_a_failure_before_the_call_is_unavailable(monkeypatch):
    def broken(*args, **kwargs):
        raise RuntimeError("settings unavailable")
    monkeypatch.setattr(verifier, "_verifier_settings", broken)
    claims = [GroundingClaim(1, ORDINARY, ())]
    assert verifier.judge_product_policy(QUESTION, ORDINARY, claims, timeout_seconds=5)[0] == "unavailable"


def test_a_crashing_checker_gives_a_reply_not_an_error(monkeypatch):
    content, calls = _send(monkeypatch, ORDINARY, TypeError("unhashable type: 'list'"))
    assert HONEST in content and "automatic transfers" not in content
    assert len(calls) == 1


def test_judge_and_recheck_share_the_rule_but_not_the_note(monkeypatch):
    requests = _fake_checker(monkeypatch, json.dumps({"product_policy": {
        "verdict": "allowed", "claim_ids": [], "named_entity": None}}))
    claims = [GroundingClaim(1, ORDINARY, ())]
    assert verifier.judge_product_policy(QUESTION, ORDINARY, claims, timeout_seconds=5)[0] == "allowed"
    assert verifier.recheck_product_policy(QUESTION, ORDINARY, claims, "the verdict was uncertain",
                                           timeout_seconds=5)[0] == "allowed"
    judged, rechecked = (request["messages"][1]["content"] for request in requests)
    assert verifier._PRODUCT_RULE in judged and verifier._PRODUCT_RULE in rechecked
    assert "A wording pattern matched this draft" in judged and "could not be used" not in judged
    # The research recheck sends exactly the note it always sent.
    assert "\nYour previous product_policy could not be used: the verdict was uncertain\n" in rechecked


def test_judge_recommendation_must_name_something_in_the_draft(monkeypatch):
    _fake_checker(monkeypatch, json.dumps({"product_policy": {
        "verdict": "recommendation", "claim_ids": [1], "named_entity": "Maybank"}}))
    claims = [GroundingClaim(1, PUSH, ())]
    assert verifier.judge_product_policy(QUESTION, PUSH, claims, timeout_seconds=5) == (
        "recommendation", (1,), "Maybank")


def test_judge_without_time_or_reply_is_unavailable(monkeypatch):
    claims = [GroundingClaim(1, ORDINARY, ())]
    assert verifier.judge_product_policy(QUESTION, ORDINARY, claims, timeout_seconds=0)[0] == "unavailable"
    _fake_checker(monkeypatch, "not json")
    assert verifier.judge_product_policy(QUESTION, ORDINARY, claims, timeout_seconds=5)[0] == "unavailable"


# ---- Research answers: a plain timeout keeps them; an unresolved contradiction --------
# ---- drops only the sentence it pointed at -----------------------------------------

@pytest.mark.parametrize("recheck", ["unavailable", "uncertain", "invalid"])
def test_research_contradiction_left_unresolved_drops_only_that_sentence(monkeypatch, recheck):
    from test_product_policy import OTHER, STEERING, _check, _draft, _verified
    checked, seen = _check(monkeypatch, _draft(OTHER, STEERING),
                           _verified(2, "contradictory", (2,), "Acme Securities", part_claims=(("p1", (1,)),)),
                           recheck=(recheck, (), None))
    assert len(seen["rechecks"]) == 1
    assert checked.is_valid and "Acme" not in checked.approved_text
    assert "share of ownership" in checked.approved_text
    assert checked.diagnostics["product_policy"]["decided_by"] == f"recheck_{recheck}_contradiction"


def test_research_contradiction_resolved_as_allowed_keeps_the_answer(monkeypatch):
    from test_product_policy import OTHER, STEERING, _check, _draft, _verified
    checked, _ = _check(monkeypatch, _draft(OTHER, STEERING),
                        _verified(2, "contradictory", (2,), "Acme Securities", part_claims=(("p1", (1, 2)),)),
                        recheck=("allowed", (), None))
    assert checked.is_valid and "Acme" in checked.approved_text


# ---- The message and the setting ------------------------------------------------

def test_the_honest_message_exists_in_every_language():
    assert len({unchecked_advice_message(language) for language in ("en", "ms", "zh", "ta")}) == 4
    assert HONEST in unchecked_advice_message("en")
    assert unchecked_advice_message("en-MY") == unchecked_advice_message() == unchecked_advice_message("fr")
    assert REDIRECT not in unchecked_advice_message()


def test_the_setting_is_off_unless_turned_on_and_docker_turns_it_on(monkeypatch):
    from app import config
    monkeypatch.delenv("COACH_PRODUCT_CHECK_EVERY_REPLY", raising=False)
    assert config._environment_flag("COACH_PRODUCT_CHECK_EVERY_REPLY", False) is False
    monkeypatch.setenv("COACH_PRODUCT_CHECK_EVERY_REPLY", "true")
    assert config._environment_flag("COACH_PRODUCT_CHECK_EVERY_REPLY", False) is True
    compose = (Path(__file__).resolve().parents[1] / "docker-compose.yml").read_text(encoding="utf-8")
    assert 'COACH_PRODUCT_CHECK_EVERY_REPLY: "true"' in compose
