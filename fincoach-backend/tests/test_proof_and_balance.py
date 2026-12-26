"""Version C.2.2: what the AI check holds against a sentence is verified by code, and cash flow is no bank balance.
The cases of fixtures/proof_set_20261226.json were locked before the code. Offline, no AI."""

import json
import re
from pathlib import Path

import pytest
from income_students import BOTH, EST_OVER, EVEN, NOINC, OK, WA, income_student
from made_up_students import TODAY, executor, records, second_student, varied_student
from pretend_ai import CHECK, READ, WRITE, PretendAI, judged, reading
from test_record_relations import _student, _varied

from app.rag import service
from app.rag.kept_text import KeptText
from app.rag.private_names import PrivateNames
from app.rag.record_check import RecordCheck
from app.rag.record_explanations import BALANCE_NOT_RECORDED, code_explanation, explain, facts_and_limits, writer_prompt
from app.rag.text_normalize import quoted_span

SET, OTHER_MONEY, FLOW, DIRECTION = (json.loads((Path(__file__).parent / "fixtures" / f"{name}_20261226.json").read_text(encoding="utf-8")) for name in ("proof_set", "cover_set", "flow_set", "direction_set"))
FOOD = "Food: over its limit, more spent than in November 2026"
MEI = 777004


def _rows(name):
    return records() if name == "first" else second_student() if name == "second" else varied_student(name)


def _ask(monkeypatch, case, complaint=None):
    space = "" if case["lang"] == "zh" else " "
    ai = PretendAI(monkeypatch, {READ: reading(case["tool"], language={"mixed": "ms"}.get(case["lang"], case["lang"])), WRITE: case["opening"] + space + case["sentence"], CHECK: judged()})
    ai.complaint = case["complaint"] if complaint is None else complaint
    content = ai.ask("why is that", rows=_rows(case["student"]))["content"]
    values = dict(re.findall(r"\{\{(\w+)\}\}=(RM[\d,.]*\d)", ai.body(WRITE)["messages"][-1]["content"]))
    return content, lambda text: re.sub(r"\{\{(\w+)\}\}", lambda match: values[match[1]], text), ai


# ---- Complaints are verified ----

@pytest.mark.parametrize("case", SET["complaints"], ids=lambda case: f"{case['expect']}: {case['sentence'][:46]}")
def test_a_complaint_counts_only_when_the_records_do_not_speak_against_it(monkeypatch, case):
    content, fill, ai = _ask(monkeypatch, case)
    disputed = [part.strip(" ,.") for part in re.split(r"\[[^\]]*\]", case["complaint"]["words"]) if len(part.strip(" ,.")) > 3]
    if case["expect"] == "stays":
        assert fill(case["sentence"]) in content
    else:
        assert not any(part in content for part in disputed) and fill(case.get("left", "")) in content
        assert (BALANCE_NOT_RECORDED[{"mixed": "ms"}.get(case["lang"], case["lang"])] in content) == (case["expect"] == "told")
    assert ai.jobs() == [READ, WRITE, CHECK]  # one check, as before


