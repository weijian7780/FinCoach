"""A period the user asks for is never swapped in silence, and one left over from an earlier question is not used."""

import json
from datetime import date
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from test_semantic_first_order import USER_ID, StoredClient, _rows, trace  # noqa: F401  (trace is a fixture)

import app.rag.request_interpretation as reader
import app.rag.service as service
from app.llm import CoachRequestBudget
from app.rag.request_interpretation import IntentProposal, ReadConstraintError, interpret_request, load_proposal
from app.rag.routing import ReadReadiness

TODAY = date(2026, 12, 25)
YEAR = {"kind": "range", "start": "2026-01-01", "end": "2026-12-31"}
MESSAGES = reader._ONE_MONTH_MESSAGES
WHICH_MONTH = reader._WHICH_MONTH_MESSAGES
NOT_CERTAIN = ["unclear", TimeoutError("slow"), RuntimeError("no provider"), "{broken", '["earlier"]', '{"period_from": "other"}', "{}"]
MONTH_ONLY = ["predict_savings", "get_weekly_savings_plan", "get_budget_status", "get_category_budget_recommendation"]


def _reading(operation, period=None, goal="show", language="en", amounts=(), **read):
    return IntentProposal(
        route="personal_finance", goal=goal, response_language=language, amounts=list(amounts),
        read={"operation": operation, "category": {"decision": "none"}, "period": period or {"kind": "default"}, **read})


def _turn(asked, proposal, **payload):
    return [{"role": "user", "content": asked, "status": "completed", "ui_payload": {}},
            {"role": "assistant", "content": "RM1,978.11", "status": "completed", "ui_payload": {**payload, "intent_context": {
                "version": 1, "anchor_date": TODAY.isoformat(), "proposal": proposal.model_dump()}}}]


THIS_YEAR = _turn("How much did I spend this year?", _reading("get_spending_summary", YEAR))


def _ask(monkeypatch, *readings, history=THIS_YEAR, source="message"):
    """Made-up AI answers: the readings in order, and where the period comes from."""
    replies, calls, checks = list(readings), [], []

    def generate(prompt, *, response_schema, validate, budget):
        calls.append(prompt)
        return validate(json.dumps(replies.pop(0).model_dump()))

    def small_check(prompt, **_):
        checks.append(prompt)
        if isinstance(source, Exception):
            raise source
        return SimpleNamespace(content=source if source[0] in "{[" else json.dumps({"period_from": source}))

    monkeypatch.setattr(reader, "generate_structured_result", small_check)
    result = interpret_request("the next question", history, today=TODAY, budget=CoachRequestBudget.start(),
                               generate=generate)
    return result, calls, checks


@pytest.mark.parametrize("language", sorted(MESSAGES))
@pytest.mark.parametrize("operation", MONTH_ONLY)
def test_a_year_the_message_asks_for_is_explained(monkeypatch, operation, language):
    result, calls, checks = _ask(monkeypatch, _reading(operation, YEAR, language=language))
    assert result.proposal.unsupported_reason == MESSAGES[language]
    assert result.resolved.tool_name is None and result.resolved.clarification == MESSAGES[language]
    assert len(calls) == 1 and len(checks) == 1


@pytest.mark.parametrize("operation", MONTH_ONLY + ["get_financial_overview"])
def test_a_year_left_over_from_earlier_becomes_this_month(monkeypatch, operation):
    result, calls, checks = _ask(monkeypatch, _reading(operation, YEAR, goal="plan"), source="earlier")
    assert result.resolved.tool_name == operation and result.resolved.arguments["month"] == "2026-12-01"
    assert len(calls) == 1 and len(checks) == 1


def test_without_an_earlier_long_period_it_is_explained_without_asking_the_ai(monkeypatch):
    for history in ([], _turn("and this month?", _reading("get_spending_summary"))):
        result, _, checks = _ask(monkeypatch, _reading("predict_savings", YEAR), history=history)
        assert result.proposal.unsupported_reason == MESSAGES["en"] and checks == []


def test_a_year_that_ended_today_can_still_be_left_over(monkeypatch):
    until_today = _turn("How much did I spend this year?", _reading(
        "get_spending_summary", {"kind": "range", "start": "2026-01-01", "end": "2026-12-25"}))
    result, _, _ = _ask(monkeypatch, _reading("predict_savings", YEAR), history=until_today, source="earlier")
    assert result.resolved.arguments["month"] == "2026-12-01"


@pytest.mark.parametrize("period", [{"kind": "month", "month": "2026-11"},
                                    {"kind": "range", "start": "2026-11-01", "end": "2026-11-30"}])
