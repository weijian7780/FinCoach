"""Coach replies must not deny reading records, refuse supported requests, swap harmless replies, or stop mid-sentence."""

import json
from datetime import date

import pytest

from app.llm import CoachRequestBudget
from app.rag.action_policy import ground_disabled_action_offer
from app.rag.prompts import build_casual_prompt
from app.rag.request_interpretation import (
    PROMPT, IntentProposal, _USER_TEXT_LIMIT, _normalise_proposal, interpret_request,
)

TODAY = date(2026, 12, 25)


def _refusal(text):
    return _normalise_proposal(IntentProposal(route="personal_finance", unsupported_reason=text)).unsupported_reason


def _filled(text):
    return text.ljust(_USER_TEXT_LIMIT, "x")


def test_small_talk_never_denies_that_records_can_be_read():
    prompt = build_casual_prompt("u help me pick", [], 6)
    assert "never say that you\ncannot read or see their records" in prompt
    assert "Do not claim to have read them for this reply." in prompt
    assert "Do not claim to have read the user's finances" not in prompt


def test_small_talk_does_not_offer_to_set_things_up():
    prompt = build_casual_prompt("good", [], 6)
    assert "never offer to set up,\ncreate or change a budget, goal, reminder or report" in prompt


def test_the_reader_is_told_which_earlier_periods_still_apply():
    assert ("an earlier single month still applies but an earlier longer range (such as a whole year) "
            "becomes period.kind=default") in PROMPT
    assert "(a whole year, the next six months) is outside these limits, and so are another person's records." in PROMPT


def test_a_cut_off_refusal_keeps_only_its_full_sentences():
    assert _refusal(_filled("Plans cover one month at a time. Please name a month. The previous request was for a ")) == (
        "Plans cover one month at a time. Please name a month.")
    assert _refusal(_filled("You have RM5.00 left. That is RM5")) == "You have RM5.00 left."
    assert _refusal(_filled("储蓄计划只能按月计算。请告诉我月份。上一个")) == "储蓄计划只能按月计算。请告诉我月份。"


def test_complete_or_unfinished_short_texts_stay_as_written():
    assert _refusal("Which month would you like") == "Which month would you like"
    whole = "Please ask about one month. " * 8
    whole = whole.ljust(_USER_TEXT_LIMIT - 1, "a") + "."
    assert len(whole) == _USER_TEXT_LIMIT and _refusal(whole) == whole
    no_ending = "x" * _USER_TEXT_LIMIT
    assert _refusal(no_ending) == no_ending


REFUSED = IntentProposal(route="personal_finance", unsupported_reason="Planning savings is not supported.")
PLAN = IntentProposal(route="personal_finance", goal="plan",
                      read={"operation": "predict_savings", "category": {"decision": "none"}})


def _ask(*readings):
    replies, prompts = list(readings), []

    def generate(prompt, *, response_schema, validate, budget):
        prompts.append(prompt)
        reply = replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return validate(json.dumps(reply.model_dump()))

    result = interpret_request("help me plan my savings", [], today=TODAY, budget=CoachRequestBudget.start(),
                               generate=generate)
    return result, prompts


def test_a_wrong_refusal_is_corrected_by_a_second_look():
    result, prompts = _ask(REFUSED, PLAN)
    assert result.resolved.tool_name == "predict_savings" and result.proposal.unsupported_reason is None
    assert len(prompts) == 2 and "Check that refusal once" not in prompts[0]
    assert prompts[1].index("Check that refusal once") < prompts[1].index("\nINPUT DATA:\n")


def test_a_refusal_beside_the_right_read_is_checked_too():
    both = PLAN.model_copy(update={"unsupported_reason": "Whole calendar months only."})
    result, prompts = _ask(both, PLAN)
    assert result.resolved.tool_name == "predict_savings" and len(prompts) == 2
    result, _ = _ask(both, both)
    assert result.resolved.tool_name is None and result.proposal.unsupported_reason == "Whole calendar months only."


def test_a_refusal_that_is_repeated_stands():
    result, prompts = _ask(REFUSED, REFUSED)
    assert result.proposal.unsupported_reason == "Planning savings is not supported."
    assert result.resolved.tool_name is None and len(prompts) == 2


def test_a_failed_second_look_keeps_the_first_refusal():
    result, _ = _ask(REFUSED, TimeoutError("provider"))
    assert result.failure is None and result.proposal.unsupported_reason == "Planning savings is not supported."


def test_a_second_look_may_not_drop_an_amount_the_user_gave():
    with_amount = IntentProposal(route="personal_finance", unsupported_reason="Planning savings is not supported.",
                                 amounts=[{"amount": "50", "role": "contribution"}])
    result, _ = _ask(with_amount, PLAN)
    assert result.proposal.unsupported_reason == "Planning savings is not supported."


def test_a_normal_reading_is_not_checked_again():
    result, prompts = _ask(PLAN)
    assert result.resolved.tool_name == "predict_savings" and len(prompts) == 1


@pytest.mark.parametrize("reply", [
    "I can check your recorded spending and budget for it.",
    "I can\u0027t create a record myself, but I can look up your spending, budget, or savings goals.",
    "I cannot create reminders here, but I can show the ones you have.",
    "I can see Transport is your biggest cost. Set a monthly budget limit in the app.",
    "I could not find a saved budget for March.",
    "If you'd like, I can break down your spending by category or help you set a budget for next month.",
    "I can help you track spending by category, set and review budgets, and plan savings goals.",
])
def test_harmless_replies_are_not_replaced_by_the_reminder_message(reply):
    assert ground_disabled_action_offer(reply) == reply


@pytest.mark.parametrize("reply", [
    "I can add that transaction for you.",
    "I will set your budget to RM300.",
    "I can help you set a budget and create a reminder for it.",
    "Sure! I can schedule a reminder for RM5.00 rent tomorrow.",
    "I can\u0027t see it, but I can set a reminder for you.",
    "I can\u2019t open it here, so would you like me to create a reminder?",
])
def test_real_offers_are_still_replaced(reply):
    assert "advice-only" in ground_disabled_action_offer(reply)
