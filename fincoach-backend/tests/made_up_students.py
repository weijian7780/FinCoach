"""Made-up students for tests: their records go through the real record tools. No network, no real person."""

from __future__ import annotations

import random
from datetime import date, datetime, timezone
from decimal import Decimal

from test_category_interpretation_contract import USER_ID, StoredClient

from app.agent_tools import AgentToolExecutor

TODAY = date(2026, 12, 26)
BUILT_IN = ("Food", "Transport", "Rent", "Entertainment", "Education", "Others")
# month -> category -> [(day, amount), ...]
STUDENT = {
    "2026-12": {"Rent": [(1, 350)], "Food": [(2, 12.5), (3, 8.9), (5, 23.4), (7, 15), (9, 45.8), (11, 18.2), (13, 9.5), (15, 62.3),
                                               (17, 14.7), (19, 38.6), (21, 21.9), (23, 27.4), (25, 55)],
                "Transport": [(2, 5), (6, 18.5), (10, 22), (14, 35.5), (18, 16), (22, 41.2), (24, 28.3)],
                "Entertainment": [(8, 15.9), (12, 38), (20, 89)], "Education": [(4, 64.5)], "Others": [(12, 129.9), (16, 45)]},
    "2026-11": {"Rent": [(1, 350)], "Food": [(3, 20.5), (6, 31), (10, 18.6), (14, 42.3), (18, 27), (22, 35.4), (27, 30.2)],
                "Transport": [(4, 15), (11, 22.5), (19, 18), (26, 30)], "Entertainment": [(8, 15.9), (21, 24)],
                "Education": [(5, 30)], "Others": [(16, 48)]},
}


def records(spent=STUDENT, *, limit="1100", limits=None, goals=None, reminders=(), allowance="1200", own_categories=(),
            consent="granted"):
    """The database rows of one student."""
    names = [*BUILT_IN, *own_categories]
    categories = {name: {"id": number, "name": name, "type": "expense", "user_id": None if name in BUILT_IN else USER_ID}
                  for number, name in enumerate(names, 1)}
    income = {"id": 90, "name": "Allowance", "type": "income", "user_id": None}
    rows = [{"id": f"{month}-{name}-{day}-{number}", "user_id": USER_ID, "category_id": categories[name]["id"], "category": categories[name],
             "amount": amount, "transaction_date": f"{month}-{day:02d}", "source": "manual", "description": name}
            for month, by_name in spent.items() for name, paid in by_name.items() for number, (day, amount) in enumerate(paid)]
    rows += [{"id": f"{month}-in", "user_id": USER_ID, "category_id": 90, "category": income, "amount": allowance,
              "transaction_date": f"{month}-01", "source": "manual", "description": "Allowance"} for month in spent if allowance]
    limits = {"Food": 300, "Transport": 150, "Entertainment": 100} if limits is None else limits
    goals = [("Laptop", 2500, 600, "2027-06-30")] if goals is None else goals
    return {
        "categories": [*categories.values(), income],
        "profiles": [{"id": USER_ID, "full_name": "Test Student", "spending_records_consent": consent, "monthly_allowance": allowance}],
        "transactions": rows,
        "monthly_budgets": [{"user_id": USER_ID, "month": f"{month}-01", "limit_amount": limit} for month in spent if limit],
        "budgets": [{"user_id": USER_ID, "month": f"{TODAY:%Y-%m}-01", "category_id": categories[name]["id"], "amount": amount,
                     "category": categories[name]} for name, amount in limits.items()],
        "savings_goals": [{"id": f"g{number}", "user_id": USER_ID, "name": name, "target_amount": target, "current_amount": saved,
                           "deadline": deadline, "created_at": f"2026-08-0{number}"}
                          for number, (name, target, saved, deadline) in enumerate(goals, 1)],
        "reminders": [{"id": f"r{number}", "user_id": USER_ID, "title": title, "amount": amount, "due_at": due, "enabled": True}
                      for number, (title, amount, due) in enumerate(reminders, 1)],
    }


def executor(rows=None, today=TODAY):
    return AgentToolExecutor(StoredClient(records() if rows is None else rows), user_id=USER_ID, session_id="s",
                             now=lambda: datetime(today.year, today.month, today.day, 2, tzinfo=timezone.utc))


def read(tool, arguments=None, rows=None):
    """One record exactly as the real tool returns it."""
    return {"name": tool, "result": executor(rows).execute(tool, arguments or {})}


