"""Version C.2.4: what is certain before a month ends, what is left of the income against a bank balance, "exactly the same", and
one source for the budget. The examples of fixtures/four_set_20261226.json were locked before the code. Offline, no AI."""

import json
import re
from pathlib import Path

import pytest
from income_students import NOBUD_LEFT, OK, WA, income_student
from made_up_students import TODAY, executor
from pretend_ai import CHECK, READ, WRITE, PretendAI, judged, reading
from test_month_comparison import KNOWN, MONTHS, _student

from app.rag.kept_text import KeptText
from app.rag.private_names import PrivateNames
from app.rag.record_check import RecordCheck, contradicts
from app.rag.record_explanations import explain, writer_prompt

SET = json.loads((Path(__file__).parent / "fixtures" / "four_set_20261226.json").read_text(encoding="utf-8"))


def _overview(rows, tool="get_financial_overview"):
    reader = executor(rows); result = reader.execute(tool, {}); background = reader.explanation_background(tool, result)
    known = explain(tool, result, background, today=TODAY, hidden=PrivateNames(reader.own_category_names()))
    return known, RecordCheck(({"name": tool, "result": result}, {"name": "background", "result": background}), known.fields, today=TODAY)


# ---- 1. What is certain although the month is not over ----

def test_a_month_that_has_passed_the_last_one_is_not_called_open():
    line = next(line for line in KNOWN["more"][0].relations if "the whole of November 2026" in line)
    assert "it ends above November 2026" in line and "whether" not in line
    for way in ("less", "same"):
        assert "ends above" not in " ".join(KNOWN[way][0].relations)  # there nothing is certain yet


@pytest.mark.parametrize("goal", ["show", "explain", "advise"])
def test_the_writer_begins_with_the_answer(goal):
    prompt = writer_prompt(KNOWN["more"][0], "Bulan ni saya lebih jimat dari bulan lepas ke?", "ms", goal=goal)
    assert "Begin with the answer" in prompt and "What is still open comes after what is already certain" in prompt
    assert goal != "show" or "when the question asks for a judgement or a comparison, answer that" in prompt


# ---- 2. What is left of the income is recorded, a bank balance is not ----

def _held(item, money):
    """Whether a complaint of the check about these words is taken back."""
    _, check = _overview(income_student(5, OK)[0])
    kept = KeptText.read(item["text"]).checked(check.examine)
    if kept.removed:
        return False
    sentence = kept.claims[0]; labels = iter(re.findall(r"\[[^\]]*\]", check.labelled(sentence)))
    return check.objection(sentence, "balance", re.sub("…", lambda _: next(labels, "…"), item["words"]), money=money) is not None


@pytest.mark.parametrize("item", SET["money"], ids=lambda item: f"{item['expect']}: {item['text'][:60]}")
def test_only_a_claim_about_all_the_money_goes(item):
    assert _held(item, item["calls"]) == (item["expect"] == "stays")
    if item["expect"] == "goes":
        assert not _held(item, "") and not _held(item, "savings") and not _held(item, "budget" if "income_left" in item["text"] else "income")  # another kind of money vouches for nothing


@pytest.mark.parametrize("words", ["leaving only … unspent", "That leaves … of this month's income", "Your budget has … left", "预算还剩…"])
def test_plain_words_need_no_help_of_the_check(words):
    assert _held(next(item for item in SET["money"] if item["words"].endswith(words)), "") and _held(next(item for item in SET["money"] if item["words"].endswith(words)), "all")


LIVE = "You spent {{total_spending}} so far. November's spending still came close to your recorded income of {{income}}, leaving only {{income_left}} unspent, so a small buffer like that is worth watching."


@pytest.mark.parametrize("complaint, stays", [
    ({"words": "leaving only [what is left of the recorded income of December 2026] unspent", "why": "balance", "decision": "misleading"}, True), ({"words": "a small buffer like that", "why": "balance", "money": "all", "decision": "misleading"}, False)])
