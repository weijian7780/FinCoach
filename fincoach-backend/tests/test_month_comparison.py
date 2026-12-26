"""Version C.2.3: this month so far against last month is worked out once and told to both AI steps; which amount a sentence
calls larger is only reported by the AI and compared by code, whatever the language; a budget nobody looked up is not "not set".
The sentences of fixtures/months_set_20261226.json were locked before the code. Offline, no AI."""

import json
import re
from decimal import Decimal
from pathlib import Path

import pytest
from made_up_students import TODAY, executor, varied_student
from pretend_ai import CHECK, READ, WRITE, PretendAI, judged, reading

from app.rag import verifier
from app.rag.kept_text import KeptText
from app.rag.private_names import PrivateNames
from app.rag.record_check import RecordCheck
from app.rag.record_explanations import explain

SET = json.loads((Path(__file__).parent / "fixtures" / "months_set_20261226.json").read_text(encoding="utf-8"))["sentences"]
NOW, BEFORE = "2026-12", "2026-11"
SIGN = {"more": ">", "less": "<", "same": "="}
MONTHS = {"kind": "months", "months": [BEFORE, NOW]}


def _student(way, now=NOW, before=BEFORE, seed=431308):
    """Someone who spent more, less or the same so far, by an extra payment in one of the two months."""
    rows = varied_student(seed, months=(now, before))
    total = lambda month: sum((Decimal(str(row["amount"])) for row in rows["transactions"] if row["category"]["type"] == "expense" and row["transaction_date"].startswith(month)), Decimal(0))
    add = {"more": Decimal("81.37"), "less": Decimal("-81.37"), "same": Decimal(0)}[way] - (total(now) - total(before))
    if add:
        model = next(row for row in rows["transactions"] if row["category"]["type"] == "expense")
        rows["transactions"].append({**model, "id": "extra", "amount": str(abs(add)), "transaction_date": f"{now if add > 0 else before}-05"})
    return rows


def _known(rows, periods=(BEFORE, NOW), **more):
    reader = executor(rows); result = reader.execute("get_period_comparison", {"periods": [f"{month}-01" for month in periods], **more}); background = reader.period_cash_flow("get_period_comparison", result)
    known = explain("get_period_comparison", result, background, today=TODAY, hidden=PrivateNames(reader.own_category_names()))
    return known, RecordCheck(({"name": "get_period_comparison", "result": result}, {"name": "background", "result": background}), known.fields, today=TODAY)


KNOWN = {way: _known(_student(way)) for way in SIGN}


def _turned(check, text, says):
    """Whether code takes something out when the check by meaning reports what the text says: "more" is about this month."""
    first_is_now = text.index("{{total_spending}}") < text.index("{{total_spending_before}}")
    said = {"more": "<>"[first_is_now], "less": "><"[first_is_now]}.get(says)
    check.doubts.clear()
    kept = KeptText.read(text).checked(check.examine)
    pairs = [truth for last, claim in zip(["", *kept.claims], kept.claims) for *_, truth in check.two_amounts(claim) or (check.two_amounts(claim, before=last) if last else [])]
    return bool(kept.removed) or any(said and said != truth for truth in pairs)


# ---- The comparison itself ----

@pytest.mark.parametrize("way, words, then, field", [("more", "already above", "but it can only rise: it ends above November 2026, and only by how much is open", "total_spending_more_than_before"),
                                                     ("less", "still below", "so whether it stays below is open", "total_spending_less_than_before"), ("same", "exactly the same as", "so any further payment puts it above", None)])
def test_both_ai_steps_get_the_same_comparison_of_an_unfinished_month(way, words, then, field):
    known, _ = KNOWN[way]
    line = f"All spending: what is recorded so far for December 2026 is {words} the whole of November 2026. December 2026 is not finished, {then}"
    assert line in known.relations and line in known.truths
    assert {one.name: one.value for one in known.fields if "than_before" in one.name} == ({field: "RM81.37"} if field else {})
    assert ("less so far" in known.facts[0]) == (way == "less") and "%" not in known.facts[0] or way == "more"


@pytest.mark.parametrize("months", [("2026-10", "2026-11"), ("2026-02", "2026-03"), ("2026-09", "2026-10")])
def test_two_finished_months_of_any_length_are_final(months):
    for way, words in (("more", "above"), ("less", "below"), ("same", "exactly the same as")):
        known, _ = _known(_student(way, months[1], months[0]), months)
        line = next(line for line in known.relations if "final" in line)
        assert line in known.truths and f" is {words} " in line and "is open" not in " ".join(known.truths)