def random_student(seed):
    """A student with other amounts, habits, limits and goals; every amount is different."""
    source, used = random.Random(seed), set()

    def amount(low, high):
        while True:
            cents = source.randrange(low * 100, high * 100)
            if cents not in used and cents % 100:
                used.add(cents)
                return Decimal(cents) / 100
    names = source.sample(BUILT_IN, source.randint(3, 6))
    spent = {month: {name: [(source.randint(1, 26), amount(4, 160)) for _ in range(source.randint(1, 7))] for name in names}
             for month in ("2026-12", "2026-11")}
    limits = {name: amount(30, 500) for name in source.sample(names, source.randint(1, 3))}
    return records(spent, limit=amount(200, 2500), limits=limits, allowance=amount(300, 3000),
                   goals=[(name, amount(900, 6000), amount(20, 800), "2027-08-31") for name in source.sample(("Laptop", "Trip", "Phone"), 2)])


# The second student of the real test of 26 December: inside the budget, one category of their own, two goals.
SECOND = {
    "2026-12": {"Food": [(2, 18.4), (6, 32), (11, 41.6), (17, 55), (22, 63)],
                "Boba Runs": [(1, 12.9), (4, 15.5), (7, 14.8), (10, 19.9), (13, 16.4), (16, 21), (19, 24.5), (23, 29)],
                "Transport": [(3, 20), (9, 38), (15, 27.5), (24, 34.5)], "Education": [(8, 95)], "Others": [(14, 61.2)]},
    "2026-11": {"Food": [(3, 70), (12, 88), (24, 101.5)], "Boba Runs": [(5, 22), (15, 27.6), (26, 30)], "Transport": [(6, 25), (20, 34)],
                "Others": [(18, 92.3)]},
}


def second_student():
    return records(SECOND, limit="1000", limits={"Food": 250, "Transport": 100}, allowance="900", own_categories=["Boba Runs"],
                   goals=[("Japan Trip", 3000, 450, "2027-11-30"), ("Phone", 1200, 900, None)])


# ---- Students in many shapes: 2 to 12 categories, some of their own, with and without limits, budget and goals ----

OWN_NAMES = ("Boba Runs", "Gym", "Pet Care", "Badminton", "Gift Box", "Printing", "Laundry", "Mobile Plan")
GOAL_NAMES = ("Laptop", "Japan Trip", "Phone", "Emergency Fund", "Camera", "Wisuda")


def varied_student(seed, months=("2026-12", "2026-11")):
    """One student; every amount is different, so a swapped amount can always be told."""
    source, used = random.Random(f"profile-{seed}"), set()

    def amount(low, high):
        while True:
            cents = source.randrange(low * 100, high * 100)
            if cents not in used and cents % 100:
                used.add(cents)
                return Decimal(cents) / 100
    names = source.sample(BUILT_IN, source.randint(2, 6)) + source.sample(OWN_NAMES, source.choice((0, 0, 1, 2, 4, 6)))
    source.shuffle(names)
    now, before = months
    most = 7 if len(names) < 8 else 4
    spent = {month: {name: [(source.randint(1, 26), amount(4, 160)) for _ in range(source.randint(1, most))]
                     for name in names if month == now or source.random() > 0.08} for month in months}
    total = sum(paid for rows in spent[now].values() for _, paid in rows)
    budget = None if source.random() < 0.08 else amount(int(total * Decimal("0.6")), int(total * Decimal("1.5")) + 60)
    limits = {}
    for name in source.sample(names, min(len(names), source.randint(0, 5))):
        paid = sum(value for _, value in spent[now][name])
        limits[name] = amount(max(5, int(paid * Decimal("0.5"))), int(paid * Decimal("1.7")) + 12)
    goals = [(name, amount(900, 6000), amount(20, 800), source.choice(("2027-08-31", "2027-03-31", "2028-01-31", None)))
             for name in source.sample(GOAL_NAMES, source.choice((1, 1, 2, 3, 5)))]
    rows = records(spent, limit=budget, limits=limits, allowance=amount(int(total * Decimal("0.7")), int(total * Decimal("1.6")) + 50),
                   goals=goals, own_categories=[name for name in names if name not in BUILT_IN])
    for row in rows["budgets"]:  # limits belong to the month the student is asked about
        row["month"] = f"{now}-01"
    return rows
