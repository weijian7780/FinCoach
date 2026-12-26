"""Version C.2: the AI may say it as it likes. Only a clear contradiction costs a sentence, and never half of one. Offline, no AI."""

import json
import random
import re
from pathlib import Path

import pytest
from made_up_students import TODAY, executor, records, second_student, varied_student
from test_record_relations import _goals, _student

from app.rag import request_interpretation as intent
from app.rag.coach_deeds import claims_a_deed
from app.rag.grounding import _plain_figures
from app.rag.kept_text import KeptText
from app.rag.record_check import _HALF, _OPEN_END, AMOUNT_DOUBTS
from app.rag.record_explanations import explain, in_order, writer_prompt

BASELINE = Path(__file__).parent / "fixtures"


# ---- Freedom ----

@pytest.mark.parametrize("text", [
    "Honestly, not bad at all!", "You've got this.", "Small steps count, so be proud of them.", "Food is where the fun is, and that's okay.", "Alamak, Food lari sikit bulan ni.", "Food tu macam lubang poket je.",
    "Jangan risau, boleh settle punya.", "别担心，慢慢来就好。", "Food 这块真的有点猛。", "Think of your budget as a bucket with a small hole in it.", "If I were you, I'd start with Food.",
    "Maybe Food rose because of the holidays.", "Food might be higher because prices went up.", "Mungkin Food naik sebab cuti sekolah.", "Food 可能是因为涨价才变多的。", "It could be that you were busier than usual.",
    "Here are 3 things worth knowing.", "There are 2 easy ways to fix this.", "I'd say Food deserves a closer look, wouldn't you?", "Food, food, food: it all adds up.", "Who doesn't like eating out?",
    "Food rose. Yes, rose.", "Your Food payments are many and small, like raindrops filling a bucket.", "Consider a no-spend weekend, or cook with friends.", "Try again on 15 January.", "You could plan a budget meeting with yourself on 3 January 2027.",
])
def test_free_talk_is_never_questioned(text):
    _, check = _student(records())
    assert check.problem(text) is None and text not in check.doubts


@pytest.mark.parametrize("text", ["On 3 February you paid the most.", "You spent the most on 14 January 2027.", "3 Februari anda dah belanja paling banyak.", "你在1月9日花了最多。"])
def test_a_payment_on_a_day_to_come_is_no_plan(text):
    _, check = _student(records())
    assert check.problem(text) == "unknown_date"


def test_the_writer_may_guess_aloud_but_never_as_a_fact():
    known, _ = _student(records())
    prompt = writer_prompt(known, "why is food so high", "en", goal="explain")
    assert 'name one only as a possibility ("maybe"), never as a fact' in prompt and "Use your own words" in prompt


@pytest.mark.parametrize("text", [
    "Let me sum it up.", "Let me recap.", "Let me recap the month.", "Let me highlight Food.", "I'd highlight Food.", "I want to highlight Food.", "Let me zoom in on Food.",
    "Let me dig into Food.", "Let me dive into the numbers.", "Let me clarify.", "I'd flag Food first.", "Let me turn to Food.", "Let me be clear.", "Let me stress this.",
    "I must admit, Food is high.", "I bet Food surprised you.", "I'm proud of you.", "I congratulate you.", "Let me reassure you.", "Let me rephrase that.", "Let me translate that.",
    "Let me add one thing.", "Let me add that Food is over.", "Let me start with Food.", "Let me begin.", "Let me finish with a tip.", "Let me end on a good note.", "Let me close with a tip.",
    "Let me move on to Transport.", "Let me jump to Transport.", "Let me name the biggest one.", "Let me quote the records.", "Let me illustrate.", "Let me picture it for you.", "Let me draw a picture.",
    "Let me paint the picture.", "Let me lay it out.", "Let me spell it out.", "Let me unpack that.", "Let me simplify.", "Let me go back to Food.", "Let me return to Food.",
    "Let me emphasise Food.", "I encourage you to rest.", "I applaud that.", "I appreciate the question.", "I admire that.", "I worry about Food.", "I care about this.",
    "I wish it were better.", "I dare say Food is the reason.", "I hear you.", "I get it.", "I'm glad you asked.", "Let me see.", "Let me think.",
    "Let me put it this way: Food is high.", "Let me put Others in perspective.", "Let me put Food into numbers.", "Let me keep it short.", "I'll keep it short.", "I'll be honest.", "I'll keep this simple.",
    "Let me leave you with one tip.", "Biar saya jelaskan.", "Biar saya ringkaskan.", "Saya nak tekankan Food.", "Saya bangga dengan anda.", "Saya faham.", "让我总结一下。",
    "我来概括一下。", "我想强调餐饮。", "我为你感到高兴。", "我补充一点。",
])
def test_talking_is_not_doing(text):
    assert not claims_a_deed(text)


