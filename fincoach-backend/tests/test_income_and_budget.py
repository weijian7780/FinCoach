"""Version C.2.1: room in a budget is a plan, money is what came in. Python works out both; the AI hears both and decides
what to say. Offline, no AI; the true figures come from tests/income_students.py, not from the code that is tested."""

import json
import re
from decimal import Decimal
from pathlib import Path

import pytest
from income_students import AB, BOTH, EST_LEFT, EST_OVER, EVEN, MANY, NOBUD_LEFT, NOBUD_OVER, NOINC, OK, SCENARIOS, SOURCES, TWO, WA, income_student
from made_up_students import TODAY, executor, records, varied_student
from pretend_ai import CHECK, READ, WRITE, PretendAI, judged, reading

from app.agent_tools import AgentToolExecutor
from app.rag.kept_text import KeptText
from app.rag.private_names import PrivateNames
from app.rag.record_check import RecordCheck
from app.rag.record_explanations import code_explanation, explain, writer_prompt

SET = json.loads((Path(__file__).parent / "fixtures" / "income_set_20261226.json").read_text(encoding="utf-8"))
TOOLS = ("get_financial_overview", "get_budget_status", "get_spending_summary")
QUESTIONS = {"en": "Am I doing okay with my money this month?", "ms": "Okay tak duit saya bulan ni?", "zh": "我这个月的钱还好吗？", "mixed": "my money ok ke tak this month?"}
TOLD = {"income over": "More was spent than", "income left": "Less was spent than", "income even": "Exactly as much was spent as", "income unknown": "No income is recorded", "income estimate": "is an estimate",
        "budget within": "All spending: within its budget", "budget over": "All spending: over its budget", "no budget": "All spending: no budget set", "budget is no money": "room in the plan", "income named": ""}


def _money(amount):
    return f"{'-' if amount < 0 else ''}RM{abs(amount):,.2f}"


def _known(rows, tool="get_financial_overview", arguments=None):
    reader = executor(rows); result = reader.execute(tool, arguments or {}); background = reader.explanation_background(tool, result)
    if (arguments or {}).get("category_name"):
        result = {**result, "category_filter": arguments["category_name"]}; background = reader.explanation_background(tool, result)
    known = explain(tool, result, background, today=TODAY, hidden=PrivateNames(reader.own_category_names()))
    check = RecordCheck(({"name": tool, "result": result}, {"name": "background", "result": background}), known.fields, today=TODAY)
    return known, check, {field.name: field.value for field in known.fields}


# ---- The figures ----

@pytest.mark.parametrize("scenario", SCENARIOS)
@pytest.mark.parametrize("seed", range(12))
def test_income_spending_and_budget_are_right_for_any_student(scenario, seed):
    rows, true = income_student(seed, scenario)
    for tool in TOOLS:
        _, _, value = _known(rows, tool)
        assert value["total_spending"] == _money(true["spent"])
        assert value.get("income") == (_money(true["income"]) if true["income"] is not None else None)
        flow = None if true["income"] is None else true["income"] - true["spent"]
        assert value.get("income_left") == (_money(flow) if flow is not None and flow > 0 else None)
        assert value.get("spent_above_income") == (_money(-flow) if flow is not None and flow < 0 else None)
        room = None if true["budget"] is None else true["budget"] - true["spent"]
        assert value.get("left_in_budget") == (_money(room) if room is not None and room >= 0 else None)
        assert value.get("over_budget") == (_money(-room) if room is not None and room < 0 else None)
        assert value.get("budget_used") == (f"{int(true['spent'] * 100 / true['budget'])}%" if room is not None else None)


def test_the_student_of_the_real_test_gets_the_figures_of_the_plan():
    _, _, value = _known(varied_student(777004))
    assert (value["income"], value["total_spending"], value["monthly_budget"], value["left_in_budget"], value["spent_above_income"]) == ("RM856.12", "RM1,071.93", "RM1,529.96", "RM458.03", "RM215.81")
    assert "left_per_day" not in value  # RM91.60 a day was only room in the budget


