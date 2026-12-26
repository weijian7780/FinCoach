"""A category name the user made up is in no request that would leave the computer and in no log line, on every path:
reading the question, writing, checking, a second try, the spare AI, and earlier messages. Offline, no AI."""

import json
import logging
import re

import pytest
from made_up_students import records, second_student
from pretend_ai import CHECK, READ, SPARE, WRITE, PretendAI, judged, reading
from test_category_interpretation_contract import USER_ID

from app.rag import request_interpretation as intent
from app.rag.private_names import PrivateNames
from app.rag.service import _earlier_talk

# The name as it is typed, as JSON may escape it, and as a field could carry it.
BOBA = re.compile(r"boba", re.IGNORECASE)
TOKEN_REPLY = "You paid for CATEGORY_A {{category_a_payments}} times. CATEGORY_A rose by {{category_a_more_than_before}}."


def _history(name="Boba Runs"):
    """Two earlier messages that hold the real name in their text and in their saved reading."""
    earlier = intent.IntentProposal.model_validate(reading(category=name, goal="show")).model_dump()
    return [{"id": "u1", "role": "user", "content": f"how much on {name.lower()}", "status": "completed"},
            {"id": "a1", "role": "assistant", "status": "completed", "content": f"{name} category: RM154.00.",
             "ui_payload": {"intent_context": {"version": 1, "anchor_date": "2026-12-25", "proposal": earlier}}}]


def _clean(ai, caplog, name=BOBA):
    assert ai.requests
    for job, host, body in ai.requests:
        assert not name.search(body) and not name.search(json.dumps(json.loads(body), ensure_ascii=False)), (job, host)
    for record in caplog.records:
        assert not name.search(record.getMessage()), record.getMessage()


KINDS = {
    "one category": (reading(category="CATEGORY_A"), TOKEN_REPLY),
    "spending": (reading(), "CATEGORY_A took {{category_a_spending}} and Food {{food_spending}}."),
    "budget": (reading("get_budget_status"), "CATEGORY_A has no limit of its own, and you are within your budget."),
    "two months": (reading("get_period_comparison", period={"kind": "months", "months": ["2026-11", "2026-12"]}), "CATEGORY_A rose by {{category_a_more_than_before}}."),
    "goals": (reading("get_savings_goals"), "You have {{goal_1_saved}} so far, and CATEGORY_A took {{category_a_spending}} this month."),
    "overview": (reading("get_financial_overview"), "CATEGORY_A took {{category_a_spending}} of your money."),
    "advice": (reading(category="CATEGORY_A", goal="advise"), "**Insight**\nCATEGORY_A rose since November.\n\n**Recommended action**\n1. Skip one CATEGORY_A payment a week.\n\n**Educational guidance**\nThis is general guidance."),
    "payments": (reading("search_transactions", category="CATEGORY_A"), "The largest CATEGORY_A payment was RM29.00."),
    "savings estimate": (reading("predict_savings"), "You will have {{estimated_savings}} left this month, and Food took {{food_spending}} so far."),
}


@pytest.mark.parametrize("kind", KINDS)
def test_no_request_and_no_log_line_of_any_kind_of_answer_holds_the_name(monkeypatch, caplog, kind):
    caplog.set_level(logging.INFO)
    read, reply = KINDS[kind]
    ai = PretendAI(monkeypatch, {READ: read, WRITE: reply, CHECK: judged()})
    message = ai.ask("why did BOBA  runs eat my money, my boba runs habit", rows=second_student(), history=_history())
    assert ai.jobs() == [READ, WRITE, CHECK]
    _clean(ai, caplog)
    assert "CATEGORY_A" in ai.requests[0][2] and "CATEGORY_" not in json.dumps(message, default=str)
    assert "CATEGORY_A" not in reply or "Boba Runs" in message["content"]


def test_a_second_try_at_reading_does_not_give_it_away(monkeypatch, caplog):
    caplog.set_level(logging.INFO)
    ai = PretendAI(monkeypatch, {READ: [{"route": "personal_finance", "read": {"operation": "get_spending_summary", "category": {"decision": "named", "name": "CATEGORY_A"}, "period": {"kind": "months"}}},
                                        reading(category="CATEGORY_A")], WRITE: TOKEN_REPLY, CHECK: judged()})
    message = ai.ask("why did boba runs go up", history=_history())
    assert ai.jobs() == [READ, READ, WRITE, CHECK] and "PREVIOUS PROPOSAL REJECTED" in ai.requests[1][2]
    _clean(ai, caplog)
    assert message["content"].endswith("You paid for Boba Runs 8 times. Boba Runs rose by RM74.40.")


