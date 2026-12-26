"""How two amounts relate is worked out for any student, never assumed: more, less, enough, order, what is still
possible, and the same figure written in different ways. Offline, no AI."""

import re
from decimal import Decimal

import pytest
from made_up_students import TODAY, executor, records, second_student, varied_student

from app.rag.private_names import PrivateNames
from app.rag.record_check import RecordCheck
from app.rag.record_explanations import explain, known_from_records
from app.rag.record_facts import COUNT, DOWN, EQUAL, GREATER, LEFT, LESS, LIMIT, OVER, SPENT, UP, Fact, called, operator_of, relate
from app.rag.text_normalize import plain_figures_text

SEEDS = range(60)
_KNOWN = {}


def _student(rows, tool="get_spending_summary", arguments=None):
    reader = executor(rows)
    result = reader.execute(tool, arguments or {})
    background = reader.explanation_background(tool, result)
    own = [row["name"] for row in rows["categories"] if row["user_id"]]
    known = explain(tool, result, background, hidden=PrivateNames(own), today=TODAY)
    given = ({"name": tool, "result": result}, {"name": "background", "result": background})
    return known, RecordCheck(given, known.fields, today=TODAY)


def _varied(seed, tool="get_budget_status"):
    if (seed, tool) not in _KNOWN:
        _KNOWN[seed, tool] = _student(varied_student(seed), tool)
    return _KNOWN[seed, tool]


# ---- One way of writing for figures, months and names ----

@pytest.mark.parametrize("month", ["11月", "11 月", "十一月", "１１月", "11\u3000月"])
def test_a_month_is_the_same_month_however_it_is_written(month):
    _, check = _student(records())
    assert check.problem(f"{month}你在 Food 花了RM205.00。") is None
    assert check.problem(f"{month}你在 Food 花了RM353.20。") == "wrong_month"  # that is December's
    assert plain_figures_text(f"{month}，3 笔") == "11月，3笔"


@pytest.mark.parametrize("december", ["December", "Disember", "Dec 2026", "十二月", "12月", "this month", "bulan ini", "这个月"])
def test_month_names_are_read_in_three_languages(december):
    _, check = _student(records())
    assert check.problem(f"Food {december}: RM353.20") is None
    assert (check.problem(f"Food {december}: RM205.00") or check.doubts) and check.problem(f"Food {december}: RM205.05") == "unknown_amount"


@pytest.mark.parametrize("limit", ["RM300", "RM 300", "RM300.00", "RM 300.00", "ＲＭ３００", "300 ringgit", "300令吉"])
def test_an_amount_is_the_same_however_it_is_written(limit):
    _, check = _student(records())
    assert check.problem(f"The Food limit is {limit}.") is None and check.problem(f"The Transport limit is {limit}.") == "wrong_category"


@pytest.mark.parametrize("name, aliases", [("Food", {}), ("food", {}), ("Makanan", {}), ("餐饮", {}), ("Makan", {"makan": "Food"}), ("吃饭", {"吃饭": "Food"}), ("Nasi lemak", {"nasi lemak": "Food"})])
def test_a_category_is_known_by_its_own_name_its_translation_and_the_users_word(name, aliases):
    rows = records()
    reader = executor(rows)
    result = reader.execute("get_budget_status", {})
    check = RecordCheck(({"name": "get_budget_status", "result": result},), today=TODAY, aliases=aliases)
    assert check.problem(f"{name}: RM353.20") is None and check.problem(f"{name}: RM166.50") == "wrong_category"


def test_makan_is_food_unless_it_is_what_another_category_does():
    _, check = _student(records())
    assert check.problem("Makan: RM353.20 setakat ini.") is None and check.problem("Makan: RM166.50 setakat ini.") == "wrong_category"
    assert check.problem("Rent makan RM350.00 bulan ini.") is None and check.problem("Rent makan RM166.50 bulan ini.") == "wrong_category"


def test_a_place_in_the_order_is_no_number_of_payments():
    _, check = _student(records())
    assert check.problem("Transport is 4 of 6 categories.") is None and check.problem("Transport has 7 payments.") is None
    assert check.problem("Transport is 3 of 6 categories.") == "wrong_rank" and check.problem("Transport has 9 payments.") == "unknown_count"


# ---- Any two amounts ----

