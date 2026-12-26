"""Readings that only restate a default are cleared, not rejected.

Each repaired case below is a shape a live model sent (DeepSeek V4.1 Flash 1214
or GPT-6 Luna, 2026-12-21) that used to cost a rejected call and a retry. The
other cases change or contradict the meaning, so they must still go back to the
model unchanged.
"""
import json
from datetime import date

import pytest

from app import llm
from app.rag import request_interpretation as intent

TODAY = date(2026, 12, 21)
TRANSPORT = {"decision": "named", "name": "transport", "built_in": "Transport"}
NO_CATEGORY = {"decision": "none"}
TRANSPORT_THIS_VS_LAST = {"category_name": "transport", "metric": "spending",
                          "periods": ["2026-11-01", "2026-12-01"]}


def _interpret(*outputs):
    """Run interpret_request with scripted model outputs; return (result, prompts)."""
    queue, prompts = iter(outputs), []

    def generate(prompt, *, validate, **kwargs):
        prompts.append(prompt)
        return validate(json.dumps(next(queue)))

    result = intent.interpret_request("question", [], today=TODAY,
                                      budget=llm.CoachRequestBudget.start(), generate=generate,
                                      built_in_categories=("Food", "Transport"))
    return result, prompts


def _personal(relation="new", **read):
    return {"route": "personal_finance", "relation": relation, "read": read}


def _first_reading_rejected(first, reason):
    corrected = _personal(operation="get_spending_summary", category=NO_CATEGORY)
    result, prompts = _interpret(first, corrected)
    assert len(prompts) == 2, "the first reading must be sent back to the model"
    assert reason in prompts[1]
    return result


def _comparison_repair(payload):
    proposal = intent.IntentProposal.model_validate(payload)
    return proposal, intent._complete_current_month_comparison(proposal, TODAY)


# ---- Repaired: the reading only restated a default ---------------------------------

def test_expense_filter_on_a_spending_summary_is_cleared():
    result, prompts = _interpret(_personal(
        operation="get_spending_summary", category=NO_CATEGORY,
        period={"kind": "month", "month": "2026-11"},
        transaction_type="expense", result_mode="expense_total"))
    assert len(prompts) == 1
    assert result.resolved.tool_name == "get_spending_summary"
    assert result.resolved.arguments == {"start_date": "2026-11-01", "end_date": "2026-11-30"}


def test_expense_filters_on_a_spending_comparison_are_cleared():
    result, prompts = _interpret(_personal(
        operation="get_period_comparison", category=TRANSPORT,
        period={"kind": "months", "months": ["2026-11", "2026-12"]},
        transaction_type="expense", result_mode="expense_total", compare_previous_period=True))
    assert len(prompts) == 1
    assert result.resolved.arguments == TRANSPORT_THIS_VS_LAST


@pytest.mark.parametrize("signal", [{"compare_previous_period": True}, {"baseline": "last_month"}])
@pytest.mark.parametrize("kind", ["this_month", "default"])
def test_this_month_versus_previous_month_becomes_two_months(kind, signal):
    result, prompts = _interpret(_personal(
        operation="get_period_comparison", category=TRANSPORT, period={"kind": kind}, **signal))
    assert len(prompts) == 1
    assert result.resolved.arguments == TRANSPORT_THIS_VS_LAST


def test_a_follow_up_that_names_this_month_is_completed():
    proposal, repaired = _comparison_repair(_personal(
        "follow_up", operation="get_period_comparison", category=TRANSPORT,
        period={"kind": "this_month"}, compare_previous_period=True))
    assert repaired.read.period.months == ["2026-11", "2026-12"]
    assert repaired.read.compare_previous_period is False


# ---- Still rejected: the reading changes or contradicts the meaning --------------

def test_income_on_a_spending_summary_is_still_rejected():
    _first_reading_rejected(_personal(operation="get_spending_summary", category=NO_CATEGORY,
                                      transaction_type="income"),
                            "read.transaction_type must keep its default")


def test_merchant_on_a_spending_summary_is_still_rejected():
    _first_reading_rejected(_personal(operation="get_spending_summary", category=NO_CATEGORY,
                                      merchant="Grab"),
                            "read.merchant must keep its default")


def test_expense_filter_on_a_budget_comparison_is_still_rejected():
    # metric=budget compares budget limits: an expense filter contradicts it.
    _first_reading_rejected(_personal(operation="get_period_comparison", category=TRANSPORT,
                                      metric="budget", transaction_type="expense",
                                      period={"kind": "months", "months": ["2026-11", "2026-12"]}),
                            "read.transaction_type must keep its default")


def test_last_month_versus_previous_period_is_still_rejected():
    # Ambiguous: October vs November, or November vs this month? The model decides.
    _first_reading_rejected(_personal(operation="get_period_comparison", category=TRANSPORT,
                                      period={"kind": "last_month"}, compare_previous_period=True),
                            "Comparison requires at least two distinct months")


def test_one_month_comparison_without_a_previous_month_signal_is_still_rejected():
    _first_reading_rejected(_personal(operation="get_period_comparison", category=TRANSPORT,
                                      period={"kind": "this_month"}),
                            "Comparison requires at least two distinct months")


def test_an_explicit_baseline_month_is_never_overwritten():
    # "This month vs August": the flag must not turn it into November vs December.
    proposal, repaired = _comparison_repair(_personal(
        operation="get_period_comparison", category=TRANSPORT, period={"kind": "this_month"},
        compare_previous_period=True, baseline="2026-08"))
    assert repaired == proposal
    _first_reading_rejected(proposal.model_dump(mode="json"),
                            "Comparison requires at least two distinct months")


def test_contradictory_period_fields_are_not_wiped():
    proposal, repaired = _comparison_repair(_personal(
        operation="get_period_comparison", category=TRANSPORT,
        period={"kind": "default", "month": "2026-09"}, compare_previous_period=True))
    assert repaired == proposal
    _first_reading_rejected(proposal.model_dump(mode="json"), "Unexpected month field")


def test_a_follow_up_with_a_default_period_is_not_completed():
    # A follow-up must carry its own dates from context; "default" here may mean
    # the model forgot them, so the retry decides instead of assuming this month.
    proposal, repaired = _comparison_repair(_personal(
        "follow_up", operation="get_period_comparison", category=TRANSPORT,
        period={"kind": "default"}, compare_previous_period=True))
    assert repaired == proposal