def test_nothing_recorded_before_is_no_comparison():
    rows = _student("more")
    rows["transactions"] = [row for row in rows["transactions"] if not row["transaction_date"].startswith(BEFORE)]
    known, _ = _known(rows)
    assert known.lacks_records and "the whole of" not in " ".join([*known.relations, *known.truths])  # code answers, no AI is asked


def test_a_comparison_of_one_category_has_its_own_amounts():
    rows = _student("more"); names = [{row["category"]["name"] for row in rows["transactions"] if row["category"]["type"] == "expense" and row["transaction_date"].startswith(month)} for month in (NOW, BEFORE)]
    name = sorted(names[0] & names[1])[0]
    known, _ = _known(rows, category_name=name)
    assert "_spending_before}}" in known.facts[0] and any("the whole of November 2026" in line for line in known.truths)
    assert "All spending" not in " ".join([*known.facts, *known.truths, *known.relations]) and "total_spending" not in {field.name for field in known.fields}


# ---- Set, not set, not looked up ----

def test_a_budget_is_only_called_not_set_when_it_was_looked_up():
    rows = _student("more")
    known, _ = _known(rows)
    said, hold = "Whether a budget or limits are set was not looked up for this answer", next(line for line in known.truths if line.startswith("The records hold"))
    assert said in known.scope and said in hold and "budget" not in known.facts[0] + known.truths[0] and "the budget and limits" not in known.scope and "the budget, limits" not in hold
    for has_one in (True, False):
        rows = _student("more", seed=777004)
        if not has_one:
            rows["monthly_budgets"], rows["budgets"] = [], []
        reader = executor(rows); result = reader.execute("get_budget_status", {})
        for background in ({}, reader.explanation_background("get_budget_status", result)):
            known = explain("get_budget_status", result, background, today=TODAY)
            told = " ".join([*known.facts, *known.truths])
            assert ("no monthly budget set" in told and "no budget set" in told) != has_one and "not looked up" not in told
            assert has_one or "the budget and limits" not in known.scope  # looked up and not there: never "also recorded"


# ---- Which amount a sentence calls larger ----

@pytest.mark.parametrize("item", SET, ids=lambda item: f"{item['says']}: {item['text'][:60]}")
def test_a_turned_around_month_goes_and_a_right_one_stays(item):
    for way, (_, check) in KNOWN.items():
        assert _turned(check, item["text"], item["says"]) == (item["says"] not in ("none", way))


QUESTION_8 = "Ya, setakat 26 Disember kamu sudah belanja {{total_spending}}, dan itu masih di bawah jumlah sebulan penuh November iaitu {{total_spending_before}} — tapi bulan ini belum habis, jadi jimat sebenar hanya nampak selepas 31 Disember."


def _ask(monkeypatch, text, way="more", language="ms", **answers):
    ai = PretendAI(monkeypatch, {READ: reading("get_period_comparison", goal="show", language=language, period=MONTHS), WRITE: text, CHECK: {**judged(), **answers}})
    return ai.ask("Bulan ni saya lebih jimat dari bulan lepas ke?", rows=_student(way))["content"], ai


def test_the_wrong_answer_of_the_live_test_is_gone_without_the_ai_noticing(monkeypatch):
    content, ai = _ask(monkeypatch, QUESTION_8)
    assert "di bawah" not in content and "RM" in content and ai.jobs().count(WRITE) == 1  # the figures stay
    content, ai = _ask(monkeypatch, QUESTION_8, "less")
    assert "masih di bawah jumlah" in content and ai.jobs() == [READ, WRITE, CHECK]


UNKNOWN_WORDS = "Bulan ini {{total_spending}}, tak sampai pun {{total_spending_before}} bulan lepas. Teruskan usaha anda."