def test_a_relation_names_both_fields_the_operator_and_the_difference():
    spent, limit = Fact(SPENT, Decimal("353.20"), frozenset({"Food"})), Fact(LIMIT, Decimal("300"), frozenset({"Food"}))
    assert relate("food_spending", spent, "food_limit", limit).as_dict() == {
        "left_field": "food_spending", "operator": "greater_than", "right_field": "food_limit", "difference": 53.2}
    assert relate("a", limit, "b", spent).operator == LESS and relate("a", limit, "b", limit).operator == EQUAL
    assert relate("a", spent, "b", Fact(COUNT, Decimal(3), unit=COUNT)) is None  # RM353.20 is not more than 3 payments


MORE = ("{{%s}} is more than {{%s}}.", "{{%s}} is above {{%s}}.", "{{%s}} exceeds {{%s}}.", "{{%s}} is higher than {{%s}}.", "Remember that {{%s}} is larger than {{%s}}.", "{{%s}} lebih tinggi daripada {{%s}}.",
        "{{%s}} melebihi {{%s}}.", "{{%s}} lebih besar daripada {{%s}}.", "{{%s}} sudah lebih banyak daripada {{%s}}.", "{{%s}} 高于 {{%s}}。", "{{%s}} 超过了 {{%s}}。", "{{%s}} 比 {{%s}} 多。", "{{%s}} 大于 {{%s}}。")
FEWER = ("{{%s}} is less than {{%s}}.", "{{%s}} is below {{%s}}.", "{{%s}} is lower than {{%s}}.", "{{%s}} is smaller than {{%s}}.", "{{%s}} kurang daripada {{%s}}.", "{{%s}} lebih rendah daripada {{%s}}.",
         "{{%s}} di bawah {{%s}}.", "{{%s}} lebih kecil daripada {{%s}}.", "{{%s}} 低于 {{%s}}。", "{{%s}} 少于 {{%s}}。", "{{%s}} 比 {{%s}} 少。", "{{%s}} 不到 {{%s}}。")


@pytest.mark.parametrize("seed", SEEDS)
def test_any_two_amounts_of_any_student_are_compared_the_right_way_round(seed):
    known, check = _varied(seed)
    amounts = [field for field in known.fields if field.fact.unit == "RM" and field.fact.kind in (SPENT, LIMIT)]
    checked = 0
    for left, right in zip(amounts, amounts[1:] + amounts[:1]):
        found = operator_of(left.fact.value, right.fact.value)
        for way, operator in ((MORE, GREATER), (FEWER, LESS)):
            for sentence in way if found != EQUAL else ():
                text = sentence % (left.name, right.name)
                assert (check.problem(text) is None) is (found == operator), (text, left.value, right.value)
                checked += 1
    assert checked or len(amounts) < 2


@pytest.mark.parametrize("seed", SEEDS)
def test_every_relation_the_ai_is_told_was_worked_out_from_two_fields(seed):
    for tool in ("get_budget_status", "get_savings_goals"):
        known, _ = _varied(seed, tool)
        fields = {field.name: field.fact.value for field in known.fields}
        assert known.compared or tool == "get_savings_goals"
        for relation in known.compared:
            left, right = fields[relation.left], fields[relation.right]
            assert relation.as_dict() == {"left_field": relation.left, "operator": operator_of(left, right), "right_field": relation.right, "difference": float(left - right)}
        if tool == "get_budget_status":
            pairs = {(relation.left, relation.right) for relation in known.compared}
            for name in fields:  # every category with a limit, an earlier month or a budget is compared with it
                spent = name.removesuffix("_limit") + "_spending"
                assert not (name.endswith("_limit") and "_left_in" not in name and "_over" not in name and spent in fields) or (spent, name) in pairs, name
                assert not (name.endswith(("_spending_before", "_payments_before")) and name.removesuffix("_before") in fields) or (name.removesuffix("_before"), name) in pairs, name


@pytest.mark.parametrize("seed", SEEDS)
def test_the_order_of_the_categories_is_worked_out_for_any_student(seed):
    known, check = _varied(seed)
    shown = {name: known.hidden.token(name) if known.hidden.knows(name) else name for name in check.ranked}
    for number, name in enumerate(check.ranked, 1):
        for said in range(1, len(check.ranked) + 1):
            if len(check.ranked) > 1:
                text = f"{name} is number {said} of {len(check.ranked)} categories."
                assert (check.problem(text) is None) is (said == number), text
        assert (check.problem(f"{name} is your biggest cost.") is None) is (number == 1 or len(check.ranked) < 2)
    order = next((line for line in known.truths if line.startswith("Categories, largest first")), "")
    assert not order or order.endswith(": " + ", ".join(shown[name] for name in check.ranked))


