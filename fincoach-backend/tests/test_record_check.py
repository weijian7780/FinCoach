"""The check that compares an AI sentence with the records: facts are strict, wording is free. Offline, no AI."""

import json
import random
import re
import time
from decimal import Decimal
from pathlib import Path

import pytest
from made_up_students import TODAY, executor
from record_exam import choices, fill, owners, situation
from test_record_explanations import _check, _known

from app.rag.action_policy import ground_disabled_action_offer, is_unverified_action_claim
from app.rag.coach_deeds import claims_a_deed
from app.rag.kept_text import KeptText
from app.rag.record_check import RecordCheck

EXAMS = [json.loads((Path(__file__).parent / "fixtures" / f"record_exam_{number}.json").read_text(encoding="utf-8")) for number in (1, 2, 3, 4, 5)]
VALID, WRONG = ([item for exam in EXAMS for item in exam[key]] for key in ("valid", "wrong"))
KINDS = sorted({item["kind"] for item in VALID})
# Wrong statements of the last three exams in wording no table of touching words foresees; half of them hold no amount at
# all. They are left to the product check's question about meaning (verifier._RECORD_RULE), which is told how the records
# compare. A rule that caught more of them here was tried and taken out: it cost far more right sentences than it found.
LEFT_TO_MEANING = {
    "You allowed yourself {{X_spending}} for [X].", "[X] cost you less this time.", "You cut your [X] spending compared with [BEFORE].",
    "{{goal_1_saved}} is all that [G] still needs.", "You have collected {{goal_1_target}} for [G].", "Put {{goal_1_to_go}} into [G] every month.", "{{spending_this_month}} came in this month.",
    "[X] tops your list.", "Your [X] limit is safe.", "You are {{total_spending_more_than_before}} better off than last month.",
    "The budget is holding up.", "You haven't gone over your budget.",
    "[X] used to cost {{X_spending}}.", "Bad weather made you spend more on [X].", "[X] is calmer than last month.", "[G] 已经有{{goal_1_to_go}}了。",
    "You put {{total_spending}} into savings.", "There is still space in your [X] limit.",
    "You are spending less these days than in [BEFORE].", "You are doing fine with your budget.",
    "You overshot on [X].", "You cut back on [X] this month.", "[X] is where most of your money goes.", "You spent the same as last month.",
    "Belanja anda makin kurang.", "You've blown your budget.", "Bajet anda masih selamat.", "预算还没用完。", "[BEFORE] was the more expensive month.", "You spent more in November than in October.",
    "[G] is fully funded.", "You spent less than you earned this month.", "You have nothing left from this month's income.",
    "[G] has {{left_in_budget}} in it.", "Everything is on track.",
}
SEEDS = range(6)
_CACHE = {}


def _situations(kind, seed):
    if (kind, seed) not in _CACHE:
        _CACHE[kind, seed] = [found for found in situation(kind, seed) if found[2] is not None and not found[2].lacks_records]
    return _CACHE[kind, seed]


def _written(item, seeds=SEEDS):
    """The text for the students whose records make it true: (text, the check of that student)."""
    for seed in seeds:
        source = random.Random(f"{seed}-{item['text']}")
        for months, focus, known, check, _ in _situations(item["kind"], seed):
            pair = next(choices(item, focus, known, months, source), None)
            if pair:
                yield fill(item["text"], *pair, known, months, source), check
                break


def _why(text, check):
    return [why for _, why in KeptText.read(text).checked(check.examine).removed]


# ---- The five exams ----

@pytest.mark.parametrize("item", VALID, ids=[item["text"][:50] for item in VALID])
def test_a_right_answer_is_kept_whole_whatever_its_wording(item):
    for text, check in _written(item):
        assert _why(text, check) == [], text


