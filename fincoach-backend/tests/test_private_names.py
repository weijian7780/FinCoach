"""A category name the user made up never reaches an AI service, and the user never sees its stand-in. Offline, no AI."""

import json
import re
from datetime import datetime, timezone
from unittest.mock import MagicMock

import pytest
from made_up_students import TODAY, records, second_student
from test_category_interpretation_contract import USER_ID, StoredClient

import app.llm as llm
import app.rag.service as service
from app.agent_tools import AgentToolExecutor
from app.rag import request_interpretation as intent
from app.rag.private_names import PrivateNames


# ---- The stand-ins themselves ----

def test_names_are_hidden_whatever_their_capitals_and_come_back_as_the_user_wrote_them():
    names = PrivateNames(["Boba Runs", "Gym"])
    hidden = names.hide("why BOBA  runs and gym cost so much? Gymnastics is something else")
    assert hidden == "why CATEGORY_A and CATEGORY_B cost so much? Gymnastics is something else"
    assert names.show("CATEGORY_A rose, category_b fell, {{CATEGORY_A}} and {{category_a_name}} too.") == (
        "Boba Runs rose, Gym fell, Boba Runs and Boba Runs too.")


def test_ordinary_words_are_never_taken_for_a_stand_in():
    names = PrivateNames(["Boba Runs", "Savings", "Food Budget"])
    assert names.show("Pick one category a week; {{category_a_spending}} stays a field.") == "Pick one category a week; {{category_a_spending}} stays a field."
    # A category called after the app's own words hides nothing: "my savings" has to stay readable.
    assert names.hide("how are my savings") == "how are my savings"
    assert names.hide("my food budget") == "my CATEGORY_C"


def test_many_names_get_different_stand_ins():
    names = PrivateNames([f"Own {number}" for number in range(40)])
    assert len(set(names.tokens.values())) == 40 and names.tokens["Own 26"] == "CATEGORY_AA"
    text = "Own 26, own 1 and Own 39"
    assert names.show(names.hide(text)) == "Own 26, Own 1 and Own 39"


def test_an_interpretation_comes_back_with_the_real_name_and_its_fixed_values():
    names = PrivateNames(["Boba Runs"])
    proposal = intent.IntentProposal.model_validate({"route": "personal_finance", "goal": "explain", "read": {
        "operation": "get_spending_summary", "category": {"decision": "named", "name": "CATEGORY_A"}, "period": {"kind": "default"}}})
    reading = intent.InterpretedRequest(proposal, intent.compile_read(proposal, TODAY), None, context={"proposal": proposal.model_dump()})
    shown = names.show_all(reading)
    assert shown.proposal.read.category.name == "Boba Runs" and shown.resolved.arguments["category_name"] == "Boba Runs"
    assert shown.context["proposal"]["read"]["category"]["name"] == "Boba Runs"
    assert shown.resolved.route is reading.resolved.route and shown.resolved.readiness is reading.resolved.readiness


# ---- One whole message: everything the coach would send is recorded ----

def _message(monkeypatch, question, reading, reply, *, rows=None, history=(), judge=("allowed", (), None, ())):
    sent = {"read question": [], "write": [], "check": []}
    monkeypatch.setattr(service, "COACH_LLM_INTERPRETATION_ENABLED", True)
    monkeypatch.setattr(service, "COACH_PRODUCT_CHECK_EVERY_REPLY", True)
    monkeypatch.setattr(service, "AgentToolExecutor", lambda *args, **kwargs: AgentToolExecutor(
        *args, **{**kwargs, "now": lambda: datetime(TODAY.year, TODAY.month, TODAY.day, 4, tzinfo=timezone.utc)}))
    monkeypatch.setattr(intent, "generate_validated_interpretation", lambda prompt, *, validate, **_: (
        sent["read question"].append(prompt) or validate(json.dumps(reading))))
    monkeypatch.setattr(service, "generate_result", lambda prompt, **_: sent["write"].append(prompt) or llm.LLMResult(content=reply, model="ai"))
    monkeypatch.setattr(service, "judge_product_policy", lambda question, draft, claims, **options: (
        sent["check"].append(json.dumps([question, draft, [claim.text for claim in claims], list(options.get("record_facts") or ())], ensure_ascii=False))
        or judge))
    repository = MagicMock(user_id=USER_ID)
    repository.require_session.return_value = {"id": "s", "title": "Existing"}
    repository.find_user_message.return_value = None
    repository.insert_user_message.return_value = {"id": "m"}
    repository.list_messages.return_value = list(history)
    repository.complete_turn.side_effect = lambda **kw: kw["assistant_payload"]
    client = StoredClient(second_student() if rows is None else rows)
    message = service.CoachingService(repository, client).send_message("s", "m", question)["assistant_message"]
    return message, sent