def test_the_spare_ai_gets_the_same_hidden_text(monkeypatch, caplog):
    caplog.set_level(logging.INFO)
    ai = PretendAI(monkeypatch, {READ: [ConnectionError("down"), reading(category="CATEGORY_A")], WRITE: [ConnectionError("down"), TOKEN_REPLY], CHECK: judged()})
    message = ai.ask("why did boba runs go up", history=_history())
    assert {host for _, host, _ in ai.requests} == {"openrouter.ai", SPARE.split("/")[2]}
    _clean(ai, caplog)
    assert message["content"].endswith("You paid for Boba Runs 8 times. Boba Runs rose by RM74.40.")


def test_a_savings_estimate_that_is_written_twice_stays_hidden(monkeypatch, caplog):
    caplog.set_level(logging.INFO)
    ai = PretendAI(monkeypatch, {READ: reading("predict_savings"), WRITE: ["You will have RM999.00 left, after CATEGORY_A.", "You will have {{estimated_savings}} left this month."], CHECK: judged()})
    message = ai.ask("how much can i save after boba runs", history=_history())
    assert ai.jobs() == [READ, WRITE, WRITE, CHECK] and "RM999.00" in ai.requests[2][2]
    _clean(ai, caplog)
    assert "You will have RM" in message["content"] and "RM999.00" not in message["content"]


def test_when_the_check_removes_everything_the_name_comes_back_only_for_the_user(monkeypatch, caplog):
    caplog.set_level(logging.INFO)
    ai = PretendAI(monkeypatch, {READ: reading(category="CATEGORY_A"), WRITE: TOKEN_REPLY, CHECK: judged("uncertain")})
    message = ai.ask("why did boba runs go up", history=_history())
    _clean(ai, caplog)
    assert "Boba Runs" in message["content"] and "CATEGORY_" not in message["content"]


def test_a_chinese_name_is_hidden_as_well(monkeypatch, caplog):
    caplog.set_level(logging.INFO)
    rows = records({"2026-12": {"奶茶": [(3, 90.5), (9, 80)], "Food": [(4, 20.4)]}, "2026-11": {"奶茶": [(5, 20)], "Food": [(4, 21.5)]}}, own_categories=["奶茶"], limits={"奶茶": 100})
    ai = PretendAI(monkeypatch, {READ: reading(category="CATEGORY_A", language="zh"), WRITE: "CATEGORY_A 的付款有{{category_a_payments}}次，已经超出限额{{category_a_over_limit}}。", CHECK: judged()})
    message = ai.ask("为什么奶茶花这么多", rows=rows, history=_history("奶茶"))
    _clean(ai, caplog, re.compile("奶茶|\\\\u5976", re.IGNORECASE))
    assert message["content"].endswith("奶茶 的付款有2次，已经超出限额RM70.50。")


# ---- Amounts and questions ----

@pytest.mark.parametrize("kind", KINDS)
def test_no_log_line_holds_an_amount_or_the_users_words(monkeypatch, caplog, kind):
    caplog.set_level(logging.INFO)
    read, reply = KINDS[kind]
    ai = PretendAI(monkeypatch, {READ: read, WRITE: reply, CHECK: judged(wrong={1: "a"})})
    ai.ask("why oh why did boba runs swallow my money", history=_history())
    for record in caplog.records:
        assert not re.search(r"RM\s?\d|\d+\.\d\d\b(?!\d)|swallow|Japan Trip", record.getMessage()), record.getMessage()


@pytest.mark.parametrize("kind", KINDS)
def test_the_check_by_meaning_gets_no_amount_of_the_user(monkeypatch, kind):
    read, reply = KINDS[kind]
    ai = PretendAI(monkeypatch, {READ: read, WRITE: reply, CHECK: judged()})
    ai.ask("why did my boba runs go up by RM74.40, I only have RM63")
    amounts = {f"{float(row['amount']):.2f}" for row in second_student()["transactions"]}
    asked = json.dumps(ai.asked_of_the_check(), ensure_ascii=False)
    assert not re.search(r"RM\s?\d", asked) and not any(amount in asked for amount in amounts)
    assert "why did my CATEGORY_A go up by RM[number], I only have RM[number]" in asked


