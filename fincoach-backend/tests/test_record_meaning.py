"""An amount must keep the meaning it has in the records. Offline, no AI."""

import pytest
from made_up_students import TODAY, executor, read, records

from app.rag.record_check import amounts_match_records

GOALS = read("get_savings_goals")
MONTHS = read("get_period_comparison", {"periods": ["2026-11-01", "2026-12-01"]})
BUDGET = read("get_budget_status")
# What is read around a budget question holds the number of payments.
AROUND = {"name": "background", "result": executor().explanation_background("get_budget_status", BUDGET["result"])}
SPENDING = read("get_spending_summary")
UNDER = read("get_budget_status", rows=records(limit="1452"))
ESTIMATE = read("predict_savings")
FOOD = {"name": "get_spending_summary", "result": {**read("get_spending_summary", {"category_name": "Food"})["result"], "category_filter": "Food"}}


def fits(record, text):
    return amounts_match_records(text, record if isinstance(record, tuple) else (record,), today=TODAY)


TRUE = {
    "goals": (GOALS, [
        "You have saved RM600.00 so far.", "You saved RM600 towards your RM2,500 goal.", "Your target is RM2,500.00.",
        "Your Laptop goal stands at RM600.00 toward a RM2,500.00 target.", "Your savings goal for the laptop is RM2,500.00.",
        "Your Laptop goal has a target of RM2500.00, and you've saved RM600.00 so far.", "You still need RM1,900.00 to reach it.",
        "There is RM1,900.00 left to go.", "You are RM1,900.00 short of your goal.", "With RM600.00 of RM2,500.00 saved, this is a start.",
        "RM600.00 out of RM2,500.00 is saved.", "Laptop: RM600.00 of target RM2,500.00.",
        "Anda telah menyimpan RM600.00 daripada sasaran RM2,500.00.", "Sasaran Laptop anda ialah RM2,500.00 dan anda sudah simpan RM600.00.",
        "Anda masih perlu RM1,900.00 lagi.", "Baki untuk dicapai ialah RM1,900.00.",
        "你的 Laptop 目标是RM2,500.00，目前已存RM600.00。", "So far RM600.00 has been saved, which leaves RM1,900.00 to go.", "Your goal is far because only RM600.00 of the RM2,500.00 has been saved.",
        "Matlamat Laptop anda RM2,500.00, dan setakat ini RM600.00 telah disimpan.", "目标RM2,500.00，还需要RM1,900.00。",
        "还差RM1,900.00才能达到目标。", "你已经存了RM600.00，离RM2,500.00的目标还差RM1,900.00。",
    ]),
    "months": (MONTHS, [
        "You spent RM758.40 in November 2026 and RM1,252.00 in December 2026.", "In November, you spent RM758.40.",
        "Your spending was RM758.40 in November 2026 and RM1,252.00 in December 2026.",
        "December is at RM1,252.00 so far, while November was RM758.40.", "You have spent RM1,252.00 this month, up from RM758.40 last month.",
        "This month's spending of RM1,252.00 is already higher than last month's RM758.40.",
        "Compared with RM758.40 in November, December is at RM1,252.00.",
        "Anda belanja RM758.40 pada bulan November dan RM1,252.00 pada bulan Disember.",
        "Bulan ini anda sudah belanja RM1,252.00, berbanding RM758.40 bulan lepas.",
        "你11月花了RM758.40，12月花了RM1,252.00。", "Your spending rose from RM758.40 in November to RM1,252.00 in December.", "It went from RM758.40 to RM1,252.00.",
        "Last month you spent RM758.40, and this month it is RM1,252.00 so far.", "November was RM758.40 and December is RM1,252.00.",
        "Perbelanjaan anda naik daripada RM758.40 pada November kepada RM1,252.00 pada Disember.",
        "和11月的RM758.40相比，12月已经花了RM1,252.00。", "这个月花了RM1,252.00，上个月是RM758.40。",
    ]),
    "over budget": ((BUDGET, AROUND), [
        "You exceeded your budget by RM152.", "You are over the limit by RM152.00.", "You are RM152.00 over your limit.",
        "You have -RM152.00 remaining.", "That leaves a shortfall of RM152.00.", "Your remaining budget is -RM152.00.",
        "You're over budget because recorded spending for 2026-12-01 is RM1,252.00 against a monthly limit of RM1,100.00, leaving you at -RM152.00.",
        "All three tracked categories are also over their limits: Food at RM353.20 against RM300.00 (-RM53.20), Transport at RM166.50 against "
        "RM150.00 (-RM16.50), and Entertainment at RM142.90 against RM100.00 (-RM42.90).",
        "Food went over its RM300.00 limit by RM53.20.", "Food spending is RM353.20, which is RM53.20 above its RM300.00 limit.",
        "Your monthly budget is set at RM1,100.00, but you have already spent RM1,252.00.", "You spent RM1,252.00 out of a RM1,100.00 budget.",
        "Entertainment is RM42.90 over its limit.", "Transport and Food passed their limits by RM16.50 and RM53.20.",
        "Anda telah melebihi bajet sebanyak RM152.00.", "This month you spent RM1,252.00 across 27 expenses, which is over your RM1,100.00 monthly limit, leaving you at -RM152.00.",
        "Transport took RM166.50 without a target.",
        "Food is above the RM300.00 you planned for it.", "Your spending exceeds RM1,100.00, the limit you set.",
        "The gap is RM152.00.", "RM152.00 more than your limit has been spent.", "You went RM152.00 past your budget of RM1,100.00.",
        "Three categories passed their limits: Food by RM53.20, Transport by RM16.50 and Entertainment by RM42.90.",
        "Your spending of RM1,252.00 is above your RM1,100.00 budget by RM152.00.", "Food, at RM353.20, is over its limit of RM300.00.",
        "Food had a limit of RM300.00 and reached RM353.20.", "Anda melebihi bajet RM152.00.", "Baki bajet anda kini -RM152.00.",
        "你的预算是RM1,100.00，已经花了RM1,252.00，超出预算RM152.00。", "Food 超出限额RM53.20，Transport 超出RM16.50。",
        "Perbelanjaan anda RM1,252.00, melebihi had bajet RM1,100.00 sebanyak RM152.00.",
        "Food melebihi had RM300.00 sebanyak RM53.20.", "Baki anda ialah -RM152.00.",
        "你这个月花了RM1,252.00，超出预算RM1,100.00共RM152.00。", "你已经超支RM152.00。", "Food 花了RM353.20，比RM300.00的限额多了RM53.20。",
    ]),
    "under budget": (UNDER, [
        "You have RM200.00 left.", "You are RM200.00 under your limit.", "You are within your budget by RM200.00.", "You have RM200.00 left to spend.",
        "Your remaining budget is RM200.00.", "Baki bajet anda ialah RM200.00.", "你还剩RM200.00。",
    ]),
    "spending": (SPENDING, [
        "You spent RM1,252.00 this month.", "Your biggest cost is Food at RM353.20.", "Rent and food take the most, at RM350.00 and RM353.20.",
        "You spent RM353.20 on Food and RM350.00 on Rent.", "Most of it went to Food (RM353.20) and Rent (RM350.00), out of RM1,252.00 in total.",
        "Food is your largest category at RM353.20, just ahead of Rent at RM350.00.", "Others came to RM174.90, and Transport to RM166.50.",
        "Rent alone is RM350.00 of your RM1,252.00.", "Anda belanja paling banyak untuk Food, iaitu RM353.20.",
        "Food 是最大的支出，共RM353.20，其次是 Rent，共RM350.00。", "Food (RM353.20) and Rent (RM350.00) are your two biggest categories.",
        "The largest categories are Food at RM353.20 and Rent at RM350.00, followed by Others at RM174.90 and Transport at RM166.50.",
        "Food took a big part of the RM1,252.00 you spent.", "Your spending for 2026-12-01 to 2026-12-31 totals RM1,252.00 across 27 expenses.",
        "Food is the biggest, and all together you spent RM1,252.00.", "RM353.20 went to Food.",
        "Kategori terbesar ialah Food (RM353.20) dan Rent (RM350.00), diikuti Others (RM174.90), Transport (RM166.50), Entertainment (RM142.90) "
        "dan Education (RM64.50).", "Untuk tempoh 2026-12-01 hingga 2026-12-31, jumlah perbelanjaan anda ialah RM1,252.00 melibatkan 27 transaksi.",
        "根据已验证的记录，你在2026年12月1日至12月31日期间共支出RM1,252.00，共27笔。",
        "其中餐饮RM353.20和房租RM350.00是最大的两项，其余为其他RM174.90、交通RM166.50、娱乐RM142.90和教育RM64.50。",
    ]),
    "one category": (FOOD, ["Your food spending for 2026-12-01 to 2026-12-31 totals RM353.20 across 13 expenses.", "You spent RM353.20 on food."]),
    "estimate": (ESTIMATE, [
        "Your income is RM1,200.00 and you have spent RM1,252.00.", "At this pace you would be short by RM292.77.",
        "You are already RM52.00 over your income.", "The projected spending is RM1,492.77.",
    ]),
}
WRONG = {
    "goals": (GOALS, [
        "You saved RM2,500 towards your RM600 goal.", "You have saved RM2,500.00 so far.", "Your target is RM600.00.", "You have saved RM1,900.00.",
        "You still need RM600.00 to reach it.", "You spent RM600.00 on your laptop.", "Your Laptop goal is RM600.00.",
        "Anda telah menyimpan RM2,500.00 daripada sasaran RM600.00.", "Sasaran anda ialah RM600.00.", "Anda sudah simpan RM1,900.00.",
        "你已存RM2,500.00，目标是RM600.00。", "Only RM2,500.00 of the RM600.00 has been saved.", "So far RM1,900.00 has been saved, which leaves RM600.00 to go.",
        "还差RM600.00才能达到目标。",
    ]),
    "months": (MONTHS, [
        "You spent RM1,252.00 in November 2026.", "You spent RM758.40 in December 2026 and RM1,252.00 in November 2026.",
        "In November, you spent RM1,252.00.", "You spent RM1,252.00 last month.", "Your limit was RM758.40 in November.",
        "You spent RM1,252.00 in October 2026.", "You have RM758.40 left.",
        "Anda belanja RM1,252.00 pada bulan November.", "Your spending rose from RM1,252.00 in November to RM758.40 in December.",
        "November was RM1,252.00 and December is RM758.40.", "This month's spending of RM758.40 is lower than last month's RM1,252.00.",
        "Bulan lepas anda belanja RM1,252.00.", "你11月花了RM1,252.00。", "上个月花了RM1,252.00。",
    ]),
    "over budget": (BUDGET, [
        "You have RM152 left to spend.", "You have RM152.00 remaining.", "You are RM152.00 under your limit.", "Your remaining budget is RM152.00.",
        "You are below your budget by RM152.00.", "Your limit is RM1,252.00 and you spent RM1,100.00.", "You spent RM1,100.00.",
        "Food went over its limit by RM152.00.", "Food spending is RM166.50.", "Transport is over its limit by RM53.20.",
        "Food at RM300.00 against RM353.20.", "Your Food limit is RM150.00.", "Your remaining budget is RM1,100.00.",
        "Baki anda ialah RM152.00.", "Three categories passed their limits: Food by RM16.50, Transport by RM53.20 and Entertainment by RM42.90.",
        "Food is over its RM353.20 limit.", "Food had a limit of RM353.20 and reached RM300.00.", "You still have RM152.00 available.", "Food 超出限额RM16.50。", "Anda melebihi bajet RM1,252.00.",
        "Anda masih ada baki RM152.00.", "Perbelanjaan anda RM1,100.00, melebihi had bajet RM1,252.00.",
        "你还剩RM152.00。", "你花了RM1,100.00，预算是RM1,252.00。",
    ]),
    "under budget": (UNDER, [
        "You are RM200.00 over your limit.", "You exceeded your budget by RM200.00.", "Anda melebihi bajet sebanyak RM200.00.", "你超支了RM200.00。",
    ]),
    "spending": (SPENDING, [
        "You spent RM350.00 on Food and RM353.20 on Rent.", "Food (RM350.00) and Rent (RM353.20) are your two biggest categories.",
        "Your biggest cost is Food at RM350.00.", "Food is your largest category at RM350.00, just ahead of Rent at RM353.20.", "Rent alone is RM353.20 of your RM1,252.00.",
        "Food 是最大的支出，共RM350.00，其次是 Rent，共RM353.20。", "Anda belanja paling banyak untuk Food, iaitu RM350.00.", "Food spending is RM1,252.00.", "Your Transport spending is RM142.90.",
        "Your income was RM1,252.00.", "You have RM1,252.00 left.", "You spent RM353.20 in total.", "Your account has RM1,252.00.",
        "Rent is next, with RM353.20 spent.", "其中餐饮RM350.00和房租RM353.20是最大的两项。", "Perbelanjaan Food anda ialah RM350.00.",
    ]),
    # What the AI really wrote on 2026-12-26 when it only saw one category.
    "one category": (FOOD, ["That RM353.20 is the entire recorded expense total for the period, and Food is the only category listed.",
                            "Your total spending is RM353.20."]),
    "estimate": (ESTIMATE, ["Your income is RM1,252.00.", "You could save RM292.77.", "You have RM292.77 left."]),
}