@pytest.mark.parametrize("sentence, words, why, fact, says, objection", [
    ("Food rose by {{food_more_than_before}}, sadly.", "Food rose", "opposite", "Food: over its limit, more spent than in November 2026", "more spent than in November 2026", "the fact says the same"),
    ("Food rose by {{food_more_than_before}} and stays inside its limit.", "stays inside its limit", "opposite", "Food: over its limit, more spent than in November 2026", "over its limit", None),
    ("Food rose by {{food_more_than_before}} and stays inside its limit.", "stays inside its limit", "opposite", "Food: over its limit, more spent than in November 2026", "", None),
    ("Food rose by {{food_more_than_before}} within the plan, I guess.", "within the plan", "opposite", "Food: over its limit, more spent than in November 2026", "", None),  # the fact is not quoted: only a figure in the words counts
    ("Rent is up by {{food_more_than_before}}.", "Rent is up", "opposite", "Rent: no limit set, as much spent as in November 2026", "as much spent as", None),
    ("You paid for Food more often: {{food_payments}} times now, my friend.", "You paid for Food more often", "opposite", "Food: paid more often than in November 2026", "paid more often than", "the fact says the same"),
    ("You paid {{food_payments}} times for Food, more often than before.", "more often than before", "opposite", "Food: paid more often than in November 2026", "paid more often than", None),  # no figure beside the words: the check decides
    ("You paid {{food_payments}} times for Food, less often than before.", "less often than before", "opposite", "Food: paid less often than in November 2026", "paid less often than", None),
    ("Food took a lot, maybe because of a party.", "because of a party", "invented", "", "", "a careful guess"), ("Perhaps, because of a party, Food took a lot.", "because of a party", "invented", "", "", "a careful guess"),
    ("Food took a lot because of a party, so maybe rest a little.", "because of a party", "invented", "", "", None), ("Maybe you are broke.", "you are broke", "balance", "", "", "a careful guess"),
    ("Sadly, {{total_spending_more_than_before}} more than in November.", "[x] more than in November", "opposite", FOOD, "more spent than in November 2026", None),  # everything together, not Food
    ("Sadly, Food rose by {{food_more_than_before}} since November.", "Food rose by [x] since November", "opposite", FOOD, "over its limit", None),  # the quoted part of the fact is about the limit
    ("November's {{food_spending_before}} is {{food_more_than_before}} less than December's {{food_spending}}.", "is [x] less than December's", "opposite", FOOD, "more spent than in November 2026", None),  # code asks whose amounts these are
    ("In November Food rose by {{food_more_than_before}}, sadly.", "In November Food rose by [x]", "opposite", FOOD, "more spent than in November 2026", None),  # it rose in December
    ("Maybe you like Food a lot, you had a party.", "you had a party", "invented", "", "", None),  # a guess of its own, before a statement of its own
    ("Food is calm, all in all {{total_spending_more_than_before}} more than in November.", "Food is calm, all in all", "opposite", FOOD, "more spent than in November 2026", None),  # the figure is not about Food
    ("Food is {{food_over_limit}} over its limit and rose by {{food_more_than_before}} sadly.", "Food is [x] over its limit and rose by [y] sadly", "opposite", "Food: within its limit, more spent than in November 2026", "", None),  # one figure says the opposite
    ("Food rose by {{food_more_than_before}} and stays inside its limit.", "Food rose by [x] and stays inside its limit", "opposite", FOOD, "over its limit", None),  # the fact is quoted for its limit, not for the rise
    ("The {{monthly_budget}} budget of yours is cash in your pocket.", "cash in your pocket", "balance", "", "", None), ("你的预算{{monthly_budget}}是你口袋里的现金。", "口袋里的现金", "balance", "", "", None),
    ("Maybe {{food_spending}} went to your savings.", "went to your savings", "label", "", "", None),
    ("You are {{over_budget}} over your {{monthly_budget}} budget.", "over your", "opposite", "All spending: within its budget", "", "recognised"), ("You are {{over_budget}} over your {{monthly_budget}} budget.", "over your", "deed", "", "", None),
])
def test_what_speaks_against_a_complaint(sentence, words, why, fact, says, objection):
    _, check = _student(records(), "get_financial_overview")
    check.examine(sentence, frozenset(), False)
    assert check.objection(sentence, why, words, fact, says) == objection


ROSE, INCOME_OVER, INCOME_LEFT = "All spending: over its budget, more spent than in November 2026", "More was spent than the recorded income of December 2026", "Less was spent than the recorded income of December 2026"


@pytest.mark.parametrize("scenario, sentence, fact, says", [
    (None, "Last month was {{total_spending_more_than_before}} more expensive.", ROSE, "more spent than in November 2026"), (None, "Last month was {{total_spending_more_than_before}} more.", ROSE, "more spent than in November 2026"),
    (None, "Spending fell, {{total_spending_more_than_before}} in all.", ROSE, "more spent than in November 2026"), (None, "You went for Food less often, only {{food_payments}} times.", "Food: paid more often than in November 2026", "paid more often than"),
    (None, "Food visits dropped to {{food_payments}}.", "Food: paid more often than in November 2026", "paid more often than"), (None, "The budget leaves {{over_budget}} more than you need.", ROSE, "over its budget"),
    (OK, "Your cash flow is minus {{income_left}}.", INCOME_LEFT, "Less was spent than"), (OK, "You're {{income_left}} down this month.", INCOME_LEFT, "Less was spent than"), (WA, "You earned enough, {{spent_above_income}} over.", INCOME_OVER, "More was spent than"),
    (WA, "This month's cash flow is plus {{spent_above_income}}.", INCOME_OVER, "More was spent than"), (WA, "Bulan ini anda untung {{spent_above_income}}.", INCOME_OVER, "More was spent than"),
])
def test_a_right_complaint_about_a_turned_around_sentence_stands(scenario, sentence, fact, says):
    """Code does not know these words. The amount itself is the one the fact speaks of, but the sentence says the opposite."""
    check = _read_other_money({"scenario": scenario, "text": "Hello."})[1] if scenario else _student(records(), "get_financial_overview")[1]
    assert check.problem(sentence) is None  # code lets it through, so the check by meaning is the only one that can stop it
    for words in (sentence, check.labelled(sentence), sentence.split(",")[0]):
        for quoted in (says, ""):
            assert check.objection(sentence, "opposite", words, fact, quoted) is None