def test_an_allowance_is_an_estimate_and_never_a_second_income():
    for seed in range(8):
        rows, true = income_student(seed, TWO)
        known, _, value = _known(rows)
        assert rows["profiles"][0]["monthly_allowance"] and value["income"] == _money(true["income"]) and "allowance" not in " ".join([*known.facts, *known.truths, *known.relations])
        rows, true = income_student(seed, EST_OVER)
        known, _, value = _known(rows)
        assert value["income"] == _money(true["income"]) and "As an estimate, the monthly allowance in the profile" in " ".join(known.facts) and any("estimate" in line for line in known.truths)


@pytest.mark.parametrize("allowance", [None, "0"])
def test_a_missing_income_is_unknown_and_never_zero(allowance):
    rows, _ = income_student(3, NOINC); rows["profiles"][0]["monthly_allowance"] = allowance
    known, _, value = _known(rows)
    assert not {"income", "income_left", "spent_above_income"} & set(value)
    said = " ".join([*known.facts, *known.truths, known.scope])
    assert "No income is recorded for December 2026" in said and "RM0" not in said and "payment, income" not in said and "Also recorded, only not listed for this question: income" not in known.scope
    forecast = executor(rows).execute("get_cashflow_forecast", {})
    assert (forecast["status"], forecast.get("missing_fields")) == (("needs_data", ["income"]) if allowance is None else ("ok", None))  # a typed RM0 is an answer there, as in the savings estimate


def test_a_part_of_a_month_is_not_weighed_against_a_monthly_income():
    rows, _ = income_student(1, WA)
    known, _, value = _known(rows, "get_spending_summary", {"start_date": "2026-12-14", "end_date": "2026-12-20"})
    assert "income" not in value and not any("income" in line for line in known.truths[:-1])
    known, _, value = _known(rows, "get_spending_summary", {"start_date": "2026-11-01", "end_date": "2026-12-31"})
    assert value["income"] and not any("estimate" in line for line in known.facts)  # two whole months: what is recorded in both


def test_without_permission_nothing_is_said_about_income():
    overview = executor({**varied_student(4), "profiles": [{**varied_student(4)["profiles"][0], "spending_records_consent": "denied"}]}).execute("get_financial_overview", {})
    assert "income" not in overview


# ---- What both AI steps hear ----

@pytest.mark.parametrize("scenario, writer, check", [
    (WA, "more than that", "More was spent than the recorded income"), (AB, "of it is not spent", "Less was spent than the recorded income"), (BOTH, "more than that", "More was spent than the recorded income"),
    (OK, "of it is not spent", "Less was spent than the recorded income"), (EVEN, "all spending is exactly as much", "Exactly as much was spent as the recorded income"), (NOINC, "it is not known whether the spending is covered", "it is not known whether the spending is covered"),
    (NOBUD_OVER, "more than that", "More was spent than the recorded income"), (NOBUD_LEFT, "of it is not spent", "Less was spent than the recorded income"), (EST_OVER, "As an estimate", "That income is an estimate"), (EST_LEFT, "As an estimate", "That income is an estimate"),
])
@pytest.mark.parametrize("tool", TOOLS)
def test_the_writer_and_the_check_hear_the_same_relation(scenario, writer, check, tool):
    rows, true = income_student(6, scenario)
    known, _, _ = _known(rows, tool)
    prompt = writer_prompt(known, QUESTIONS["mixed"], "en")
    assert writer in prompt and any(check in line for line in known.truths) and not re.search(r"RM|\d%|\{", " ".join(known.truths))
    assert "Keep four things apart: what is left of the budget (room in a plan)" in prompt and "More spent than came in never means that no money is left" in prompt
    room = true["budget"] is not None and true["budget"] > true["spent"]
    assert any("Whether there is money for it is not recorded" in line for line in known.truths) == (room and (true["income"] is None or true["income"] <= true["spent"]))