@pytest.mark.parametrize("record, text", [(record, text) for record, texts in TRUE.values() for text in texts],
                         ids=[f"{name}: {text[:60]}" for name, (_, texts) in TRUE.items() for text in texts])
def test_a_true_sentence_is_accepted(record, text):
    assert fits(record, text)


@pytest.mark.parametrize("record, text", [(record, text) for record, texts in WRONG.values() for text in texts],
                         ids=[f"{name}: {text[:60]}" for name, (_, texts) in WRONG.items() for text in texts])
def test_a_recorded_amount_with_the_wrong_meaning_is_rejected(record, text):
    assert not fits(record, text)


# ---- 200 other students: the same sentences with their own amounts ----

def _two(items):
    first, second = items[0], items[-1]
    return first["name"], first["amount"], second["name"], second["amount"]


SPENT_ON = ["You spent {b} on {a} and {d} on {c}.", "Your biggest cost is {a} at {b}, and {c} is at {d}.", "{a} ({b}) and {c} ({d}) are the ones to look at.",
            "Perbelanjaan {a} anda ialah {b}, dan {c} ialah {d}.", "Kategori terbesar ialah {a} ({b}), diikuti {c} ({d}).",
            "{a} 花了{b}，{c} 花了{d}。", "最大的支出是 {a}，共{b}，其次是 {c}，共{d}。"]