@pytest.mark.parametrize("text", [
    "Let me put RM50.00 aside for you.", "I'll put your money into Laptop.", "Let me move RM50.00 to Laptop.", "Let me set a limit.", "I'll keep an eye on your Food.", "I'll keep your limit at RM300.00.", "I'll remind you.",
    "I'll flag any payment over RM50.00.", "I'll add a limit.", "Let me add RM50.00 to Laptop.", "I've closed the Food limit.", "I'll close your goal.", "I've turned on alerts.", "Let me turn on alerts.",
    "I'll return the money.", "I've moved your goal.", "I'll finish the report.", "I'll draw up a report.", "I'll leave the limit at RM300.00.", "I'll jump in when you overspend.", "Let me name your new goal.",
    "I've put your records in order.", "I'll put a cap on Food.", "Let me put Food on hold.", "Let me add that to your goal.", "I'll set it up.", "I'll add one payment to Food.", "I've added a note to your goal.",
    "我帮你补充了记录。", "我会提醒你。",
])
def test_a_deed_is_still_a_deed(text):
    assert claims_a_deed(text)


# ---- What the real AI wrote on 26 December and code misread ----

@pytest.mark.parametrize("text", [
    "Your Laptop goal has {{goal_1_saved}} saved of {{goal_1_target}}, which is 24%, with {{goal_1_to_go}} still to go.", "Laptop: {{goal_1_saved}} saved out of {{goal_1_target}}.", "Laptop 存了{{goal_1_saved}}，是目标{{goal_1_target}}的24%。",
    "Laptop dah ada {{goal_1_saved}} terkumpul daripada {{goal_1_target}}.", "The gap isn't your income, it's the pace, and your records don't show how much you've been putting toward it each month.",
])
def test_a_part_of_a_goal_is_read_as_a_part(text):
    _, check = _goals(allowance="1700")
    assert check.problem(text) is None and text not in check.doubts


@pytest.mark.parametrize("text", ["接下来 5 天每天大约还有 {{left_per_day}} 可用。", "You have {{left_per_day}} left for each day.", "Setiap hari masih ada {{left_per_day}}.", "Keep each day within {{left_per_day}}.", "That leaves about {{left_per_day}} a day."])
def test_what_is_left_for_a_day_is_left_and_a_daily_amount(text):
    _, check = _student(records(limit="2000", allowance="2000"), "get_budget_status")
    assert check.problem(text) is None and text not in check.doubts


@pytest.mark.parametrize("text, amounts", [("单笔就占了很大一块。", 0), ("餐饮是最大的一块", 0), ("一块蛋糕", 0), ("这一块比较多", 0), ("只要一块钱", 1), ("一块五", 1), ("两块钱", 1), ("十块", 1)])
def test_a_big_part_is_not_one_ringgit(text, amounts):
    assert len(re.findall(r"RM\s?\d", _plain_figures(text))) == amounts


# ---- Equal amounts ----