@pytest.mark.parametrize("scenario", SCENARIOS)
@pytest.mark.parametrize("seed", range(10))
def test_a_daily_amount_never_rests_on_the_budget_alone(scenario, seed):
    rows, true = income_student(seed, scenario)
    known, _, value = _known(rows, "get_budget_status")
    room = [amount - true["spent"] for amount in (true["budget"], true["income"]) if amount is not None]
    line = next((line for line in known.facts if "{{left_per_day}}" in line), "")
    if not room or min(room) <= 0:
        assert not line and "left_per_day" not in value
    else:
        assert abs(Decimal(value["left_per_day"][2:].replace(",", "")) * 5 - min(room)) < Decimal("0.05") and ("the income is not known" in line) == (true["income"] is None)


def test_one_category_hears_about_the_income_only_when_it_changes_the_picture():
    for scenario, told in ((WA, True), (NOINC, True), (AB, False)):
        rows, _ = income_student(2, scenario)
        name = next(row["category"]["name"] for row in rows["transactions"] if row["transaction_date"] > "2026-12")
        known, _, _ = _known(rows, "get_spending_summary", {"category_name": name})
        assert any(line.startswith(("Income", "No income")) for line in known.facts) == told


# ---- The locked texts: written before the code, first run in checks/results/c21/income-set-first-run.txt ----

@pytest.mark.parametrize("item", SET["right"], ids=lambda item: item["text"][:40])
def test_a_true_sentence_about_income_stays(item):
    for seed in range(4):
        _, check, _ = _known(income_student(seed, item["scenario"])[0], TOOLS[seed % 3])
        assert not KeptText.read(item["text"]).checked(check.examine).removed and not check.doubts


@pytest.mark.parametrize("item", SET["wrong"], ids=lambda item: item["text"][:40])
def test_a_wrong_sentence_is_stopped_or_the_check_hears_why_it_is_wrong(item):
    for seed in range(4):
        rows, true = income_student(seed, item["scenario"])
        known, check, _ = _known(rows, TOOLS[seed % 3])
        text = item["text"].replace("<both>", _money((true["income"] or 0) * 2 + 7))
        assert KeptText.read(text).checked(check.examine).removed or check.doubts or any(TOLD[item["told"]] in line for line in known.truths)


# ---- The whole coach ----

def _ask(monkeypatch, language, reply, *, rows=None, check=None, goal="explain", operation="get_financial_overview"):
    ai = PretendAI(monkeypatch, {READ: reading(operation, goal=goal, language={"mixed": "ms"}.get(language, language)), WRITE: reply, CHECK: judged() if check is None else check})
    return ai.ask(QUESTIONS[language], rows=varied_student(777004) if rows is None else rows), ai


@pytest.mark.parametrize("language", QUESTIONS)
def test_a_reassurance_that_the_check_proves_wrong_goes_and_the_shortfall_stays(monkeypatch, language):
    reply = "Yes, overall you're doing okay this month. You're within your monthly budget, with {{left_in_budget}} remaining. However, you've spent {{spent_above_income}} more than your recorded income."
    message, ai = _ask(monkeypatch, language, reply)
    facts = ai.asked_of_the_check()["record_facts"]; number = next(int(key) for key, line in facts.items() if line.startswith("More was spent than the recorded income"))
    message, ai = _ask(monkeypatch, language, reply, check=judged(wrong={1: ("doing okay", number)}))
    assert "doing okay" not in message["content"] and message["content"].endswith("You're within your monthly budget, with RM458.03 remaining. However, you've spent RM215.81 more than your recorded income.")
    assert ai.jobs() == [READ, WRITE, CHECK] and "Recorded income: RM856.12. Spending is RM215.81 more than that." in message["content"]