@pytest.mark.parametrize("sentence, words, fact, says", [
    ("Your budget is {{over_budget}} over, sadly.", "Your budget is [x] over", ROSE, "over its budget"), ("Sadly, you're {{over_budget}} past your budget.", "[x] past your budget", ROSE, "over its budget"),
    ("Spending did climb by {{total_spending_more_than_before}} since November.", "did climb by [x] since November", ROSE, "more spent than in November 2026"), ("Food is {{food_over_limit}} over, dear.", "[x] over", FOOD, "over its limit"),
])
def test_a_wrong_complaint_about_plain_words_does_not(sentence, words, fact, says):
    _, check = _student(records(), "get_financial_overview")
    check.examine(sentence, frozenset(), False)
    assert check.objection(sentence, "opposite", words, fact, says) == "the fact says the same"


def test_what_is_still_in_the_budget_is_plain_as_well():
    _, check = _read_other_money({"scenario": WA, "text": "Hello."})
    for sentence, words in (("There's still {{left_in_budget}} available, my friend.", "still [x] available"), ("You're {{left_in_budget}} inside your budget, my friend.", "[x] inside your budget"), ("{{left_in_budget}} of your budget isn't spent yet, my friend.", "[x] of your budget isn't spent yet")):
        assert check.problem(sentence) is None and check.objection(sentence, "opposite", words, "All spending: within its budget", "within its budget") == "the fact says the same"


def test_an_error_in_the_verification_is_never_a_chat_error(monkeypatch):
    case = {"student": MEI, "tool": "get_financial_overview", "lang": "en", "opening": "You spent {{total_spending}} so far.", "sentence": "You are broke."}
    monkeypatch.setattr(RecordCheck, "objection", lambda *_, **__: 1 / 0)
    content, _, ai = _ask(monkeypatch, case, {"words": "broke", "why": "balance", "decision": "misleading"})
    assert "broke" not in content and "RM1,071.93" in content and ai.jobs() == [READ, WRITE, CHECK]  # the figures, without the AI's words


def test_a_private_name_in_a_complaint_is_understood(monkeypatch):
    case = {"student": "second", "tool": "get_spending_summary", "lang": "en", "opening": "You spent {{total_spending}} so far.", "sentence": "CATEGORY_A rose by {{category_a_more_than_before}} since November."}
    content, _, ai = _ask(monkeypatch, case, {"words": "CATEGORY_A rose by", "why": "opposite", "fact": "^CATEGORY_A:", "fact_says": "more spent than in November 2026", "decision": "contradicted"})
    assert "Boba Runs rose by RM74.40 since November." in content and "Boba" not in "".join(body for _, _, body in ai.requests)


def test_a_private_name_in_the_wrong_words_does_not_cost_the_whole_sentence(monkeypatch):
    case = {"student": "second", "tool": "get_spending_summary", "lang": "en", "opening": "You spent {{total_spending}} so far.", "sentence": "Food took {{food_spending}}, but CATEGORY_A is your best friend."}
    content, fill, _ = _ask(monkeypatch, case, {"words": "CATEGORY_A is your best friend", "why": "invented", "decision": "misleading"})
    assert fill("Food took {{food_spending}}.") in content and "best friend" not in content


@pytest.mark.parametrize("words, text, said", [
    ("11月完全没有", "Education：11 月完全没有。", "11 月完全没有"), ("完全没有，单", "11 月完全没有，单这一项", "完全没有，单"), ("Food 花了", "Food花了 RM1", "Food花了"), ("月完", "11 月未完", None), ("ood", "Food", None),
])
def test_a_chinese_quote_is_found_however_it_is_spaced(words, text, said):
    span = quoted_span(words, text)
    assert (text[slice(*span)] if span else None) == said