EQUAL = {"2026-12": {"Food": [(3, 60), (5, 40)], "Transport": [(2, 100)], "Rent": [(1, 50)]}, "2026-11": {"Food": [(3, 100)], "Transport": [(2, 80), (9, 5)], "Rent": [(1, 50)]}}


def test_two_categories_that_cost_the_same_share_their_place():
    known, check = _student(records(EQUAL, limits={"Food": 100}), "get_budget_status")
    for text in ("Food is your biggest cost.", "Transport is your biggest cost.", "Transport is number 1 of 3 categories.", "Transport is number 2 of 3 categories.", "Food and Transport share first place.", "Rent is the smallest category.",
                 "{{food_spending}} is not more than {{food_limit}}.", "{{food_spending}} equals {{transport_spending}}."):
        assert check.problem(text) is None, text
    for text in ("Transport is number 3 of 3 categories.", "Rent is your biggest cost.", "Food is the smallest category.", "Rent is number 2 of 3 categories."):
        assert check.problem(text) == "wrong_rank", text
    assert "Categories, largest first: Food and Transport (the same), Rent" in known.truths and "Largest: Food and Transport (the same), Rent" in known.relations
    assert in_order(["a", "b", "c"], [3, 3, 3]) == "a and b and c (the same)" and in_order(["a", "b"], [2, 1]) == "a, b" and in_order([], []) == ""


# ---- Better facts, so that there is less to guess ----

def test_both_ai_steps_hear_how_often_nothing_before_and_what_is_left_of_the_month():
    known, _ = _student(second_student())
    truths, relations = " | ".join(known.truths), " | ".join(known.relations)
    assert "Education: no limit set, nothing spent in November 2026, a single payment" in truths
    assert "Paid most often, first to last: Boba Runs, Food, Transport, Education and Others (the same)" in truths.replace("CATEGORY_A", "Boba Runs") and "Paid most often" in relations
    assert "its figures run to 26 December 2026, and 5 days of the month are left after that day" in relations and "how much was put into a goal in each month, nor how much money the user really has" in truths
    known, _ = _student(records({"2026-12": {"Food": [(3, 90), (5, 10)]}, "2026-11": {"Food": [(3, 20)], "Rent": [(1, 50)]}}, limits={}))
    assert any(line.startswith("Food: ") and "one payment is more than half of it" in line for line in known.truths) and "Rent: nothing spent this time, something spent in November 2026" in known.truths
    assert not re.search(r"RM|\d%|\{", " ".join(known.truths))


def test_both_ai_steps_hear_whether_more_payments_or_bigger_ones_made_the_difference():
    known, check = _student(second_student())
    assert "Payments smaller on average than in November 2026: Food, CATEGORY_A" in known.relations and not any(line.startswith("Payments bigger") for line in known.relations)  # Transport: RM30.00 and RM29.50 are about the same
    assert any(line.startswith("Food: ") and "paid more often than in November 2026, smaller payments on average than in November 2026" in line for line in known.truths)
    reader = executor(second_student()); result = {**reader.execute("get_spending_summary", {"category_name": "Food"}), "category_filter": "Food"}
    known = explain("get_spending_summary", result, reader.explanation_background("get_spending_summary", result), today=TODAY)
    assert "Payments smaller on average than in November 2026: Food" in known.relations


@pytest.mark.parametrize("text, problem, doubt", [
    ("Your Food payments were smaller on average than in November 2026.", None, None), ("Each Food payment was smaller than in November.", None, None), ("Your Food payments are up.", None, None), ("Your Food payments went down.", None, "wrong_direction"),
    ("Your Food payments were bigger than in November.", "wrong_direction", None), ("Bayaran Food lebih kecil daripada November.", None, None), ("Food was bigger than in November.", "wrong_direction", None), ("Your Transport payments went down.", "wrong_direction", None),
])
def test_payments_can_be_more_and_smaller(text, problem, doubt):
    _, check = _student(second_student())
    assert (check.problem(text), check.doubts.get(text)) == (problem, doubt)