# ---- Whose records ----

def test_another_users_records_are_in_no_request_and_no_answer(monkeypatch):
    rows = second_student()
    other = "99999999-9999-4999-8999-999999999999"
    secret = {"id": 777, "name": "Casino Nights", "type": "expense", "user_id": other}
    rows["categories"].append(secret)
    rows["transactions"].append({"id": "x1", "user_id": other, "category_id": 777, "category": secret, "amount": 4321.09, "transaction_date": "2026-12-05", "source": "manual", "description": "Casino Nights"})
    rows["savings_goals"].append({"id": "gx", "user_id": other, "name": "Secret Yacht", "target_amount": 98765, "current_amount": 4321.09, "deadline": None, "created_at": "2026-08-09"})
    for read, reply in KINDS.values():
        ai = PretendAI(monkeypatch, {READ: read, WRITE: reply, CHECK: judged()})
        message = ai.ask("show me everything", rows=rows)
        everything = "".join(body for _, _, body in ai.requests) + json.dumps(message, default=str)
        assert not re.search(r"Casino|Yacht|4,?321\.09|98,?765", everything) and USER_ID not in "".join(body for _, _, body in ai.requests)


@pytest.mark.parametrize("kind", KINDS)
def test_without_consent_nothing_from_a_payment_leaves_the_app(monkeypatch, kind):
    def everything(rows):
        ai = PretendAI(monkeypatch, {READ: KINDS[kind][0], WRITE: KINDS[kind][1], CHECK: judged()})
        message = ai.ask("why is my spending so high", rows=rows)
        return "".join(body for _, _, body in ai.requests) + message["content"]
    rows = second_student()
    paid = {f"{sum(float(row['amount']) for row in rows['transactions'] if row['category']['name'] == name and row['transaction_date'][:7] == month):,.2f}"
            for name in ("Food", "Boba Runs", "Transport") for month in ("2026-12", "2026-11")} | {
        f"{float(row['amount']):.2f}" for row in rows["transactions"] if row["category"]["type"] == "expense"}
    assert any(amount in everything(rows) for amount in paid)
    for profile in rows["profiles"]:
        profile["spending_records_consent"] = "declined"
    told = everything(rows)
    assert not [amount for amount in paid if re.search(rf"(?<![\d,]){re.escape(amount)}", told)]


# ---- Talk that is not about the records ----

def test_small_talk_after_an_answer_does_not_carry_the_name_along(monkeypatch, caplog):
    caplog.set_level(logging.INFO)
    ai = PretendAI(monkeypatch, {READ: {"route": "casual", "goal": "show", "response_language": "en"}, WRITE: "You asked about CATEGORY_A before. Anything else?",
                                 CHECK: {"product_policy": judged()["product_policy"]}})
    message = ai.ask("thanks! what did i ask before?", history=_history())
    assert ai.jobs() == [READ, WRITE, CHECK] and "how much on CATEGORY_A" in ai.requests[1][2]
    _clean(ai, caplog)
    assert message["content"] == "You asked about Boba Runs before. Anything else?"


def test_only_talk_about_the_records_is_hidden_from_other_answers():
    hidden = PrivateNames(["Gym"])
    general = {"id": "a2", "role": "assistant", "content": "A gym near UMS is open late.", "ui_payload": {"intent_context": {"proposal": {"route": "financial_education"}}}}
    talk = [*_history("Gym"), {"id": "u2", "role": "user", "content": "is there a good gym near UMS"}, general, {"id": "u3", "role": "user", "content": "is that gym cheap"}]
    seen = [message["content"] for message in _earlier_talk(talk, hidden)]
    assert seen == ["how much on CATEGORY_A", "CATEGORY_A category: RM154.00.", "is there a good gym near UMS", "A gym near UMS is open late.", "is that gym cheap"]
    # An older message that does not say what it was about counts as one about the records.
    assert _earlier_talk([{"role": "user", "content": "my gym"}, {"role": "assistant", "content": "Gym: RM50.00"}], hidden)[0]["content"] == "my CATEGORY_A"
    assert _earlier_talk(talk, PrivateNames()) is talk