# ---- Whole statements only ----

@pytest.mark.parametrize("sentence, words, left", [
    ("You're on track: you've spent {{total_spending}} and Food took {{food_spending}}.", ("You're on track",), "You've spent {{total_spending}} and Food took {{food_spending}}."),
    ("Prices rose — and Food took {{food_spending}}.", ("Prices rose",), "Food took {{food_spending}}."), ("Prices rose, but Food took {{food_spending}}.", ("Prices rose",), "Food took {{food_spending}}."),
    ("Prices rose, Food took {{food_spending}}.", ("Prices rose",), None), ("Prices rose — which is why Food took {{food_spending}}.", ("Prices rose",), None), ("You had a party: {{food_spending}}.", ("You had a party",), None),
    ("Prices rose — with {{food_spending}} on Food.", ("Prices rose",), None), ("Prices rose: more for everyone.", ("Prices rose",), None), ("Prices rose: Rent took {{food_spending}}.", ("Prices rose",), None),
    ("Food took {{food_spending}}, your birthday was fun, and Rent took {{rent_spending}}.", ("your birthday was fun",), "Food took {{food_spending}}. Rent took {{rent_spending}}."),
    ("Food rose by [how much more was spent on Food than in November 2026] here.", ("nothing like it",), None), ("物价涨了：Food 花了{{food_spending}}。", ("物价涨了",), "Food 花了{{food_spending}}。"),
    ("Food took {{food_spending}}, prices rose, and your birthday was fun.", ("prices rose", "your birthday was fun"), "Food took {{food_spending}}."),
    ("Food took {{food_spending}}, prices rose, and Rent took {{rent_spending}} of fun.", ("prices rose", "of fun"), "Food took {{food_spending}}."),  # both wrong parts go
    ("Food took {{food_spending}} (mostly snacks, and prices rose).", ("prices rose",), "Food took {{food_spending}}."),  # no half bracket
    ("Prices rose: {{food_spending}} on Food.", ("Prices rose",), None), ("Prices rose: your spending has a pattern.", ("Prices rose",), None),  # no statement, and nothing recorded
])
def test_only_whole_statements_stay_on_either_side_of_wrong_words(sentence, words, left):
    _, check = _student(records(), "get_financial_overview")
    check.examine(sentence, frozenset(), False)
    assert check.without_words(sentence, *words) == left


def test_a_label_in_the_quote_does_not_cost_the_whole_sentence():
    _, check = _student(records(), "get_financial_overview")
    sentence = "Food took {{food_spending}}, and Rent rose by {{food_more_than_before}} for your landlord."
    check.examine(sentence, frozenset(), False)
    assert check.without_words(sentence, "Rent rose by [how much more was spent on Food than in November 2026] for your landlord") == "Food took {{food_spending}}."


def test_the_right_end_of_the_first_sentence_still_opens_the_answer():
    whole = KeptText.read("You are broke: {{total_spending}} went out. Food took {{food_spending}}.")
    assert whole.without([1], "judged", {1: "{{total_spending}} went out."}).keeps_the_opening_of(whole)
    assert not whole.without([1], "judged").keeps_the_opening_of(whole)


# ---- Cash flow is no bank balance ----

@pytest.mark.parametrize("item", SET["sentences"], ids=lambda item: item["text"][:46])
def test_what_is_true_about_money_nobody_recorded_stays(item):
    for seed in range(4):
        rows, _ = income_student(seed, item["scenario"]); reader = executor(rows); result = reader.execute("get_financial_overview", {}); background = reader.explanation_background("get_financial_overview", result)
        known = explain("get_financial_overview", result, background, today=TODAY, hidden=PrivateNames(reader.own_category_names()))
        goal = next(field for field in known.fields if field.name.endswith("_to_go"))
        text = item["text"].replace("[G]", next(iter(goal.fact.names))).replace("goal_1_to_go", goal.name)
        assert not KeptText.read(text).checked(RecordCheck(({"name": "x", "result": result}, {"name": "background", "result": background}), known.fields, today=TODAY).examine).removed