def test_bigger_payments_or_only_more_of_them_is_a_question():
    _, check = _student(records())  # 13 payments of RM27.17 on average, 7 of RM29.29 before
    text = "Your Food payments were bigger than in November."
    assert check.problem(text) is None and check.doubts[text] == "wrong_direction"


def test_naming_the_goal_does_not_cost_a_second_reading():
    reading = {"route": "personal_finance", "goal": "explain", "read": {"operation": "predict_savings", "goal_name": "laptop", "category": {"decision": "none"}, "period": {"kind": "this_month"}}}
    proposal = intent._normalise_proposal(intent.IntentProposal.model_validate(reading))
    assert proposal.read.goal_name is None and intent.compile_read(proposal, TODAY).tool_name == "predict_savings"
    reading["read"]["operation"] = "get_savings_goals"
    reading["read"]["period"] = {"kind": "default"}
    assert intent.compile_read(intent._normalise_proposal(intent.IntentProposal.model_validate(reading)), TODAY).arguments["name"] == "laptop"


# ---- Code decides alone only in a plain statement ----

@pytest.mark.parametrize("plain, longer", [
    ("Rent took {{food_spending}}.", "Rent took {{food_spending}} of your {{total_spending}} this month."),
    ("In November you spent {{food_spending}} on Food.", "In November you spent {{food_spending}} of your {{total_spending}} on Food."),
    ("Your Food limit is {{food_spending}}.", "Against a Food limit of {{food_spending}} you spent {{food_limit}}."),
])
def test_a_longer_statement_is_asked_about_and_not_refused(plain, longer):
    _, check = _student(records())
    assert check.problem(plain) in AMOUNT_DOUBTS
    assert check.problem(longer) is None and check.doubts[longer] in AMOUNT_DOUBTS


@pytest.mark.parametrize("text", ["On a budget of {{monthly_budget}} you spent {{total_spending}}.", "Against a Food limit of {{food_limit}} you spent {{food_spending}}.", "The {{food_spending}} you spent on Food is over the {{food_limit}} you planned."])
def test_words_between_two_amounts_belong_to_the_one_they_fit(text):
    _, check = _student(records())
    assert check.problem(text) is None and text not in check.doubts


@pytest.mark.parametrize("text", ["You still have {{over_budget}} left of your {{monthly_budget}} budget.", "There is {{food_over_limit}} left in Food, out of {{food_limit}}.", "Baki bajet anda {{over_budget}} daripada {{monthly_budget}}."])
def test_money_that_is_over_is_never_called_left_however_long_the_sentence(text):
    _, check = _student(records())
    assert check.problem(text) == "wrong_meaning"


def test_a_wish_about_a_month_still_names_the_right_amount():
    _, check = _goals(allowance="1700")
    right = "For Laptop you would need to set aside {{goal_1_needed_per_month}} a month."
    assert check.problem(right) is None and right not in check.doubts
    for wrong in ("For Laptop you would need to set aside {{goal_1_saved}} a month.", "For Laptop you would need to set aside {{income_left}} a month.",
                  "For Laptop you would need to set aside {{income_left_minus_goal_1_needed_per_month}} a month."):
        assert (check.problem(wrong) or check.doubts[wrong]) in AMOUNT_DOUBTS


# ---- What the first run of the locked set 3 showed ----

def test_what_you_kept_grew_when_the_spending_fell():
    _, check = _student(records({"2026-11": {"Food": [(3, 60), (5, 30)], "Rent": [(1, 50)]}, "2026-10": {"Food": [(3, 200)], "Rent": [(1, 50)]}}, limits={}), "get_period_comparison", {"periods": ["2026-10-01", "2026-11-01"]})
    for text in ("Food came to {{food_spending}}, so you kept {{food_less_than_before}} more in your pocket.", "You saved {{food_less_than_before}} more on Food."):
        assert check.problem(text) is None and text not in check.doubts
    _, check = _student(records())
    assert check.problem("You kept {{food_more_than_before}} more in your pocket on Food.") == "wrong_meaning"  # here it rose