def _reading(operation="get_spending_summary", category="CATEGORY_A", goal="explain", **extra):
    return {"route": "personal_finance", "goal": goal, "response_language": "en", "read": {
        "operation": operation, "category": {"decision": "named", "name": category} if category else {"decision": "none"}, "period": {"kind": "default"}, **extra}}


def _history(goal):
    # Another goal than the new question: the same reading twice in a row is asked twice, on purpose.
    earlier = "advise" if goal == "show" else "show"
    reading = intent.IntentProposal.model_validate(_reading(category="Boba Runs", goal=earlier)).model_dump()
    return [
        {"id": "u1", "role": "user", "content": "how much on boba runs", "status": "completed"},
        {"id": "a1", "role": "assistant", "status": "completed", "content": "Boba Runs category: RM154.00.",
         "ui_payload": {"intent_context": {"version": 1, "anchor_date": "2026-12-25", "proposal": reading}}},
    ]


@pytest.mark.parametrize("goal", ["show", "explain", "advise", "plan"])
def test_no_ai_call_of_a_message_sees_the_name(monkeypatch, goal):
    reply = "You paid for CATEGORY_A more often: {{category_a_payments}} times, so it reached {{category_a_spending}}."
    message, sent = _message(monkeypatch, "why did my BOBA RUNS go up", _reading(goal=goal), reply, history=_history(goal))
    assert all(len(calls) == 1 for calls in sent.values()), {job: len(calls) for job, calls in sent.items()}
    for job, (prompt,) in sent.items():
        assert not re.search(r"boba", prompt, re.IGNORECASE), job
        assert "CATEGORY_A" in prompt, job
    assert '"private_categories": {"CATEGORY_A": ' in sent["read question"][0]
    # The reader gets the real name, and so do the saved context and the database read.
    assert message["content"].endswith("You paid for Boba Runs more often: 8 times, so it reached RM154.00.")
    assert "CATEGORY_" not in json.dumps(message, default=str)
    assert message["ui_payload"]["intent_context"]["proposal"]["read"]["category"]["name"] == "Boba Runs"


def test_other_records_hide_it_too(monkeypatch):
    message, sent = _message(monkeypatch, "find my boba runs payments", _reading("search_transactions", goal="explain"),
                             "The largest CATEGORY_A payment was RM29.00.")
    assert not re.search(r"boba", "".join(sent["write"] + sent["check"]), re.IGNORECASE) and "CATEGORY_A" in sent["write"][0]
    assert "The largest Boba Runs payment was RM29.00." in message["content"]


@pytest.mark.parametrize("operation", ["get_spending_summary", "search_transactions"])
def test_a_chinese_name_is_hidden_on_every_path(monkeypatch, operation):
    rows = records({"2026-12": {"奶茶": [(3, 90.5), (9, 80)], "Food": [(4, 20.4)]}}, own_categories=["奶茶"], limits={})
    message, sent = _message(monkeypatch, "为什么奶茶花这么多", _reading(operation), "CATEGORY_A 最大的一笔是RM90.50。", rows=rows)
    everything = "".join(sum(sent.values(), []))
    assert "奶茶" not in everything and "\\u5976" not in everything and "为什么CATEGORY_A花这么多" in everything
    assert message["content"].endswith("奶茶 最大的一笔是RM90.50。")


def test_a_question_that_names_no_private_category_is_sent_exactly_as_before(monkeypatch):
    _, sent = _message(monkeypatch, "why did my food go up", _reading(category="Food"), "Food took {{food_spending}}.")
    assert "private_categories" not in sent["read question"][0] and "CATEGORY_" not in sent["read question"][0]
    plain = records()
    _, without = _message(monkeypatch, "why did my food go up", _reading(category="Food"), "Food took {{food_spending}}.", rows=plain)
    assert without["read question"] == sent["read question"]