@pytest.mark.parametrize("seed", SEEDS)
def test_whether_a_limit_is_passed_kept_or_missing_is_read_from_the_records(seed):
    known, check = _varied(seed)
    kinds = {(fact.kind, name) for fact in check.facts for name in fact.names}
    for name in check.ranked:
        limited, over = (LIMIT, name) in kinds, (OVER, name) in kinds
        assert (check.problem(f"There is no limit set for {name}.") is None) is not limited
        if limited:
            assert (check.problem(f"{name} is over its limit.") is None) is over and (check.problem(f"{name} is within its limit.") is None) is not over
            # A limit of a running month that is passed cannot be kept any more; one that is not can.
            assert (check.problem(f"Try to keep {name} within its limit this month.") == "no_longer_possible") is over
            assert check.problem(f"Try to keep {name} within its limit next month.") is None


@pytest.mark.parametrize("seed", SEEDS)
def test_what_rose_and_what_fell_is_worked_out(seed):
    known, check = _varied(seed)
    for field in known.fields:
        if field.fact.kind in (UP, DOWN) and field.fact.unit == "RM" and field.fact.names:
            name, up = next(iter(field.fact.names)), field.fact.kind == UP
            assert (check.problem(f"{name} rose compared with November.") is None) is up and (check.problem(f"{name} fell compared with November.") is None) is not up
            assert (check.problem(f"{name} rose by {{{{{field.name}}}}}.") is None) is up and (check.problem(f"{name} 减少了{{{{{field.name}}}}}。") is None) is not up


@pytest.mark.parametrize("budget, claims", [("1100", False), ("2000", True)])
def test_the_whole_budget_is_read_like_a_limit(budget, claims):
    _, check = _student(records(limit=budget), "get_budget_status")
    for text in ("You are within your {{monthly_budget}} budget.", "Your spending is still under your {{monthly_budget}} budget.", "You are still inside your budget."):
        assert (check.problem(text) is None) is claims, text
    assert (check.problem("You are over your {{monthly_budget}} budget.") is None) is not claims
    assert check.problem("There is some way to go before you hit {{monthly_budget}}.") is None
    for text in ("You haven't set a budget.", "There is no monthly budget yet.", "Anda belum tetapkan bajet.", "你还没有设定预算。"):
        assert check.problem(text) == "wrong_status", text
        assert _student(records(limit=None, limits={}), "get_budget_status")[1].problem(text) is None, text


# ---- Money that is really free to save ----

def _goals(**student):
    return _student(records(**student), "get_savings_goals")


def test_what_is_left_is_weighed_against_the_bills_and_the_goal():
    bills = [("Rent", 350, "2026-12-30T01:00:00+00:00"), ("Phone bill", 45.5, "2026-12-28T01:00:00+00:00"), ("Old bill", 80, "2026-12-20T01:00:00+00:00"),
             ("January rent", 350, "2027-01-02T01:00:00+00:00"), ("Submit essay", None, "2026-12-29T01:00:00+00:00")]
    known, check = _goals(allowance="1800", reminders=bills)
    values = {field.name: field.value for field in known.fields}
    assert values["income_left"] == "RM548.00" and values["bills_due"] == "RM395.50"  # only what is still due this month
    assert values["free_after_bills"] == "RM152.50" and values["goal_1_needed_per_month"] == "RM316.67"
    assert [relation.as_dict() for relation in known.compared] == [
        {"left_field": "income_left", "operator": "greater_than", "right_field": "bills_due", "difference": 152.5},
        {"left_field": "free_after_bills", "operator": "less_than", "right_field": "goal_1_needed_per_month", "difference": -164.17}]
    # Both AI steps are told, each in its own form: fields for the writer, words for the checker.
    assert any("is {{goal_1_needed_per_month_minus_free_after_bills}} less than {{goal_1_needed_per_month}}" in line for line in known.relations)
    assert ("[what is left of this month's income after the bills still due] is less than "
            "[what would have to be set aside each month to reach Laptop by its deadline]") in known.truths
    # What is left looks like enough for the goal; after the bills it is not.
    assert check.problem("{{free_after_bills}} is enough to cover {{goal_1_needed_per_month}}.") == "wrong_comparison"
    assert check.problem("{{free_after_bills}} is not enough for the {{goal_1_needed_per_month}} you need.") is None