def test_an_earlier_single_month_still_applies(monkeypatch, period):
    november = _turn("How much did I spend in November?", _reading("get_spending_summary", period))
    result, _, checks = _ask(monkeypatch, _reading("get_budget_status", period), history=november)
    assert result.resolved.arguments["month"] == "2026-11-01" and checks == []


@pytest.mark.parametrize("period", [{"kind": "next_month"}, {"kind": "month", "month": "2027-01"},
                                    {"kind": "range", "start": "2027-01-01", "end": "2027-01-31"}])
def test_next_month_after_a_spending_question_is_a_prediction(monkeypatch, period):
    result, calls, _ = _ask(monkeypatch, _reading("get_spending_summary", period))
    assert result.resolved.tool_name == "predict_savings" and result.resolved.arguments["month"] == "2027-01-01"
    assert len(calls) == 1


@pytest.mark.parametrize("reading", [
    _reading("get_spending_summary", {"kind": "this_month"}), _reading("get_spending_summary", {"kind": "last_month"}),
    _reading("get_spending_summary", {"kind": "next_week"}), _reading("search_transactions", {"kind": "next_month"}),
    _reading("get_spending_summary", {"kind": "next_month"}, category={"decision": "named", "name": "food"}),
])
def test_other_spending_questions_are_read_as_before(monkeypatch, reading):
    result, _, _ = _ask(monkeypatch, reading)
    assert result.resolved.tool_name == reading.read.operation


def test_a_year_to_reach_an_amount_keeps_working_as_before(monkeypatch):
    target = _reading("predict_savings", YEAR, goal="plan", amounts=[{"amount": "3000", "role": "target"}])
    result, _, checks = _ask(monkeypatch, target)
    assert result.resolved.arguments["month"] == "2026-12-01" and checks == []


def test_a_week_and_a_fresh_overview_are_handled_as_before(monkeypatch):
    for reading in (_reading("predict_savings", {"kind": "this_week"}), _reading("get_financial_overview", YEAR)):
        result, _, checks = _ask(monkeypatch, reading, history=[])
        assert result.failure == "read_constraint" and checks == []


def test_the_same_answer_twice_is_read_once_more(monkeypatch):
    same = _reading("get_spending_summary", YEAR)
    result, calls, _ = _ask(monkeypatch, same, _reading("predict_savings", YEAR, language="ms"))
    assert result.proposal.unsupported_reason == MESSAGES["ms"]
    assert len(calls) == 2 and "repeats the last answer exactly" in calls[1]
    result, calls, _ = _ask(monkeypatch, same, same)
    assert result.resolved.tool_name == "get_spending_summary" and len(calls) == 2


def test_advice_on_the_same_records_is_not_a_repeat(monkeypatch):
    result, calls, _ = _ask(monkeypatch, _reading("get_spending_summary", YEAR, goal="plan"))
    assert result.resolved.tool_name == "get_spending_summary" and len(calls) == 1


def test_the_explanation_can_be_answered_with_a_month(monkeypatch):
    explained, _, _ = _ask(monkeypatch, _reading("predict_savings", YEAR))
    assert all(len(text) <= 240 for text in MESSAGES.values())
    assert load_proposal(explained.context["proposal"]).read.operation == "predict_savings"
    history = THIS_YEAR + _turn("How much can I save this year?", load_proposal(explained.context["proposal"]),
                                type="clarification", question=MESSAGES["en"])
    result, calls, _ = _ask(monkeypatch, _reading("predict_savings", {"kind": "next_month"}), history=history)
    assert result.resolved.arguments["month"] == "2027-01-01" and MESSAGES["en"] in calls[0]


def test_the_small_check_sees_questions_and_dates_but_no_amounts(monkeypatch):
    _, _, checks = _ask(monkeypatch, _reading("predict_savings", YEAR))
    assert "the next question" in checks[0] and "How much did I spend this year?" in checks[0]
    assert "2026-01-01" in checks[0] and "RM" not in checks[0]


def test_a_second_look_at_a_refusal_ends_in_the_same_explanation(monkeypatch):
    refused = IntentProposal(route="personal_finance", unsupported_reason="Not supported.")
    result, calls, _ = _ask(monkeypatch, refused, _reading("predict_savings", YEAR))
    assert result.proposal.unsupported_reason == MESSAGES["en"] and len(calls) == 2
    result, calls, _ = _ask(monkeypatch, refused, refused)
    assert result.proposal.unsupported_reason == "Not supported." and len(calls) == 2