IN_MONTH = ["You spent {b} in {a} and {d} in {c}.", "In {a}, you spent {b}.", "Your spending went from {b} in {a} to {d} in {c}.",
            "{a} was {b}, while {c} is at {d}."]
SAVED = ["You saved {saved} towards your {target} goal.", "Your target is {target} and you have saved {saved} so far.", "Only {saved} of the {target} has been saved.",
         "Anda sudah simpan {saved} daripada sasaran {target}.", "目标是{target}，目前已存{saved}。"]
OVER = ["You exceeded your budget by {gap}.", "You are {gap} over your limit.", "Your spending is above your budget by {gap}.",
        "Anda melebihi bajet sebanyak {gap}.", "你超支了{gap}。"]
LEFT = ["You have {gap} left to spend.", "You are {gap} under your limit.", "You have {gap} remaining.", "Baki bajet anda ialah {gap}.", "你还剩{gap}。"]


@pytest.mark.parametrize("seed", range(200))
def test_any_student_true_sentences_pass_and_swapped_ones_do_not(seed):
    from made_up_students import random_student
    rows = random_student(seed)
    spending = read("get_spending_summary", rows=rows)
    a, b, c, d = _two(spending["result"]["categories"])
    for sentence in SPENT_ON:
        assert fits(spending, sentence.format(a=a, b=b, c=c, d=d)), sentence
        assert not fits(spending, sentence.format(a=a, b=d, c=c, d=b)), sentence
    months = read("get_period_comparison", {"periods": ["2026-11-01", "2026-12-01"]}, rows)
    before, now = months["result"]["periods"]
    for sentence in IN_MONTH:
        assert fits(months, sentence.format(a=before["label"], b=before["total"], c=now["label"], d=now["total"])), sentence
        assert not fits(months, sentence.format(a=before["label"], b=now["total"], c=now["label"], d=before["total"])), sentence
    # With two goals a sentence has to say which one; a question about one goal reads only that one.
    both = read("get_savings_goals", rows=rows)
    goal, other = both["result"]["goals"][seed % 2], both["result"]["goals"][1 - seed % 2]
    assert fits(both, f"For {goal['name']} you have saved {goal['current_amount']}.")
    assert not fits(both, f"For {goal['name']} you have saved {other['current_amount']}.")
    assert not fits(both, f"You have saved {goal['current_amount']} in total.")
    goals = read("get_savings_goals", {"name": goal["name"]}, rows)
    for sentence in SAVED:
        assert fits(goals, sentence.format(saved=goal["current_amount"], target=goal["target_amount"])), sentence
        assert not fits(goals, sentence.format(saved=goal["target_amount"], target=goal["current_amount"])), sentence
    budget = read("get_budget_status", rows=rows)
    remaining = budget["result"]["remaining"]
    right, wrong = (OVER, LEFT) if remaining.startswith("-") else (LEFT, OVER)
    for sentence in right:
        assert fits(budget, sentence.format(gap=remaining.lstrip("-"))), sentence
    for sentence in wrong:
        assert not fits(budget, sentence.format(gap=remaining.lstrip("-"))), sentence
