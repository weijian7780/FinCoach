"""Put the texts of the two exams (fixtures/record_exam_*.json) into the mouths of made-up students. No network, no AI.

Both exams were written before the code they test had seen any of their texts, and are not edited to fit it.
X and Y in a text are categories of the student, G is a goal; a text is used only for a student whose records make it true.
"""

import random
import re

from made_up_students import TODAY, executor, varied_student

from app.rag.private_names import PrivateNames
from app.rag.record_check import RecordCheck
from app.rag.record_explanations import explain

NOW, BEFORE = ("2026-12", "2026-11"), ("2026-11", "2026-10")
MONTH = {"2026-12": ("December", "Disember", "12月"), "2026-11": ("November", "November", "11月"), "2026-10": ("October", "Oktober", "10月")}


def situation(kind, seed):
    """The records and fields for one kind of question, for one student. Yields one per category for "one category"."""
    months = BEFORE if kind == "finished months" else NOW
    reader = executor(varied_student(seed, months))
    start, end = months[0] + "-01", {"2026-12": "2026-12-31", "2026-11": "2026-11-30"}[months[0]]
    tool, arguments = {"budget": ("get_budget_status", {}), "advice": ("get_budget_status", {}), "goals": ("get_savings_goals", {}),
                       "overview": ("get_financial_overview", {}), "one category": ("get_spending_summary", {}), "spending": ("get_spending_summary", {}),
                       }.get(kind, ("get_period_comparison", {"periods": [months[1] + "-01", start]}))
    result = reader.execute(tool, arguments)
    names = [item["name"] for item in result.get("categories") or []] if kind == "one category" else [None]
    for focus in names:
        shown = result
        if focus:
            shown = {**reader.execute(tool, {"category_name": focus}), "category_filter": focus}
        background = reader.explanation_background(tool, shown)
        known = explain(tool, shown, background, today=TODAY, hidden=PrivateNames(reader.own_category_names()))
        yield months, focus, known, RecordCheck(({"name": tool, "result": shown}, {"name": "background", "result": background}), known.fields,
                                               today=TODAY, about=focus), background


def owners(known):
    """category -> field prefix, for every category that has fields."""
    found = {}
    for field in known.fields:
        if field.name.endswith("_spending") and field.fact.names:
            found[next(iter(field.fact.names))] = field.name[:-len("_spending")]
    return found


def holds(condition, x, known, months):
    value = {field.name: field.fact.value for field in known.fields}
    slugs = owners(known); slug = slugs[x]
    if condition == "X paid more often":
        return value.get(f"{slug}_payments", 0) > value.get(f"{slug}_payments_before", 10**6)
    if condition == "X is the largest":
        return all(value[f"{slug}_spending"] >= value[f"{other}_spending"] for other in slugs.values())
    if condition == "X is not the largest":
        return any(value[f"{slug}_spending"] < value[f"{other}_spending"] for other in slugs.values())
    if condition == "X has no limit":
        return f"{slug}_limit" not in value
    if condition == "X moved the most":
        moved = {name: value.get(f"{s}_more_than_before", 0) + value.get(f"{s}_less_than_before", 0) for name, s in slugs.items()}
        return moved[x] == max(moved.values()) > 0
    raise ValueError(condition)


def fill(text, x, y, known, months, source):
    slugs = owners(known)
    goal = next((next(iter(field.fact.names)) for field in known.fields if field.name == "goal_1_saved"), "")
    which = 2 if re.search(r"[\u4e00-\u9fff]", text) else 1 if re.search(r"\b(anda|bulan|belanja|sudah)\b", text) else 0
    text = text.replace("{{X_", "{{%s_" % slugs.get(x, "none")).replace("{{Y_", "{{%s_" % slugs.get(y, "none"))
    for mark, value in (("[X]", x or ""), ("[Y]", y or ""), ("[G]", goal), ("[NOW]", MONTH[months[0]][which]), ("[BEFORE]", MONTH[months[1]][which])):
        text = text.replace(mark, value + (" 2026" if mark in ("[NOW]", "[BEFORE]") and which < 2 and source.random() < 0.4 else ""))
    return text


def choices(item, focus, known, months, source):
    """The categories X and Y a text can be about for this student: every field it needs exists."""
    fields, slugs = {field.name for field in known.fields}, owners(known)
    needed = re.findall(r"\{\{(\w+)\}\}", item["text"]) + item.get("needs", [])
    if "[X]" not in item["text"] and not any(name.startswith(("X_", "Y_")) for name in needed) and not item.get("when"):
        if all(name in fields for name in needed):  # a text about no category, such as one about a goal
            yield focus, None
        return
    names = [focus] if focus else source.sample(sorted(slugs), len(slugs))
    for x in names:
        for y in source.sample(sorted(slugs), len(slugs)) if "[Y]" in item["text"] or any(name.startswith("Y_") for name in needed) else [None]:
            if x == y or x not in slugs:
                continue
            wanted = [re.sub(r"^Y_", f"{slugs.get(y)}_", re.sub(r"^X_", f"{slugs[x]}_", name)) for name in needed]
            if all(name in fields for name in wanted) and all(holds(condition, x, known, months) for condition in item.get("when", [])):
                yield x, y