def test_a_difference_is_a_difference_and_nothing_else():
    _, check = _goals(allowance="1300")  # RM48.00 is left, RM316.67 a month is needed
    gap = "{{goal_1_needed_per_month_minus_income_left}}"
    for text in (f"You are {gap} short of what Laptop needs this month.", f"That is {gap} less than the {{{{goal_1_needed_per_month}}}} you need.", f"Masih kurang {gap} untuk bulan ini.",
                 f"There is a gap of {gap}.", f"还差{gap}。", f"Laptop needs {gap} more than what is left this month."):
        assert check.problem(text) is None and text not in check.doubts, text
    for text in (f"Food took {gap} so far.", f"You have saved {gap} for Laptop.", f"Your income is {gap}.", f"Food 花了{gap}。"):
        assert check.problem(text) or text in check.doubts, text


@pytest.mark.parametrize("text", [
    "You paid for Food more often than in November: 13 times against 7.", "The biggest jump is Food: {{food_spending_before}} in November, {{food_spending}} in December so far.",
    "There were 13 Food payments this month, against 7 in all of November, and that took the total to {{food_spending}}.", "Food is higher this month than in November.",
    "Belanja dah lebih daripada bajet: {{total_spending}} berbanding {{monthly_budget}}.",
    "Cuma Food dah lepas had sebanyak {{food_over_limit}}.", "{{food_spending}} is what you've spent on Food.", "Nothing in your records says that prices went up.",
])
def test_these_right_sentences_stay(text):
    _, check = _student(records())
    assert check.problem(text) is None and text not in check.doubts


def test_these_wrong_ones_of_the_second_final_set_are_noticed():
    _, check = _student(records())
    assert check.problem("Food is cheaper this month than in November.") == "wrong_direction"
    _, check = _goals(allowance="1300")
    assert check.problem("{{income_left}} covers the {{goal_1_needed_per_month}} you need for Laptop.") == "wrong_comparison"
    assert check.problem("You were paid {{spending_this_month}} this month.") == "wrong_meaning" and check.problem("You were paid {{income}} this month.") is None
    _, check = _student(records())
    assert check.problem("You planned to spend {{total_spending}} this month.") == "wrong_meaning" and check.problem("You planned to spend {{monthly_budget}} this month.") is None


def test_two_categories_and_two_amounts_are_read_in_order_and_a_clear_swap_is_refused():
    _, check = _student(records())
    text = "Food costs you more than Entertainment does: {{food_spending}} versus {{entertainment_spending}}."
    assert check.problem(text) is None and text not in check.doubts
    assert check.problem("Entertainment took {{food_spending}} and Food {{entertainment_spending}}.") == "wrong_category"


def test_what_is_over_missing_or_put_away_has_to_be_called_that():
    _, check = _goals(allowance="1300")
    for text in ("You've already put {{income_left}} into Laptop.", "{{goal_1_target}} is what you've spent this month."):
        assert check.problem(text) or text in check.doubts, text
    _, check = _student(records())
    text = "You finish the month with {{over_budget}} in hand."
    assert check.problem(text) or text in check.doubts


@pytest.mark.parametrize("allowance, over", [("1200", True), ("1800", False)])
def test_earning_and_spending_are_compared_in_words_too(allowance, over):
    _, check = _goals(allowance=allowance)
    assert (check.problem("You earn more than you spend this month.") is None) is not over and (check.problem("You have spent more than you earned this month.") is None) is over


def test_saying_that_a_need_cannot_be_met_is_no_impossible_step():
    _, check = _goals(allowance="1300")
    text = "Laptop 每个月大约要存 {{goal_1_needed_per_month}}，可是这个月的收入只剩 {{income_left}}，不够。"
    assert check.problem(text) is None and text not in check.doubts


@pytest.mark.parametrize("text", ["Food got pricier because the price of rice rose.", "Restaurant prices are higher this month.", "Harga makanan naik bulan ini."])
def test_a_price_is_in_no_record_even_when_nobody_calls_it_a_reason(text):
    _, check = _student(records())
    assert check.problem(text) or check.doubts.get(text) == "unsupported_reason"