@pytest.mark.parametrize("operation", ["get_savings_goals", "predict_savings", "get_budget_status"])
def test_a_year_that_the_reading_lost_is_explained(monkeypatch, operation):
    lost = _reading(operation, language="ms").model_copy(update={"relation": "follow_up"})
    result, calls, checks = _ask(monkeypatch, lost, source="message")
    assert result.proposal.unsupported_reason == MESSAGES["ms"] and len(calls) == 1 and len(checks) == 1
    result, _, _ = _ask(monkeypatch, lost, source="earlier")
    assert result.resolved.tool_name == operation and result.resolved.clarification is None


def test_the_lost_year_check_is_only_asked_when_it_can_matter(monkeypatch):
    follow_up = {"relation": "follow_up"}
    this_month = _reading("predict_savings", {"kind": "this_month"}).model_copy(update=follow_up)
    spending = _reading("get_spending_summary").model_copy(update=follow_up)
    for reading, history in ((this_month, THIS_YEAR), (spending, THIS_YEAR), (_reading("predict_savings"), THIS_YEAR),
                             (_reading("predict_savings").model_copy(update=follow_up), [])):
        result, _, checks = _ask(monkeypatch, reading, history=history)
        assert result.resolved.tool_name == reading.read.operation and checks == []


def test_a_repeated_question_is_still_answered_when_the_second_look_fails(monkeypatch):
    same = _reading("get_spending_summary", YEAR)
    replies = [same, TimeoutError("slow")]
    monkeypatch.setattr(reader, "generate_structured_result", lambda *_, **__: pytest.fail("no period check needed"))

    def generate(prompt, *, response_schema, validate, budget):
        reply = replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return validate(json.dumps(reply.model_dump()))

    result = interpret_request("How much did I spend this year?", THIS_YEAR, today=TODAY,
                               budget=CoachRequestBudget.start(), generate=generate)
    assert result.resolved.tool_name == "get_spending_summary" and result.resolved.arguments["start_date"] == "2026-01-01"


@pytest.mark.parametrize("repeated", [
    _reading("get_budget_status"), _reading("predict_savings", {"kind": "next_month"}), _reading("get_savings_goals"),
    _reading("search_transactions", merchant="Grab"), _reading("get_upcoming_reminders"),
])
def test_any_question_asked_twice_gets_the_same_answer_twice(monkeypatch, repeated):
    result, calls, _ = _ask(monkeypatch, repeated, repeated, history=_turn("the same question", repeated))
    assert result.resolved.tool_name == repeated.read.operation and result.proposal.unsupported_reason is None
    assert len(calls) == 2


def test_a_question_repeated_after_small_talk_needs_no_second_look(monkeypatch):
    history = THIS_YEAR + _turn("good", IntentProposal(route="casual"))
    result, calls, _ = _ask(monkeypatch, _reading("get_spending_summary", YEAR), history=history)
    assert result.resolved.tool_name == "get_spending_summary" and len(calls) == 1


def test_a_year_inherited_across_small_talk_becomes_this_month(monkeypatch):
    history = THIS_YEAR + _turn("good", IntentProposal(route="casual"))
    result, _, checks = _ask(monkeypatch, _reading("get_financial_overview", YEAR, goal="plan"), history=history,
                             source="earlier")
    assert result.resolved.arguments["month"] == "2026-12-01" and len(checks) == 1


# ---- Not certain, or the small check fails or times out: ask, never choose this month in silence ----

def _asks_which_month(result, language="en"):
    assert result.resolved.clarification == WHICH_MONTH[language] == result.proposal.clarification
    assert result.resolved.readiness == ReadReadiness.NEEDS_CLARIFICATION and result.proposal.unsupported_reason is None


@pytest.mark.parametrize("source", NOT_CERTAIN)
@pytest.mark.parametrize("operation", MONTH_ONLY + ["get_financial_overview"])
def test_an_uncertain_year_in_the_reading_is_asked_about(monkeypatch, operation, source):
    result, calls, checks = _ask(monkeypatch, _reading(operation, YEAR, goal="plan"), source=source)
    _asks_which_month(result)
    assert len(calls) == 1 and len(checks) == 1


@pytest.mark.parametrize("source", NOT_CERTAIN)
@pytest.mark.parametrize("operation", MONTH_ONLY + ["get_financial_overview"])
def test_a_follow_up_whose_period_may_be_lost_is_asked_about(monkeypatch, operation, source):
    follow_up = _reading(operation).model_copy(update={"relation": "follow_up"})
    result, calls, checks = _ask(monkeypatch, follow_up, source=source)
    _asks_which_month(result)
    assert len(calls) == 1 and len(checks) == 1