# ---- What the one product check is asked, and what its answer does ----

REPLY = "You paid for CATEGORY_A more often. It cost {{category_a_more_than_before}} more than in November. Sales at the shop made it worse. Try Tealive instead. " \
        "You still have {{left_in_budget}} left of your budget."


def test_the_check_gets_meanings_and_no_amounts(monkeypatch):
    _, sent = _message(monkeypatch, "why did my boba runs go up by RM74", _reading(), REPLY)
    question, draft, claims, facts = json.loads(sent["check"][0])
    assert question == "why did my CATEGORY_A go up by RM[number]" and draft == "\n".join(claims)
    assert claims[1] == "It cost [how much more was spent on CATEGORY_A than in November 2026] more than in November."
    assert claims[0] == "You paid for CATEGORY_A more often."
    assert not re.search(r"RM\s?\d|\{", draft)
    assert facts[:6] == ["All spending: within its budget, more spent than in November 2026",
                         "CATEGORY_A: no limit set, more spent than in November 2026, paid more often than in November 2026, smaller payments on average than in November 2026",
                         "Categories, largest first: Food, CATEGORY_A, Transport, Education, Others",
                         "Paid most often, first to last: CATEGORY_A, Food, Transport, Education and Others (the same)",
                         "CATEGORY_A: what is recorded so far for December 2026 is already above the whole of November 2026. December 2026 is not finished, but it can only rise: it ends above November 2026, and only by how much is open", "December 2026 is not finished: 5 days left after today"]
    assert facts[6:8] == ["Less was spent than the recorded income of December 2026", "Less is left of the recorded income than of the budget, so not all that is left of the budget is there to spend"]
    assert len(facts) == 8  # what the records do not hold is told apart from these: it proves nothing


@pytest.mark.parametrize("judge, gone", [
    (("allowed", (), None, ()), ()),
    (("allowed", (), None, (3,)), ("Sales at the shop",)),                  # a cause the records do not show
    (("recommendation", (4,), "Tealive", (3,)), ("Sales at the shop", "Tealive")),  # a named product too
])
def test_only_the_sentences_the_check_names_go(monkeypatch, judge, gone):
    message, _ = _message(monkeypatch, "why did my boba runs go up", _reading(), REPLY, judge=judge)
    assert message["model"] == "ai"
    for words in ("You paid for Boba Runs more often.", "left of your budget"):
        assert words in message["content"]
    for words in ("Sales at the shop", "Tealive"):
        assert (words in message["content"]) is (words not in gone)


def test_every_sentence_that_names_the_pushed_product_goes(monkeypatch):
    reply = "You paid for CATEGORY_A more often. Tealive is cheaper. Join the Tealive club. You made {{category_a_payments}} payments."
    message, _ = _message(monkeypatch, "why did my boba runs go up", _reading(), reply, judge=("recommendation", (3,), "Tealive", ()))
    assert "Tealive" not in message["content"] and message["content"].endswith("You paid for Boba Runs more often. You made 8 payments.")


@pytest.mark.parametrize("judge", [("unavailable", (), None), ("uncertain", (), None), ("invalid", (), None, (1,)), ("recommendation", (), None), "broken"])
def test_without_a_clear_answer_the_ai_text_is_not_shown(monkeypatch, judge):
    message, sent = _message(monkeypatch, "why did my boba runs go up", _reading(), REPLY, judge=judge)
    assert message["model"] == "fincoach-verified-read" and "Tealive" not in message["content"] and len(sent["check"]) == 1
    assert "You made 8 Boba Runs payments so far in December 2026, compared with 3 in November 2026." in message["content"]


def test_a_failing_name_list_never_costs_the_answer(monkeypatch):
    monkeypatch.setattr(AgentToolExecutor, "own_category_names", lambda self: 1 / 0)
    message, sent = _message(monkeypatch, "why did my food go up", _reading(category="Food"), "Food took {{food_spending}} so far.")
    assert "Food" in message["content"] and message["model"]
    assert "Boba" not in sent["write"][0]  # the records themselves say which category is the user's own