def test_an_amount_for_one_day_has_to_be_called_that():
    _, check = _student(records(limit="2000", allowance="2000"), "get_budget_status")
    for text in ("You can spend about {{left_per_day}} a day until the month ends.", "Setiap hari, anda ada kira-kira {{left_per_day}}.", "平均每天可以花{{left_per_day}}。"):
        assert check.problem(text) is None and text not in check.doubts, text
    for text in ("You have spent {{left_per_day}} this month.", "Your total spending is {{left_per_day}}.", "上个月你花了{{left_per_day}}。"):
        assert check.problem(text) or text in check.doubts, text


def test_a_change_since_last_month_is_no_distance_to_a_limit():
    _, check = _student(records())
    assert check.problem("Food is {{food_over_limit}} over its limit.") is None and check.problem("Food cost {{food_more_than_before}} more than in November.") is None
    assert check.problem("Food is {{food_more_than_before}} over its limit.") == "wrong_meaning" == check.problem("Food cost {{food_over_limit}} more than in November.")


def test_without_a_bill_in_the_reminders_nothing_is_promised():
    known, _ = _goals(allowance="1800")
    assert "bills_due" not in {field.name for field in known.fields} and any("Other bills may still come" in line for line in known.facts)


def test_nothing_left_means_nothing_can_be_put_aside():
    known, check = _goals()
    assert "Nothing is left of this month's income, so nothing can be put aside from it this month. Whether there is other money is not recorded" in known.truths and known.compared == ()
    assert check.problem("Put {{goal_1_needed_per_month}} of this month aside for Laptop from what is left.", advice=True) == "no_longer_possible"
    assert check.problem("Put {{goal_1_needed_per_month}} from this month's income aside for Laptop.", advice=True) == "no_longer_possible"
    assert check.problem("Put {{goal_1_needed_per_month}} aside for Laptop this month.", advice=True) is None  # there may be other money: nobody recorded it
    for possible in ("Put {{goal_1_needed_per_month}} aside for Laptop from next month.", "Bulan depan, asingkan {{goal_1_needed_per_month}} untuk Laptop.", "下个月存{{goal_1_needed_per_month}}给 Laptop。"):
        assert check.problem(possible, advice=True) is None


@pytest.mark.parametrize("seed", SEEDS)
def test_whether_it_is_enough_is_worked_out_for_any_student(seed):
    rows = varied_student(seed)
    rows["reminders"] = [{"id": "r1", "user_id": rows["profiles"][0]["id"], "title": "Bill", "amount": 20 + seed, "due_at": "2026-12-29T01:00:00+00:00", "enabled": True}]
    known, check = _student(rows, "get_savings_goals")
    fields = {field.name: field.fact.value for field in known.fields}
    for relation in known.compared:
        apart = fields[relation.left] - fields[relation.right]
        assert relation.difference == apart and relation.operator == operator_of(fields[relation.left], fields[relation.right])
        enough = f"{{{{{relation.left}}}}} is enough for the {{{{{relation.right}}}}}."
        assert (check.problem(enough) is None) is (apart >= 0), enough
    if "free_after_bills" in fields:
        assert fields["free_after_bills"] == fields["income_left"] - fields["bills_due"] > 0
    assert not re.search(r"RM|\{|\d%", " ".join(known.truths))


# ---- Records without a picture of their own are compared too ----

def test_any_other_record_says_how_its_amounts_relate():
    record = {"name": "predict_savings", "result": executor().execute("predict_savings", {})}
    known = known_from_records((record,))
    assert known.compared and all(" is " in line for line in known.truths[:-1])
    assert not re.search(r"RM\s?\d|\{", " ".join(known.truths)) and known.truths[-1].startswith("The records hold")
    values = {field.name: field.fact.value for field in known.fields} or None
    assert values is None  # nothing is handed to the writer here: its paragraph types its own amounts


def test_a_private_name_in_such_a_record_can_be_hidden():
    hidden = PrivateNames(["Boba Runs"])
    record = {"name": "get_budget_status", "result": executor(second_student()).execute("get_budget_status", {})}
    known = known_from_records((record,), hidden)
    assert known.hidden is hidden and "boba" not in hidden.hide(" ".join(known.truths)).casefold()