@pytest.mark.parametrize("scenario", [WA, BOTH, EVEN, NOINC, EST_OVER, OK])
def test_both_ai_steps_hear_that_the_real_balance_is_not_recorded(scenario):
    rows, _ = income_student(3, scenario); reader = executor(rows); result = reader.execute("get_financial_overview", {})
    known = explain("get_financial_overview", result, reader.explanation_background("get_financial_overview", result), today=TODAY)
    facts, limits = facts_and_limits(known.truths)
    assert "nor how much money the user really has: no bank balance, cash or other savings" in limits and not any(line.startswith("The records hold") for line in facts)
    prompt = writer_prompt(known, "how much can I still spend", "en")
    assert "More spent than came in never means that no money is left" in prompt and "the money the student really has, which is not recorded" in prompt
    said = " ".join([*known.facts, *known.relations, *facts])
    assert not re.search(r"no money (?:is )?left|nothing (?:is )?left to spend|money that is there", said) and ("not recorded" in said or "it is not known whether the spending is covered" in said) == (scenario != OK)


@pytest.mark.parametrize("language, words", [("en", "Savings or other money you may have are not in these records."), ("ms", "Simpanan atau wang lain yang mungkin anda ada tiada dalam rekod ini."), ("zh", "你可能有的存款或其他钱不在这些记录里。")])
def test_without_the_ai_the_two_are_kept_apart_as_well(language, words):
    for scenario, told in ((WA, True), (EST_OVER, True), (OK, False)):
        rows, _ = income_student(4, scenario); reader = executor(rows); result = reader.execute("get_financial_overview", {})
        known = explain("get_financial_overview", result, reader.explanation_background("get_financial_overview", result), today=TODAY)
        assert (words in code_explanation(known, language)) == told
    assert not re.search(r"nothing left to add|没有剩余的钱|tiada baki untuk", code_explanation(_student(records(), "get_savings_goals")[0], language))


@pytest.mark.parametrize("scenario, told", [(WA, True), (BOTH, True), (EST_OVER, True), (OK, False), (EVEN, False), (NOINC, False)])
def test_the_figures_beside_an_answer_say_it_too(scenario, told):
    line = service._income_line(executor(income_student(5, scenario)[0]).execute("get_financial_overview", {})["income"])
    assert line.endswith("Savings or other money you may have are not recorded here.") == told


# ---- Other money may pay for what is over: the sentences of fixtures/cover_set_20261226.json were locked before the code ----

def _read_other_money(item):
    rows, _ = income_student(7, item["scenario"]); reader = executor(rows); result = reader.execute("get_financial_overview", {}); background = reader.explanation_background("get_financial_overview", result)
    known = explain("get_financial_overview", result, background, today=TODAY)
    check = RecordCheck(({"name": "x", "result": result}, {"name": "background", "result": background}), known.fields, today=TODAY)
    return KeptText.read(item["text"]).checked(check.examine), check


@pytest.mark.parametrize("item", [*OTHER_MONEY["right"], *({"scenario": WA, "text": text} for text in (
    "Money from earlier months would have to pay for the {{spent_above_income}}.", "Your savings took care of the {{spent_above_income}}, or so it seems.", "你可能用存款付了这{{spent_above_income}}。",
    "Your income wasn't enough by {{spent_above_income}}.", "Spending ran {{spent_above_income}} ahead of your income.", "This {{spent_above_income}} can't be covered by this month's income."))], ids=lambda item: f"{item['scenario'][:9]}: {item['text'][:60]}")
def test_other_money_beside_what_is_over_is_no_mistake(item):
    kept, check = _read_other_money(item)
    assert not kept.removed and (not check.doubts or re.search("behind it|An unrecorded income", item["text"]))  # these two stay a question for the AI check


@pytest.mark.parametrize("item", [*OTHER_MONEY["wrong"], *({"scenario": WA, "text": text} for text in (
    "这{{spent_above_income}}可以用在付房租上。", "{{spent_above_income}} came from your wages this month.", "这{{spent_above_income}}是用工资付的。", "Put the {{spent_above_income}} into savings.",
    "你付了{{spent_above_income}}。", "这{{spent_above_income}}靠近你的目标。", "Your pay covered the {{spent_above_income}}."))], ids=lambda item: item["text"][:60])