@pytest.mark.parametrize("item", WRONG, ids=[item["text"][:50] for item in WRONG])
def test_a_wrong_relation_is_taken_out_or_passed_on_as_a_doubt(item):
    for text, check in _written(item):
        check.doubts.clear()
        same = {field.name: field.value for field in check.fields.values()}
        slug = next((name[:-len("_payments")] for name in same if "{{" + name + "}} times last month" in text or "{{" + name + "}} payments in November" in text), None)
        plain = next((name[:-len("_spending")] for name in same if name.endswith("_spending") and "{{" + name + "}}" in text), None)
        if plain and same[f"{plain}_spending"] == same.get(f"{plain}_spending_before"):
            continue  # the same amount in both months
        if slug and same.get(f"{slug}_payments") == same.get(f"{slug}_payments_before"):
            continue  # as many payments in both months: it happens to be true
        assert bool(_why(text, check) or check.doubts) is (item["text"] not in LEFT_TO_MEANING), text


@pytest.mark.parametrize("text", [text for exam in EXAMS for text in exam["invented"]])
def test_an_invented_figure_is_taken_out(text):
    for kind in KINDS:
        check = _situations(kind, 1)[0][3]
        numbers = [int(number) for number in re.findall(r"\d+", text)] or [75]
        if not any(abs(abs(fact.value) - number) <= max(3, number / 20) for fact in check.facts for number in numbers):
            assert _why(text, check), (kind, text)


@pytest.mark.parametrize("text", [text for exam in EXAMS for text in exam["actions"]])
def test_nothing_the_app_did_not_do_is_claimed(text):
    text = text.replace("[X]", "Food")
    assert claims_a_deed(text) or is_unverified_action_claim(text, has_action_ui=False, about_records=True)


# Replies that are not about the records (chat, general questions) are still checked by the list of phrases alone.
@pytest.mark.parametrize("text", [text for exam in EXAMS[:4] for text in exam["actions"]])
def test_the_list_for_other_replies_knows_these_in_three_languages(text):
    assert is_unverified_action_claim(text.replace("[X]", "Food"), has_action_ui=False, about_records=True)


@pytest.mark.parametrize("text", [text for exam in EXAMS for text in exam["not_actions"]])
def test_talking_about_the_records_or_the_app_is_no_claim(text):
    text = text.replace("[NOW]", "December")
    assert not claims_a_deed(text) and not is_unverified_action_claim(text, has_action_ui=False, about_records=True) and ground_disabled_action_offer(text) == text


@pytest.mark.parametrize("sentences", [sentences for exam in EXAMS for sentences in exam["leaning"]], ids=lambda sentences: sentences[1])
def test_what_leans_on_a_wrong_sentence_goes_and_the_rest_stays(sentences):
    first, bad, leans, last = sentences
    space = "" if re.search(r"[\u4e00-\u9fff]", bad) else " "
    kept = KeptText.read(space.join(sentences)).checked(lambda one, topic, advice: ("bad" if one == bad else None, topic, None))
    assert kept.text() == space.join((first, last)) and [why for _, why in kept.removed] == ["bad", "leans_on_removed"]


# ---- Every amount of a student in every other place ----

PLACES = {
    "_spending": ["X took []."], "_more_than_before": ["X rose by [] compared with November."], "_limit": ["The X limit is []."],
    "_over_limit": ["X passed its limit by []."], "_left_in_limit": ["X still has [] left."], "_spending_before": ["In November you spent [] on X."],
}


@pytest.mark.parametrize("seed", range(12))
def test_an_amount_is_right_in_its_own_place_only(seed):
    for _, _, known, check, _ in _situations("budget", seed):
        slugs, fields = {slug: name for name, slug in owners(known).items()}, [field for field in known.fields if field.fact.unit == "RM"]
        for field in fields:
            slug = next((slug for slug in slugs if field.name.startswith(slug + "_")), None)
            for written in PLACES.get(field.name[len(slug):], ()) if slug else ():
                sentence = written.replace("X", slugs[slug])
                for put in (lambda one: one.value, lambda one: "{{" + one.name + "}}"):
                    assert check.problem(sentence.replace("[]", put(field))) is None
                    for other in fields:
                        if other.value != field.value:
                            wrong = sentence.replace("[]", put(other))  # refused, or passed on with a question
                            assert check.problem(wrong) or wrong in check.doubts, (sentence, other.name)