@pytest.mark.parametrize("scenario, words", [
    (WA, {"en": "more than your recorded income", "ms": "lebih daripada pendapatan yang direkodkan", "zh": "你的支出比记录的收入多了"}), (OK, {"en": "is not spent yet", "ms": "belum dibelanjakan", "zh": "的收入还剩"}),
    (EVEN, {"en": "exactly as much as your recorded income", "ms": "sama banyak dengan pendapatan", "zh": "刚好一样"}), (NOINC, {"en": "I can't say whether your spending is covered", "ms": "Tiada pendapatan direkodkan", "zh": "没有收入记录"}),
    (EST_OVER, {"en": "monthly allowance in your profile, your spending is", "ms": "elaun bulanan", "zh": "每月津贴"}), (EST_LEFT, {"en": "would not be spent yet", "ms": "belum dibelanjakan", "zh": "没有花"}),
])
@pytest.mark.parametrize("language", ["en", "ms", "zh"])
@pytest.mark.parametrize("operation", TOOLS)
def test_without_the_ai_the_income_is_still_told(monkeypatch, scenario, words, language, operation):
    message, ai = _ask(monkeypatch, language, TimeoutError("slow"), rows=income_student(5, scenario)[0], operation=operation)
    assert words[language] in message["content"] and "RM0.00" not in message["content"] and CHECK not in ai.jobs()


@pytest.mark.parametrize("goal", ["show", "explain", "advise"])
@pytest.mark.parametrize("operation", TOOLS)
def test_the_income_costs_no_extra_ai_call_and_no_extra_database_read(monkeypatch, goal, operation):
    reply = "**Insight**\nYou spent {{spent_above_income}} more than your income.\n\n**Recommended action**\n- Plan next month first." if goal == "advise" else "You spent {{spent_above_income}} more than your income, so please wait with any new savings plans."
    message, ai = _ask(monkeypatch, "en", reply, goal=goal, operation=operation)
    assert "RM215.81 more than your income" in message["content"] and ai.jobs() == [READ, WRITE, CHECK]
    with_income = len(ai.database.executed)
    monkeypatch.setattr(AgentToolExecutor, "_cash_flow", lambda *_: {})
    _, ai = _ask(monkeypatch, "en", "Food is your biggest cost.", goal=goal, operation=operation)
    assert len(ai.database.executed) == with_income


def test_where_the_income_comes_from_never_reaches_an_ai(monkeypatch):
    rows, _ = income_student(4, MANY)
    _, ai = _ask(monkeypatch, "en", "You earned {{income}}.", rows=rows)
    sent = " ".join(body for _, _, body in ai.requests)
    assert not [name for name in SOURCES if name in sent and name != "PTPTN" and name != "Allowance"] and "Everything" not in sent


@pytest.mark.parametrize("scenario, estimate", [(EST_OVER, True), (EST_LEFT, True), (WA, False), (AB, False)])
def test_an_answer_about_goals_says_when_the_income_is_an_estimate(scenario, estimate):
    rows, true = income_student(7, scenario)
    known, check, value = _known(rows, "get_savings_goals")
    assert value["income"] == _money(true["income"]) and any("as an estimate, the monthly allowance in the profile" in line for line in known.facts) == estimate
    assert any(line.startswith("The income of this month is an estimate") for line in known.truths) == estimate
    assert check.problem("No income is recorded this month.") is None and ("Your records don't show any income." in check.doubts) is False


def test_goals_in_an_overview_are_weighed_against_the_income_and_not_the_budget():
    known, check, _ = _known(varied_student(777004))
    assert "More was spent than the recorded income of December 2026: nothing of that income is left. Whether savings or other money cover the rest is not recorded" in known.relations
    assert check.problem("Put {{goal_1_to_go}} from this month's income into Laptop.") == "no_longer_possible"  # RM414.22 is less than the RM458.03 left in the budget
    assert check.problem("Put {{goal_1_to_go}} into Laptop this month.") is None  # it may come from other money
    known, check, _ = _known(records(limit="2000", allowance="9000"))
    assert check.problem("Put {{goal_1_to_go}} into Laptop this month.") is None


def test_room_in_the_budget_given_to_a_goal_is_never_protected_from_the_check():
    _, check, _ = _known(varied_student(777004))
    for sentence in ("{{left_in_budget}} goes into Laptop.", "{{left_in_budget}} is for Laptop."):
        assert check.problem(sentence) is None and sentence not in check.proven  # the AI check hears that it is no money
    assert check.problem("You have {{left_in_budget}} left in your budget.") is None and "You have {{left_in_budget}} left in your budget." in check.proven
