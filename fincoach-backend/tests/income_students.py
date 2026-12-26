"""Made-up students for every way income, spending and a budget can stand to each other. No network, no real person.

The true figures are added up here from the rows themselves, never with the code that is tested.
"""

import random
from decimal import Decimal

from made_up_students import varied_student

WA, AB, BOTH, OK, EVEN, NOINC = "within budget, above income", "above budget, below income", "above both", "below both", "income equals expenses", "missing income"
NOBUD_OVER, NOBUD_LEFT, MANY, TWO = "missing budget, above income", "missing budget, below income", "several incomes", "income and allowance"
EST_OVER, EST_LEFT = "allowance only, above it", "allowance only, below it"
SCENARIOS = (WA, AB, BOTH, OK, EVEN, NOINC, NOBUD_OVER, NOBUD_LEFT, MANY, TWO, EST_OVER, EST_LEFT)
SOURCES = ("Allowance", "Part-time job", "Scholarship", "Tutoring", "PTPTN")
NOW, BEFORE = "2026-12", "2026-11"


def income_student(seed, scenario):
    """(database rows, what is true): spent, income, budget and where the income comes from."""
    source, rows = random.Random(f"income-{scenario}-{seed}"), varied_student(seed)
    rows["transactions"] = [row for row in rows["transactions"] if row["category"]["type"] == "expense"]
    spent = sum((Decimal(str(row["amount"])) for row in rows["transactions"] if row["transaction_date"].startswith(NOW)), Decimal(0))

    def more():
        return spent + Decimal(source.randrange(101, 90000)) / 100

    def less():
        return max(Decimal("0.01"), (spent * source.randrange(5, 96) / 100).quantize(Decimal("0.01")))
    budget = {WA: more, AB: less, BOTH: less, OK: more, EVEN: more, NOINC: source.choice((more, less)), NOBUD_OVER: None, NOBUD_LEFT: None}.get(scenario, source.choice((more, less)))
    income = {WA: less, AB: more, BOTH: less, OK: more, EVEN: lambda: spent, NOINC: None, NOBUD_OVER: less, NOBUD_LEFT: more, EST_OVER: less, EST_LEFT: more}.get(scenario, source.choice((more, less)))
    budget, income = budget() if budget else None, income() if income else None
    rows["monthly_budgets"] = [{**row, "month": f"{BEFORE}-01"} for row in rows["monthly_budgets"][:1]]
    if budget is not None:
        rows["monthly_budgets"].append({"user_id": rows["profiles"][0]["id"], "month": f"{NOW}-01", "limit_amount": str(budget)})
    # The allowance in the profile: never added to a recorded income, and nothing at all when the income is missing.
    from_profile = scenario in (EST_OVER, EST_LEFT)
    rows["profiles"][0]["monthly_allowance"] = (str(income) if from_profile else None if scenario == NOINC else str(Decimal(source.randrange(10000, 300000)) / 100) if scenario == TWO or source.random() < 0.5 else None)
    if income is not None and not from_profile:
        parts = source.randint(2, 4) if scenario == MANY else 1
        cuts = sorted(source.randrange(1, int(income * 100)) for _ in range(parts - 1)) if income * 100 > parts else []
        amounts = [Decimal(end - start) / 100 for start, end in zip([0, *cuts], [*cuts, int(income * 100)]) if end > start]
        for number, amount in enumerate(amounts):
            rows["transactions"].append(_income(rows, NOW, source.randint(1, 26), amount, source.choice(SOURCES), number))
    # Last month's income must never slip into this month.
    rows["transactions"].append(_income(rows, BEFORE, source.randint(1, 28), Decimal(source.randrange(5000, 400000)) / 100, source.choice(SOURCES), 9))
    return rows, {"spent": spent, "income": income, "budget": budget, "estimate": from_profile, "scenario": scenario}


def _income(rows, month, day, amount, name, number):
    category = {"id": 900 + number, "name": name, "type": "income", "user_id": None}
    return {"id": f"{month}-in-{number}", "user_id": rows["profiles"][0]["id"], "category_id": category["id"], "category": category, "amount": str(amount),
            "transaction_date": f"{month}-{day:02d}", "source": "manual", "description": name}