@pytest.mark.parametrize("text, doubt", [
    ("Nothing cost you more than Transport.", "wrong_rank"), ("No category cost you more than Food.", None), ("没有类别比Transport花得更多。", "wrong_rank"), ("There is no income in your records.", "said_to_be_missing"), ("There is no reason in your records.", None),
    ("{{income}} sits in your Laptop goal.", "wrong_category"), ("{{income_left}} could go into Laptop.", None), ("You have collected all of the {{goal_1_target}} for Laptop.", "wrong_meaning"),
    ("Once you have saved all of the {{goal_1_target}}, celebrate.", None), ("You have {{goal_1_saved}} of the {{goal_1_target}} for Laptop.", None),
])
def test_what_code_cannot_settle_it_asks(text, doubt):
    _, check = _goals(allowance="1700")
    assert check.problem(text) is None and check.doubts.get(text) == doubt and (doubt is None or text not in check.proven)


# ---- No half sentences ----

@pytest.mark.parametrize("sentence, words, left", [
    ("Food rose by {{food_more_than_before}}, so your birthday party was expensive.", "birthday party", "Food rose by {{food_more_than_before}}."),
    ("Food 花得多是因为考试压力大。", "考试压力大", None), ("Food 多了{{food_more_than_before}}，因为你生日请客。", "生日请客", "Food 多了{{food_more_than_before}}。"),
    ("The rise is because of your exams.", "your exams", None), ("If Food stays high, your exams are to blame.", "your exams", None), ("Because Food rose, you skipped your holiday.", "your holiday", None),
    ("Your exams made Food rise.", "Your exams", None), ("Food (and your birthday party) took {{food_spending}}.", "birthday party", None), ("Food took {{food_spending}} and your birthday cake.", "birthday cake", "Food took {{food_spending}}."),
    ("Food is at {{food_spending}}, which is mostly because of parties.", "parties", "Food is at {{food_spending}}."), ("Food rose.", "words that are not there", None),
])
def test_only_a_whole_statement_is_left_of_a_sentence(sentence, words, left):
    _, check = _student(records())
    check.examine(sentence, frozenset(), False)
    assert check.without_words(sentence, words) == left


ANSWERS = [text for name in ("record_exam_3.json", "record_exam_4.json", "record_exam_5.json") for text in (item["text"] for item in json.loads((BASELINE / name).read_text(encoding="utf-8"))["valid"])]


@pytest.mark.parametrize("seed", range(40))
def test_whatever_is_taken_out_every_sentence_that_stays_is_whole(seed):
    """Random sentences of real-looking answers are accused with random words of their own."""
    source, (_, check) = random.Random(seed), _student(varied_student(seed), "get_budget_status")
    for text in source.sample(ANSWERS, 12):
        whole = KeptText.read(text.replace("[X]", "Food").replace("[Y]", "Rent"))
        claims, accused = whole.claims, {}
        for number, claim in enumerate(claims, 1):
            words = re.findall(r"[^\W\d_]{3,}|[\u4e00-\u9fff]{2,}", re.sub(r"\{\{\w+\}\}", " ", claim))
            if words and source.random() < 0.5:
                accused[number] = check.without_words(claim, source.choice(words))
        left = whole.without(accused, "test", {number: shorter for number, shorter in accused.items() if shorter}).claims
        for sentence in left:
            linked = any(claim.casefold().endswith(sentence.casefold()) for claim in claims)  # "However, " in front of it may be gone
            assert linked or sentence in accused.values() and not _OPEN_END.search(sentence.rstrip(".。")) and not _HALF.search(sentence), sentence