def test_what_is_over_is_still_no_money_that_is_there(item):
    kept, check = _read_other_money(item)
    assert kept.removed or check.doubts or "can still cover" in item["text"]  # that one goes to the AI check without a question, as before


# ---- Income against spending, whichever is named first: the sentences of fixtures/flow_set_20261226.json were locked before the code ----

@pytest.mark.parametrize("item", FLOW["right"], ids=lambda item: item["text"][:60])
def test_income_and_spending_are_compared_in_the_right_direction(item):
    kept, check = _read_other_money(item)
    assert not kept.removed and not check.doubts


@pytest.mark.parametrize("item", FLOW["wrong"], ids=lambda item: item["text"][:60])
def test_a_turned_around_comparison_of_income_and_spending_is_refused(item):
    assert _read_other_money(item)[0].removed


@pytest.mark.parametrize("scenario, sentence, result", [
    (OK, "You earned more than you spent, by {{income_left}}.", "fine"), (WA, "You earned more than you spent, by {{spent_above_income}}.", "refused"), (OK, "More went out than came in, {{income_left}} to be exact.", "asked"),
    (OK, "Even though your income is lower than last month, you spent {{income_left}} less than you earned.", "fine"), (OK, "Even though your income is lower than last month you spent {{income_left}} less than you earned.", "fine"),
    (OK, "That is {{income_left}} more than the {{total_spending}} so far.", "fine"), (OK, "That is {{income_left}} less than the {{income}} so far.", "fine"),  # the amounts stand for income and spending
    (OK, "Over the past weeks you earned {{income_left}} more than you spent.", "fine"), (WA, "Your income was {{income}}, and {{spent_above_income}} on top of that was spent.", "fine"), (WA, "That's {{spent_above_income}} you spent that this month's income can't explain.", "fine"),
    (WA, "Next month, try to spend {{spent_above_income}} less than you earn.", "fine"), (WA, "Your income doesn't come out {{spent_above_income}} above your spending.", "fine"),  # a denial is not read the other way round
    (WA, "All {{income}} of this month's income has been used.", "fine"), (OK, "All {{income}} of this month's income has been used.", "refused"), (EVEN, "The whole {{income}} is used up.", "fine"),
    (WA, "Anda dah lebih belanja {{spent_above_income}}.", "fine"), (WA, "This month's cash flow is minus {{spent_above_income}}.", "fine"), (WA, "This month's cash flow is plus {{spent_above_income}}.", "asked"), (WA, "这个月的现金流是负{{spent_above_income}}。", "fine"),
    (WA, "Your income is {{left_in_budget}} more than your spending.", "refused"),  # what is left of the budget is no difference to the income
])
def test_other_words_for_income_and_spending(scenario, sentence, result):
    kept, check = _read_other_money({"scenario": scenario, "text": sentence})
    assert ("refused" if kept.removed else "asked" if check.doubts else "fine") == result


# ---- The same for a budget, a limit, a goal and two months: the sentences of fixtures/direction_set_20261226.json were locked before the code ----

ENDS = {"W": "_left_in_limit", "O": "_over_limit", "U": "_more_than_before", "D": "_less_than_before"}


def _filled(text, known):
    """The sentence about this student: [W] a category within its limit, [O] over it, [U] one that rose, [D] one that fell; None when it does not fit."""
    fields = {field.name: field.fact for field in known.fields if field.fact}
    for letter, end in ENDS.items():
        name = next((name for name, fact in fields.items() if name.endswith(end) and len(fact.names) == 1), None)
        if name:
            text = text.replace(f"[{letter}]", next(iter(fields[name].names))).replace("{{" + letter + "_", "{{" + name[:-len(end)] + "_")
    if "goal_1_to_go" in fields:
        text = text.replace("[G]", next(iter(fields["goal_1_to_go"].names)))
    return text if not re.search(r"\[[A-Z]\]", text) and all(name in fields for name in re.findall(r"\{\{(\w+)\}\}", text)) else None


def _finished_months(seed):
    return _student(varied_student(seed, months=("2026-11", "2026-10")), "get_period_comparison", {"periods": ["2026-10-01", "2026-11-01"]})