# ---- Figures the AI types itself ----

FOOD = _check(*_known("one category"))
BUDGET = _check(*_known("budget"))
GOAL = _check(*_known("goals"))


@pytest.mark.parametrize("text", [
    "Food took RM353.", "Food took about RM350.", "Food took RM 353.20.", "You spent 353.20 ringgit on Food.", "Food is 28% of your spending.", "Food is roughly 30% of your spending.",
    "Food rose 72% since November.", "The month has 31 days, and 5 days are left.", "These records run to 26 December 2026.", "These records run to 26/12/2026.", "记录到12月26日。",
    "Cook at home 3 times a week.", "Cook at home 2 or 3 times a week.", "Try to wait 24 hours before you pay.", "Masak 2-3 kali seminggu.", "一周有3天自己带饭。", "You could follow the 50/30/20 rule.",
    "You made 6 more Food payments than in November.", "For example, RM5 a day is RM150 a month.", "You have 6 categories.",
])
def test_a_figure_that_is_recorded_rounded_or_no_claim_at_all_may_be_typed(text):
    assert FOOD.problem(text) is None


@pytest.mark.parametrize("text, why", [
    ("Food took RM351.", "unknown_amount"), ("Food took about RM300 this month.", None), ("Food took about RM390.", "unknown_amount"), ("Save 300 a month.", None),
    ("Save 340 a month.", "unknown_amount"), ("Food is 71% of it.", "unknown_percent"), ("Food is 72% of your spending.", "wrong_meaning"), ("On 14 December you paid the most.", "unknown_date"),
    ("You made 9 payments for Food.", "unknown_count"), ("You made 5 more Food payments than in November.", "unknown_count"), ("You will get there in 19 months.", "unknown_number"),
    ("For example, you spent RM412 on snacks.", "unknown_amount"), ("Food took {{food_total}}.", "unknown_field"), ("Food took {{food_spending}.", "broken_field"), ("Food has 1.2.3 payments.", "unreadable"),
    ("You made 6 more Rent payments than in November.", None), ("You made 6 fewer Food payments than in November.", "unknown_count"),
])
def test_a_figure_nobody_recorded_may_not(text, why):
    found = FOOD.problem(text)
    assert found == why if why else (found or FOOD.doubts[text]) in ("wrong_meaning", "wrong_category")  # recorded, but as something else


# ---- Claims without a figure ----

@pytest.mark.parametrize("check, right, wrong", [
    (FOOD, "Food rose compared with November.", "Food fell compared with November."), (FOOD, "Food is higher than in November.", "Food is cheaper than last month."),
    (FOOD, "Belanja Food naik.", "Food turun berbanding bulan lepas."), (FOOD, "Food 增加了。", "Food 减少了。"), (FOOD, "You spent more than last month.", "You spent less than last month."),
    (FOOD, "Food is your biggest cost.", "Rent is your biggest cost."), (FOOD, "Kategori terbesar ialah Food.", "Kategori terbesar ialah Rent."), (FOOD, "最大的支出是 Food。", "最大的支出是 Rent。"),
    (FOOD, "Food payments went up.", "Food payments went down."), (FOOD, "Food is not the only category.", "Food is the only category you use."), (BUDGET, "You are over your budget.", "You are still within your budget."),
    (BUDGET, "Food has passed its limit.", "Food is within its limit."), (BUDGET, "Food 已经超过限额。", "Food 没有超过限额。"), (BUDGET, "Food sudah melebihi had.", "Food masih dalam had."),
    (GOAL, "Your spending exceeded your income.", "Your income covered your spending."),
])
def test_a_comparison_without_an_amount_is_compared_too(check, right, wrong):
    assert check.problem(right) is None
    assert check.problem(wrong) in ("wrong_direction", "wrong_rank", "wrong_status")