@pytest.mark.parametrize("answer, stays", [("A<B", False), (" A < B ", False), ("A>B", True), ("A=B", False), ("A~B", True), ("none", True), ("B>A", True), ("", True), (None, True), (["A<B"], True), ("I think A<B", True)])
def test_code_compares_what_the_check_reports(monkeypatch, answer, stays):
    content, ai = _ask(monkeypatch, UNKNOWN_WORDS, pair_answers={"1": answer, "7": "A<B", "x": 3})
    assert ("tak sampai" in content) == stays and ("Teruskan usaha anda." in content or not stays)  # without its answer, praise alone is not shown
    asked, prompt = ai.asked_of_the_check(), ai.body(CHECK)["messages"][-1]["content"]
    assert asked["pairs"] == {"1": {"claim": 1, "A": "everything spent in December 2026", "B": "everything spent in November 2026"}}
    assert "the three fields product_policy, wrong_claims and pair_answers." in prompt and "Do not correct the claim" in prompt and ai.jobs() == [READ, WRITE, CHECK]
    assert not re.search(r"RM\s?\d", prompt.rsplit("\n", 1)[1])  # what the amounts are, never the amounts


def test_nothing_is_asked_when_code_read_it_itself(monkeypatch):
    content, ai = _ask(monkeypatch, "Bulan ini {{total_spending}} lebih tinggi daripada {{total_spending_before}} pada November. Teruskan.")
    assert "pairs" not in ai.asked_of_the_check() and "lebih tinggi" in content and "pair_answers" not in ai.body(CHECK)["messages"][-1]["content"]


def test_two_sentences_make_one_comparison(monkeypatch):
    text = "November was {{total_spending_before}}. December has overtaken it with {{total_spending}}. Keep going."
    for way, stays in (("more", True), ("less", False), ("same", False)):
        content, ai = _ask(monkeypatch, text, way, "en", pair_answers={"1": "A<B"})
        assert ("overtaken" in content) == stays and "November was RM" in content and ai.asked_of_the_check()["pairs"]["1"]["claim"] == 2


def test_only_the_two_sides_of_a_difference_are_asked_about():
    _, check = KNOWN["more"]
    assert check.two_amounts("You spent {{total_spending}} and {{total_spending_more_than_before}} of it is new.") == []  # an amount and its difference
    rows = _student("more", seed=777004); reader = executor(rows); result = reader.execute("get_budget_status", {}); background = reader.explanation_background("get_budget_status", result)
    known = explain("get_budget_status", result, background, today=TODAY); check = RecordCheck(({"name": "b", "result": result}, {"name": "x", "result": background}), known.fields, today=TODAY)
    assert check.two_amounts("You have used {{total_spending}} of your {{monthly_budget}}.") == []  # a part of a whole calls neither larger
    assert [truth for *_, truth in check.two_amounts("The {{monthly_budget}} budget and the {{total_spending}} spent: far apart.")] in (["<"], [">"])


def test_a_private_category_is_asked_about_without_its_name(monkeypatch):
    rows = _student("more"); own = next(row for row in rows["categories"]); rows["categories"].append({**own, "id": 4242, "name": "Boba Runs", "user_id": rows["profiles"][0]["id"]})
    for month, amount in ((NOW, "70.10"), (BEFORE, "50.20")):
        model = next(row for row in rows["transactions"] if row["category"]["type"] == "expense")
        rows["transactions"].append({**model, "id": f"boba-{month}", "amount": amount, "transaction_date": f"{month}-07", "category_id": 4242, "category": {**model["category"], "id": 4242, "name": "Boba Runs", "user_id": rows["profiles"][0]["id"]}})
    ai = PretendAI(monkeypatch, {READ: reading("get_period_comparison", category="Boba Runs", goal="show", period=MONTHS), WRITE: "It is {{category_a_spending}} now, nowhere near {{category_a_spending_before}}. Keep going.", CHECK: {**judged(), "pair_answers": {"1": "A<B"}}})
    content = ai.ask("is my boba runs lower than last month", rows=rows)["content"]
    assert "nowhere near" not in content and "Boba" not in "".join(body for _, _, body in ai.requests) and "CATEGORY_A" in json.dumps(ai.asked_of_the_check()["pairs"])


def test_the_check_names_every_field_it_has_to_return(monkeypatch):
    _, ai = _ask(monkeypatch, UNKNOWN_WORDS + " Belanja Food naik sebab harga naik kot, atau cuti.", pair_answers={"1": "A>B"})
    assert re.search(r"the (two|three|four) fields product_policy, ", ai.body(CHECK)["messages"][-1]["content"]) and "harmless" in verifier._RECORD_RULE