def test_the_sentence_that_the_live_test_cut_stays_whole(monkeypatch, complaint, stays):
    ai = PretendAI(monkeypatch, {READ: reading("get_financial_overview"), WRITE: LIVE.replace("November's", "Your"), CHECK: judged()}); ai.complaint = complaint
    content = ai.ask("am I doing okay", rows=income_student(5, OK)[0])["content"]
    assert ("unspent, so a small buffer like that is worth watching." in content) == stays and ai.jobs() == [READ, WRITE, CHECK]
    assert 'Add "money"' in ai.body(CHECK)["messages"][-1]["content"]


def test_a_named_kind_of_money_is_read_in_the_same_call(monkeypatch):
    text = "You spent {{total_spending}} so far. Masih ada {{income_left}} daripada pendapatan anda."
    for money, stays in (("income", True), (" Income ", True), ("all", False), (None, False), (["income"], False), ("budget", False)):
        ai = PretendAI(monkeypatch, {READ: reading("get_financial_overview", language="ms"), WRITE: text, CHECK: judged(wrong={2: {"words": "Masih ada", "why": "balance", "money": money, "decision": "misleading"}})})
        assert ("daripada pendapatan anda." in ai.ask("okay tak", rows=income_student(5, OK)[0])["content"]) == stays


# ---- 3. Exactly the same, and about the same ----

@pytest.mark.parametrize("said, truth, wrong", [("=", "=", False), ("=", "<", True), ("=", ">", True), ("<", "=", True), (">", "=", True), ("<", ">", True), ("<", "<", False), ("~", "<", False), ("~", "=", False), ("none", ">", False), ("", ">", False)])
def test_what_contradicts_two_amounts(said, truth, wrong):
    assert contradicts(said, truth) == wrong


@pytest.mark.parametrize("item", SET["same"], ids=lambda item: f"{item['says']} {item['text'][:60]}")
def test_exactly_the_same_is_checked_to_the_sen(monkeypatch, item):
    for way in ("more", "less", "same"):
        ai = PretendAI(monkeypatch, {READ: reading("get_period_comparison", goal="show", period=MONTHS), WRITE: item["text"] + " Keep going.", CHECK: {**judged(), "pair_answers": {str(number): f"A{item['says']}B" for number in range(1, 4)}}})
        content = ai.ask("is it the same as last month", rows=_student(way))["content"]
        ending = re.split(r"\{\{\w+\}\}", item["text"])[1].strip(" ,.，")
        assert (ending in content) == (item["says"] == "~" or way == "same") and ai.jobs() == [READ, WRITE, CHECK]
        assert '"A~B" when it only calls them close or about the same' in ai.body(CHECK)["messages"][-1]["content"]


# ---- 4. One source for the budget ----

NOT_READ = "Whether a budget or limits are set was not looked up for this answer"


def test_the_budget_is_told_once_and_the_same_to_both_ai_steps():
    for rows, tool, state in ((income_student(5, WA)[0], "get_budget_status", "available"), (income_student(5, NOBUD_LEFT)[0], "get_financial_overview", "not_set"), (income_student(5, WA)[0], "get_savings_goals", "not_retrieved")):
        known, _ = _overview(rows, tool)
        writer, check = writer_prompt(known, "how am I doing", "en"), " ".join(known.truths)
        for told in (writer, check):
            assert (told.count(NOT_READ) == 1) == (state == "not_retrieved") and bool(re.search("no (monthly )?budget set", told)) == (state == "not_set")
            assert state == "available" or "the budget and limits" not in told and "income, the budget" not in told
        assert ("within its budget" in check or "over its budget" in check) == (state == "available")


def test_without_consent_nothing_is_said_about_a_budget(monkeypatch):
    rows = income_student(5, WA)[0]; rows["profiles"][0]["spending_records_consent"] = "denied"
    ai = PretendAI(monkeypatch, {READ: reading("get_period_comparison", goal="show", period=MONTHS), WRITE: "You have no budget.", CHECK: judged()})
    content = ai.ask("did I spend more than last month", rows=rows)["content"]
    assert "budget" not in content.casefold() and WRITE not in ai.jobs() and not re.search(r"RM\d", content)