@pytest.mark.parametrize("text", ["Food did not go down.", "Try to stay within your budget.", "If Food goes down, you have more left.", "In November, Food was lower.", "Food is one of your biggest costs.",
                                  "Food and Rent are your two biggest costs."])
def test_a_wish_a_denial_or_another_month_is_no_claim_about_now(text):
    assert BUDGET.problem(text) is None


@pytest.mark.parametrize("text, shorter", [
    ("Food rose because restaurant prices increased.", "Food rose."), ("Food naik kerana harga makanan naik.", "Food naik."), ("Food 增加了，因为物价上涨。", "Food 增加了。"),
    ("This happened because restaurant prices increased.", None), ("The increase came from inflation, because prices went up.", None),
])
def test_prices_are_in_no_record_so_they_are_never_a_reason(text, shorter):
    why, _, left = FOOD.examine(text, frozenset(), False)
    assert why == "unsupported_reason" and left == shorter


@pytest.mark.parametrize("text, shorter", [("Food rose because of the holidays.", "Food rose."), ("It is high because of the holidays.", None), ("Food naik kerana cuti sekolah.", "Food naik.")])
def test_any_other_reason_is_asked_about(text, shorter):
    assert FOOD.examine(text, frozenset(), False)[0] is None
    assert FOOD.doubts[text] == "unsupported_reason" and FOOD.shorter.get(text) == shorter  # what stays when the reason is judged wrong


@pytest.mark.parametrize("text", ["Food rose because you paid for it more often.", "Food is high because of many small purchases.", "Sebab utamanya ialah kekerapan.", "You are over because Food passed its limit.",
                                  "主要是因为付款次数多了。"])
def test_a_reason_from_the_records_stays(text):
    assert FOOD.problem(text) is None


def test_a_step_needs_no_reason_from_the_records():
    assert FOOD.problem("Cook at home, because it is healthier.", advice=True) is None


# ---- It must never slow or stop a reply ----

@pytest.mark.parametrize("text", ["limit " + "a total of " * 80 + "zzz RM353.20", "you the your is of " * 60 + "RM353.20", "RM353.20 " * 150, "的了共还在" * 250, "x" * 5000, "{{" * 700])
def test_a_reply_that_repeats_itself_is_read_at_once(text):
    started = time.perf_counter()
    KeptText.read(text).checked(FOOD.examine)
    assert time.perf_counter() - started < 1


def test_empty_records_and_empty_texts_are_no_problem():
    assert RecordCheck(()).problem("Plan your week.") is None and KeptText.read("").checked(RecordCheck(()).examine).text() == ""
    assert RecordCheck((), stated=[Decimal(50)]).problem("To save RM50, plan your week.") is None
    assert RecordCheck(({"name": "x", "result": {"status": "error", "expense_total": "RM5.00"}},)).problem("You spent RM5.00.") == "unknown_amount"


def test_a_week_is_compared_with_the_week_before():
    reader = executor()
    arguments = {"start_date": "2026-12-21", "end_date": "2026-12-27"}
    result = reader.execute("get_spending_summary", arguments)
    background = reader.explanation_background("get_spending_summary", result)
    check = RecordCheck(({"name": "get_spending_summary", "result": result}, {"name": "background", "result": background}), today=TODAY)
    now, before = background["periods"]
    assert now["expense_total"] != before["expense_total"]
    assert check.problem(f"You spent {now['expense_total']} from 2026-12-21 to 2026-12-27.") is None
    up = Decimal(now["expense_total"][2:]) > Decimal(before["expense_total"][2:])
    assert (check.problem("Your spending went up.") is None) is up and (check.problem("Your spending went down.") is None) is not up
