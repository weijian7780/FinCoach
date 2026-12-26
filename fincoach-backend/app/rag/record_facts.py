"""What every recorded amount, count and share means.

RM600.00 saved is not RM600.00 spent, Food's amount is not Rent's, and November's total is not
December's. Each figure of this turn's records keeps its meaning, its category or goal and its
month here. How two of them relate is worked out here too, never by the AI. ``record_check``
compares a sentence with these facts; nothing here reads a sentence.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date, timedelta
from decimal import Decimal
from typing import Any

# ---- The meanings a figure can have ----
SPENT, LIMIT, LEFT, OVER, INCOME = "spent", "limit", "left", "over", "income"
TARGET, SAVED, TO_GO, SET_ASIDE = "target", "saved", "to_go", "set_aside"
UP, DOWN = "up", "down"  # a difference between two periods
PLANNED, SPARE, SHORT = "planned", "spare", "short"  # estimates for the whole month; with a month, what its income leaves or lacks
DAILY, BILL, PAYMENT, SHARE, OTHER = "daily", "bill", "payment", "share", "other"
GAP = "gap"  # what one amount is more or less than another
PACE = "pace"  # what is left for each day that remains
MONEY, PERCENT, COUNT = "RM", "%", "count"


@dataclass(frozen=True)
class Fact:
    kind: str
    value: Decimal
    names: frozenset[str] = frozenset()  # its category or goal; empty = everything together
    month: str | None = None  # "2026-11" when it belongs to one month, "2026-11-23" to a part of one
    unit: str = MONEY


# ---- How two figures relate ----
GREATER, LESS, EQUAL = "greater_than", "less_than", "equal_to"


@dataclass(frozen=True)
class Relation:
    """One figure weighed against another. It holds for any two figures of the same unit."""

    left: str  # the names of the two fields
    operator: str
    right: str
    difference: Decimal  # left minus right

    def as_dict(self) -> dict[str, Any]:
        return {"left_field": self.left, "operator": self.operator, "right_field": self.right, "difference": float(self.difference)}


def operator_of(left: Decimal, right: Decimal) -> str:
    return GREATER if left > right else LESS if left < right else EQUAL


def relate(left: str, first: Fact, right: str, second: Fact) -> Relation | None:
    """How the first figure compares with the second, or None when they cannot be compared."""
    if first.unit != second.unit:
        return None
    return Relation(left, operator_of(first.value, second.value), right, first.value - second.value)


# What a figure is called when no field says it better.
_CALLED = {SPENT: "spent", LIMIT: "the limit set", LEFT: "not spent yet", OVER: "spent above the limit", INCOME: "income", TARGET: "the savings target", SAVED: "saved so far",
           TO_GO: "still needed for the target", SET_ASIDE: "to set aside each time", UP: "spent more than before", DOWN: "spent less than before",
           PLANNED: "expected to be spent in the whole month", SPARE: "expected to be left at the end of the month", SHORT: "expected to be missing at the end of the month",
           DAILY: "spent a day on average", BILL: "a bill from a reminder", GAP: "the difference between two amounts", PACE: "left for each day that remains", PAYMENT: "one single payment", SHARE: "the part of all spending", COUNT: "number of payments"}


_OF_THE_INCOME = {SPARE: "left of the income", SHORT: "spent above the income"}


def called(fact: Fact) -> str:
    """What a figure is, without its amount: "spent on Food in 2026-12"."""
    if fact.month and fact.kind in _OF_THE_INCOME:
        return f"{_OF_THE_INCOME[fact.kind]} in {fact.month}"
    about = f" {'on' if fact.kind == SPENT else 'for'} {' and '.join(sorted(fact.names))}" if fact.names else " in all" if fact.kind in (SPENT, COUNT) else ""
    return _CALLED.get(fact.kind, "a recorded figure") + about + (f" in {fact.month}" if fact.month else "")


_FIELDS = {
    "expense_total": SPENT, "recorded_spending": SPENT, "recorded_expenses": SPENT, "spent": SPENT,
    "previous_total": SPENT, "historical_amount": SPENT, "largest_payment": PAYMENT,
    "target_month_category_spending": SPENT, "target_month_total_spending": SPENT,
    "monthly_limit": LIMIT, "limit": LIMIT, "existing_category_limit": LIMIT, "suggested_starting_amount": LIMIT,
    "remaining": LEFT, "unallocated_budget_capacity": LEFT, "balance_so_far": LEFT, "overspent_so_far": OVER,
    "income": INCOME, "monthly_allowance": INCOME, "cash_flow": SPARE,
    "target_amount": TARGET, "current_amount": SAVED, "remaining_to_goal": TO_GO,
    "projected_month_spending": PLANNED, "projected_remaining": SPARE, "projected_saveable": SPARE,
    "estimated_available_by_month_end": SPARE, "projected_shortfall": SHORT, "daily_spending_rate": DAILY,
    "scheduled_reminders": BILL, "weekly_saveable": SET_ASIDE, "required_per_contribution": SET_ASIDE,
    "needed_per_month": SET_ASIDE, "final_contribution": SET_ASIDE, "share": SHARE,
}
# "amount" means what its list holds.
_LISTS = {"categories": SPENT, "category_spending": SPENT, "largest_expense": PAYMENT,
          "schedule": SET_ASIDE, "reminders": BILL}
_COUNTS = frozenset({"expense_count", "count", "transaction_count", "match_count", "total_count"})
_MONEY = re.compile(r"\s*([-\u2212]?)\s?RM\s?([-\u2212]?)(\d[\d,]*(?:\.\d+)?)\s*", re.IGNORECASE)
_PERCENT = re.compile(r"\s*(\d+(?:\.\d+)?)%\s*")


def _figure(key: str, written: Any) -> tuple[Decimal, str] | None:
    """The value of a record field and its unit, or None when it is no figure."""
    if type(written) is int and key in _COUNTS:
        return Decimal(written), COUNT
    if not isinstance(written, str):
        return None
    match = _MONEY.fullmatch(written)
    if match:
        amount = Decimal(match.group(3).replace(",", ""))
        return (-amount if match.group(1) or match.group(2) else amount), MONEY
    share = _PERCENT.fullmatch(f"{written}%" if key == "percent" else written)
    return (Decimal(share.group(1)), PERCENT) if share else None


def period_key(start: Any, end: Any) -> str | None:
    """"2026-11" for a whole month, its first day for a week of one, None for anything longer."""
    first, last = str(start or "")[:10], str(end or "")[:10]
    if len(first) < 7 or first[:7] != last[:7]:
        return None
    if len(first) < 10 or len(last) < 10:
        return first[:7]
    whole = first[8:] == "01" and (date.fromisoformat(last) + timedelta(days=1)).day == 1
    return first[:7] if whole else first


def _month_of(node: dict, month: str | None) -> str | None:
    if "basis_period" in node:
        return None  # an estimate mixes the month asked about with the days it is based on
    for key in ("month", "date"):
        if isinstance(node.get(key), str) and re.match(r"20\d\d-\d\d", node[key]):
            return node[key][:7]
    period = node.get("period")
    period = period if isinstance(period, dict) else node
    return period_key(period.get("start"), period.get("end")) or (None if period is not node else month)


def _collect(node: dict, parent: str, names: frozenset[str], month: str | None, metric: Any, found: list[Fact]) -> None:
    if node.get("status") not in (None, "ok"):
        return
    month, metric = _month_of(node, month), node.get("metric", metric)
    owner = next((node[key] for key in ("category_filter", "category_name", "category", "name")
                  if isinstance(node.get(key), str) and node[key].strip() and (parent or key != "name")), None)
    if owner:
        names = frozenset({owner})
    for key, item in node.items():
        if isinstance(item, dict):
            _collect(item, key, names, month, metric, found)
        elif isinstance(item, list):
            for part in item:
                if isinstance(part, dict):
                    _collect(part, key, names, month, metric, found)
        elif figure := _figure(key, item):
            (value, unit), kind, when = figure, _FIELDS.get(key, OTHER), month
            if unit == COUNT:
                kind = COUNT
            elif key == "previous_total":
                when = period_key(node.get("previous_start"), node.get("previous_end"))
            elif key == "total":
                kind = LIMIT if metric == "budget" else SPENT
            elif key == "difference":
                kind, value, when = (UP if value >= 0 else DOWN), abs(value), None
            elif key in ("amount", "percent") and parent == "change":
                kind, when = {"more": UP, "less": DOWN}.get(node.get("direction"), OTHER), None
            elif key == "amount" and parent == "transactions":
                kind = INCOME if node.get("type") == "income" else SPENT
            elif key == "amount":
                kind = _LISTS.get(parent, OTHER)
            found.append(Fact(kind, value, names, when, unit))
            if parent == "transactions" and kind == SPENT:
                found.append(Fact(PAYMENT, value, names, when))
            # RM152.00 below zero is RM152.00 over the limit, or short of the month's income.
            if unit == MONEY and value < 0 and kind in (LEFT, SPARE):
                found.append(Fact(OVER if kind == LEFT else SHORT, -value, names, when))


def recorded_facts(tool_records: Iterable[Any]) -> list[Fact]:
    """Every figure of this turn's successful records, with its meaning."""
    found: list[Fact] = []
    for record in tool_records or ():
        result = record.get("result") if isinstance(record, dict) else None
        if isinstance(result, dict) and result.get("status") == "ok":
            _collect(result, "", frozenset(), None, None, found)
    return found