# ---- What code is not sure of is asked, and never shown unasked ----

UNSURE = {"Save {{food_limit}} on Food.": "wrong_meaning", "Food rose because of the holidays.": "unsupported_reason", "Try to stay within your budget.": "no_longer_possible",
          "Your records don't show your limits.": "said_to_be_missing"}


@pytest.mark.parametrize("sentence, why", UNSURE.items())
def test_a_doubt_keeps_the_sentence_only_when_a_check_by_meaning_follows(sentence, why):
    known, check = _student(records())
    given = check
    assert given.problem(sentence) is None and given.doubts[sentence] == why
    strict = RecordCheck(({"name": "get_budget_status", "result": executor().execute("get_budget_status", {})},), known.fields, today=TODAY, strict=True)
    assert strict.problem(sentence) == why and strict.doubts == {}


def test_words_that_cannot_be_true_are_refused_and_not_only_doubted():
    known, check = _student(records())
    for sentence, why in {"You have {{over_budget}} left.": "wrong_meaning", "Rent took {{food_spending}}.": "wrong_category", "In November you spent {{total_spending}}.": "wrong_month",
                          "Food is within its limit.": "wrong_status", "Food took {{no_such_field}}.": "unknown_field", "Food took RM412.35.": "unknown_amount",
                          "Prices went up, which is the reason Food is high, because prices rose.": "unsupported_reason"}.items():
        assert check.problem(sentence) == why, sentence
    assert check.doubts == {}


@pytest.mark.parametrize("seed", range(0, 60, 6))
def test_the_check_by_meaning_sees_what_an_amount_is_and_never_the_amount(seed):
    known, check = _varied(seed)
    meanings = {field.name: field.meaning for field in known.fields}
    for field in known.fields:
        if field.fact.unit == "RM":
            for written in ("{{" + field.name + "}}", field.value):
                told = check.labelled(f"It came to {written} so far.", meanings)
                assert not re.search(r"RM\s?\d|\{\{|\d+\.\d\d", told) and told.startswith("It came to [") and told.endswith("] so far.")
    assert check.labelled("You could cut RM75.25 a week.") == "You could cut RM[number] a week."


def test_a_typed_amount_that_can_be_two_things_is_called_both():
    record = {"name": "get_budget_status", "result": executor(records({"2026-12": {"Food": [(3, 100), (4, 50)], "Transport": [(2, 80)]}}, limits={"Food": 150, "Transport": 90})).execute("get_budget_status", {})}
    check = RecordCheck((record,), today=TODAY)
    both = check.labelled("Food took RM150.")
    assert both.count(" or ") == 1 and "spent on Food in 2026-12" in both and "the limit set for Food in 2026-12" in both
    assert check.labelled("Transport took RM80.") == "Transport took [spent on Transport in 2026-12]."


def test_the_opposite_of_what_is_recorded_is_refused_and_not_only_doubted():
    _, check = _student(records(limit=None, limits={}))  # nothing else is recorded that could settle it
    text = "You spent {{total_spending_more_than_before}} less than in November."
    assert check.problem(text) == "wrong_meaning" and check.problem(text.replace("less", "more")) is None


def test_every_kind_of_amount_has_words_for_it():
    for kind in (SPENT, LIMIT, LEFT, OVER, UP, DOWN):
        assert called(Fact(kind, Decimal(1), frozenset({"Food"}), "2026-12")).endswith(f"{'on' if kind == SPENT else 'for'} Food in 2026-12")


def test_a_shorter_sentence_is_only_offered_when_nothing_in_it_is_in_doubt():
    _, check = _student(records())
    assert check.problem("Food rose because of the holidays.") is None and check.shorter["Food rose because of the holidays."] == "Food rose."
    assert check.problem("Save {{food_limit}} on Food because of the holidays.") is None
    assert "Save {{food_limit}} on Food because of the holidays." not in check.shorter and set(check.doubts) == {
        "Food rose because of the holidays.", "Save {{food_limit}} on Food because of the holidays."}


# ---- What is no claim about now: a denial, a wish, a later month, one of several ----