def _directions(sort):
    """Every sentence with the first two students it fits; about October and November too, where a fall is told."""
    earlier = {"November": "October", "December": "November", "Disember": "November", "11月": "10月", "12月": "11月"}
    students = [(lambda seed=seed: _varied(seed, "get_financial_overview"), False) for seed in range(830000, 830012)] + [(lambda seed=seed: _finished_months(seed), True) for seed in range(830000, 830008)]
    for item in DIRECTION[sort]:
        found = 0
        for student, shifted in students:
            text = item if not shifted else re.sub("|".join(earlier), lambda month: earlier[month[0]], item) if "than_before" in item and not re.search(r"\bnow\b|(?:this|last) month", item, re.IGNORECASE) else None
            filled = text and _filled(text, student()[0])
            if filled and found < 2:
                found += 1
                yield pytest.param(student, filled, id=f"{item[:60]} {found}")


@pytest.mark.parametrize("student, sentence", list(_directions("right")))
def test_the_larger_side_may_be_named_first_or_last(student, sentence):
    _, check = student()
    check.doubts.clear()
    assert check.problem(sentence) is None and not check.doubts


@pytest.mark.parametrize("student, sentence", list(_directions("wrong")))
def test_two_sides_that_are_turned_around_are_noticed(student, sentence):
    _, check = student()
    check.doubts.clear()
    assert check.problem(sentence) or "goal_1" in sentence and check.doubts  # beyond a goal's target: asked about


@pytest.mark.parametrize("sentence, result", [
    ("Your income is {{food_more_than_before}} more in December than in November.", "asked"), ("Your savings are {{food_more_than_before}} higher than in November.", "asked"),  # the amount is a rise of spending
    ("Food cost {{food_more_than_before}} more than in November.", "fine"), ("Food was {{food_more_than_before}} dearer than Rent in November.", "fine"), ("November's {{food_spending_before}} on Food is {{food_more_than_before}} less than December's {{food_spending}}.", "fine"),
    ("November's {{food_spending_before}} on Food is {{food_more_than_before}} more than December's {{food_spending}}.", "refused"), ("Food went up {{food_change_percent}} from November.", "fine"), ("You're {{food_over_limit}} over what your spending limit for Food allows.", "fine"),
    ("November's Food spending was {{food_change_percent}} lower than December's.", "refused"),  # 72% more now is not 72% less then
    ("The Food limit is {{food_over_limit}} lower than what you had spent.", "fine"), ("You spent more than in November, {{food_more_than_before}} of it on Food.", "fine"),
])
def test_only_the_two_sides_of_a_difference_are_weighed(sentence, result):
    _, check = _student(records(), "get_financial_overview")
    problem = check.problem(sentence)
    assert ("refused" if problem else "asked" if check.doubts else "fine") == result


def test_the_comparison_before_does_not_decide_about_the_next_amount():
    rows = records({"2026-12": {"Food": [(3, 60)], "Rent": [(1, 40)]}, "2026-11": {"Food": [(3, 20)], "Rent": [(1, 90)]}}, limits={})
    _, check = _student(rows, "get_financial_overview")
    assert check.problem("Rent cost less than in November, {{food_more_than_before}} more went to Food.") is None and not check.doubts


@pytest.mark.parametrize("sentence, problem", [
    ("You overspent by {{left_in_budget}} that came from your savings.", "wrong_meaning"),  # only what is over is paid by other money
    ("{{total_spending}} had already gone out by today.", None), ("RM{{monthly_budget}} had bulanan anda.", None), ("Had bulanan anda {{total_spending}}.", "wrong_meaning"),  # "had": an English verb, and the Malay limit
])
def test_words_around_other_amounts_mean_what_they_did(sentence, problem):
    _, check = _read_other_money({"scenario": WA, "text": "Hello."})
    assert check.problem(sentence) == problem and not check.doubts


def test_only_one_sentence_says_that_the_balance_is_unknown(monkeypatch):
    case = {"student": MEI, "tool": "get_financial_overview", "lang": "en", "opening": "You spent {{total_spending}} so far.", "sentence": "You are broke. You are broke for sure."}
    ai = PretendAI(monkeypatch, {READ: reading(case["tool"]), WRITE: case["opening"] + " " + case["sentence"], CHECK: judged(wrong={2: {"words": "broke", "why": "balance"}, 3: {"words": "broke for sure", "why": "balance"}})})
    content = ai.ask("why is that", rows=_rows(MEI))["content"]
    assert content.count(BALANCE_NOT_RECORDED["en"]) == 1 and "broke" not in content
