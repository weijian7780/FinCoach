"""One message reads each record from the database once, and never asks the AI more often than before. Offline, no AI."""

from collections import Counter

import pytest
from made_up_students import TODAY, executor, records, second_student
from test_private_names import _message, _reading

from app.agent_tools import AgentToolExecutor
from app.rag.request_interpretation import IntentProposal, compile_read
from test_category_interpretation_contract import USER_ID, StoredClient


def _queries(client):
    return Counter((query.table_name, tuple(query.filters), query.bounds) for query in client.executed)


@pytest.mark.parametrize("goal", ["show", "explain", "advise"])
@pytest.mark.parametrize("operation, category", [
    ("get_spending_summary", None), ("get_spending_summary", "Food"), ("get_budget_status", None), ("get_budget_status", "Food"),
    ("get_savings_goals", None), ("get_financial_overview", None),
])
def test_no_row_is_read_twice_in_one_message(monkeypatch, goal, operation, category):
    clients = []
    original = StoredClient.__init__
    monkeypatch.setattr(StoredClient, "__init__", lambda self, rows: (clients.append(self), original(self, rows))[1])
    _, sent = _message(monkeypatch, "why is that", _reading(operation, category, goal=goal), "Food took {{food_spending}}.")
    twice = {query: times for query, times in _queries(clients[-1]).items() if times > 1}
    assert not twice
    assert all(len(calls) <= 1 for calls in sent.values())


def test_a_why_question_about_one_limit_takes_seven_reads(monkeypatch):
    client = StoredClient(records())
    reader = AgentToolExecutor(client, user_id=USER_ID, session_id="s", now=executor().now)
    request = compile_read(IntentProposal.model_validate(_reading("get_budget_status", "Food")), TODAY)
    reader.explanation_background(request.tool_name, reader.execute_read(request))
    # own and shared category names, the profile's consent, two months of payments, the budget and the category limits
    assert len(client.executed) == 7


def test_what_was_read_is_never_changed_by_its_reader():
    reader = executor(second_student())
    first = reader.execute("get_budget_status", {})
    first["category_limits"].clear(); first["category_statuses"].clear()
    rows = reader._transaction_rows(TODAY.replace(day=1), TODAY)
    rows.clear()
    again = reader.execute("get_budget_status", {})
    assert again["category_limits"] and again["category_statuses"] and reader._transaction_rows(TODAY.replace(day=1), TODAY)


def test_two_messages_do_not_share_what_they_read():
    one, two = executor(), executor(second_student())
    assert one.execute("get_spending_summary", {})["expense_total"] != two.execute("get_spending_summary", {})["expense_total"]


def test_a_failed_read_is_tried_again():
    reader = executor()
    failing, real = [True], reader._execute

    def execute(query):
        if failing[0]:
            raise RuntimeError("database down")
        return real(query)
    reader._execute = execute
    with pytest.raises(RuntimeError):
        reader._goal_rows()
    failing[0] = False
    assert reader._goal_rows()