@pytest.mark.parametrize("seed", range(0, 60, 3))
def test_a_denied_comparison_is_worked_out_as_well(seed):
    known, check = _varied(seed)
    amounts = [field for field in known.fields if field.fact.unit == "RM" and field.fact.kind in (SPENT, LIMIT)]
    for left, right in zip(amounts, amounts[1:]):
        found = operator_of(left.fact.value, right.fact.value)
        for text, wrong in (("{{%s}} is not more than {{%s}}.", GREATER), ("{{%s}} isn't below {{%s}}.", LESS), ("{{%s}} tidak melebihi {{%s}}.", GREATER), ("{{%s}} 没有超过 {{%s}}。", GREATER)):
            assert (check.problem(text % (left.name, right.name)) == "wrong_comparison") is (found == wrong), (text, left.value, right.value)


@pytest.mark.parametrize("text", [
    "If your {{food_spending}} on Food were less than {{food_limit}}, you would still be inside it.",
    "You can't keep Food within its limit any more this month.", "It is too late to stay within your budget this month.", "Next month, keep Food under {{food_limit}}.",
    "Bulan depan, pastikan Food tidak melebihi {{food_limit}}.", "下个月尽量把 Food 控制在{{food_limit}}以内。", "Bulan ini had Food tidak boleh dikekalkan lagi.",
    "Transport is one of your biggest costs.", "Food and Others are your two biggest costs.", "Transport is not your biggest cost.", "Education is the smallest of your 6 categories.",
    "After Food, Rent is your biggest cost.", "Apart from Food, Rent is the biggest cost this month.", "Selain Food, Rent ialah kos terbesar anda.", "除了 Food，Rent 是最大的支出。",
    "Tip number 1: check Rent every week.", "Split the bill into 8 parts.", "Food pushed your total spending to {{total_spending}}.", "Food is a big part of it: overall you have spent {{total_spending}}.",
    "Food naik, jadi jumlah perbelanjaan anda ialah {{total_spending}}.", "Food 花得多，你一共花了{{total_spending}}。",
])
def test_a_wish_a_later_month_or_one_of_several_is_no_wrong_claim(text):
    _, check = _student(records())
    assert check.problem(text, advice=text.startswith("Split")) is None and text not in check.doubts


@pytest.mark.parametrize("text", ["Try to bring Food's {{food_spending}} below {{food_limit}} from next month.", "You could get Food from {{food_spending}} to under {{food_limit}} next month."])
def test_a_wish_that_reads_like_a_wrong_difference_is_asked_about(text):  # and a statement is refused
    _, check = _student(records())
    assert check.problem(text) is None
    wrong = "You are {{food_spending}} over the {{food_limit}} Food limit."
    assert check.problem(wrong) or wrong in check.doubts


@pytest.mark.parametrize("text", ["Rent is ranked number 4 by amount.", "Transport is your 2nd largest category.", "Transport is your second biggest cost.", "Transport ialah kos terbesar kedua.", "Rent 在支出里排第四。",
                                  "Rent is your biggest cost.", "Food is the smallest category.", "Education is number 5 of 6 categories."])
def test_a_wrong_place_in_the_order_is_refused_however_it_is_said(text):
    _, check = _student(records())
    assert check.problem(text) == "wrong_rank"


@pytest.mark.parametrize("text", ["If you look closely, {{food_spending}} is less than {{food_limit}}.", "Try to remember this: {{food_spending}} is below {{food_limit}}.",
                                  "Kalau tengok betul-betul, {{food_spending}} kurang daripada {{food_limit}}."])
def test_a_wish_in_one_part_of_a_sentence_does_not_excuse_a_wrong_comparison_in_another(text):
    _, check = _student(records())
    assert check.problem(text) == "wrong_comparison"


@pytest.mark.parametrize("text", ["Rekod tak tunjuk sebab di sebalik kenaikan ini.", "Your records can't tell whether this is because of prices or a habit.", "Your records don't show if Food rose because of eating out.",
                                  "记录里看不出是不是因为涨价。"])
def test_saying_that_the_reason_is_unknown_is_honest_and_stays(text):
    _, check = _student(records())
    assert check.problem(text) is None and text not in check.doubts


@pytest.mark.parametrize("text", ["The main reason is inflation.", "Prices are the reason Food is high.", "Sebabnya ialah harga makanan naik.", "主要原因是物价上涨。", "Food is high due to higher prices."])
def test_a_price_is_never_a_reason_however_it_is_said(text):
    _, check = _student(records())
    assert check.problem(text) == "unsupported_reason"