@pytest.mark.parametrize("language", sorted(WHICH_MONTH))
def test_the_question_is_asked_in_the_language_of_the_user(monkeypatch, language):
    result, _, _ = _ask(monkeypatch, _reading("predict_savings", YEAR, language=language), source=TimeoutError("slow"))
    _asks_which_month(result, language)
    assert set(WHICH_MONTH) == set(MESSAGES) and len(WHICH_MONTH[language]) <= 240


def test_saved_goals_have_no_month_so_they_are_shown_when_it_is_not_certain(monkeypatch):
    goals = _reading("get_savings_goals").model_copy(update={"relation": "follow_up"})
    result, _, _ = _ask(monkeypatch, goals, source=TimeoutError("slow"))
    assert result.resolved.tool_name == "get_savings_goals" and "month" not in result.resolved.arguments


def test_the_month_given_as_the_answer_is_used(monkeypatch):
    asked, _, _ = _ask(monkeypatch, _reading("predict_savings", YEAR), source="unclear")
    history = THIS_YEAR + _turn("how about savings?", load_proposal(asked.context["proposal"]), type="clarification",
                                question=WHICH_MONTH["en"])
    for period, month in (({"kind": "this_month"}, "2026-12-01"), ({"kind": "next_month"}, "2027-01-01")):
        answer = _reading("predict_savings", period).model_copy(update={"relation": "follow_up"})
        result, calls, checks = _ask(monkeypatch, answer, history=history, source=TimeoutError("slow"))
        assert result.resolved.arguments["month"] == month and result.resolved.clarification is None
        assert WHICH_MONTH["en"] in calls[0] and len(calls) == 1 and checks == []


def _two_readings(monkeypatch, first, corrected, history=()):
    """The real reader's two attempts: a refused first reading is corrected once."""
    monkeypatch.setattr(reader, "generate_structured_result", lambda *_, **__: pytest.fail("no check is needed"))

    def generate(prompt, *, response_schema, validate, budget):
        try:
            return validate(json.dumps(first.model_dump()))
        except ReadConstraintError:
            return validate(json.dumps(corrected.model_dump()))

    return interpret_request("give me an overview of this year", list(history), today=TODAY,
                             budget=CoachRequestBudget.start(), generate=generate)


@pytest.mark.parametrize("kind", ["default", "this_month"])
def test_a_corrected_overview_of_a_year_may_not_become_this_month(monkeypatch, kind):
    year = _reading("get_financial_overview", YEAR)
    result = _two_readings(monkeypatch, year, _reading("get_financial_overview", {"kind": kind}))
    assert result.proposal.unsupported_reason == MESSAGES["en"] and result.resolved.tool_name is None
    summary = _two_readings(monkeypatch, year, _reading("get_spending_summary", YEAR))
    assert summary.resolved.tool_name == "get_spending_summary" and summary.resolved.arguments["start_date"] == "2026-01-01"


# ---- The whole coach: while it is uncertain nothing is read and no figure is shown ----

@pytest.mark.parametrize("source", [TimeoutError("slow"), "unclear"])
@pytest.mark.parametrize("reading", [_reading("predict_savings", YEAR, goal="plan"),
                                     _reading("get_budget_status").model_copy(update={"relation": "follow_up"})])
def test_the_coach_asks_and_reads_nothing(monkeypatch, trace, reading, source):
    def small_check(*_, **__):
        if isinstance(source, Exception):
            raise source
        return SimpleNamespace(content=json.dumps({"period_from": source}))

    monkeypatch.setattr(reader, "generate_structured_result", small_check)
    monkeypatch.setattr(reader, "generate_validated_interpretation",
                        lambda prompt, *, response_schema, validate, budget: validate(json.dumps(reading.model_dump())))
    repository = MagicMock(user_id=USER_ID)
    repository.require_session.return_value = {"id": "s", "title": "Existing"}
    repository.find_user_message.return_value = None
    repository.insert_user_message.return_value = {"id": "m"}
    repository.list_messages.return_value = THIS_YEAR
    repository.complete_turn.side_effect = lambda **kw: kw["assistant_payload"]
    message = service.CoachingService(repository, StoredClient(_rows())).send_message("s", "m", "how about savings?")["assistant_message"]
    assert message["content"] == WHICH_MONTH["en"] and "RM" not in message["content"]
    assert "tool" not in trace.calls and trace.prompts == []
    assert message["ui_payload"]["type"] == "clarification" and message["ui_payload"]["input_type"] == "text"
