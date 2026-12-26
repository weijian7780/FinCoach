"""The coach only reads and talks: a sentence in which it, or the app, did something is taken out. Offline, no AI."""

import json
import random
import time
from pathlib import Path

import pytest
from test_action_words import CLAIMS, DESCRIBES, STATES
from test_record_explanations import _check, _known

from app.rag.action_policy import is_unverified_action_claim
from app.rag.coach_deeds import claims_a_deed
from app.rag.kept_text import KeptText

FIXTURES = Path(__file__).parent / "fixtures"
# The first was written before the rule, the second after it and on purpose to break it.
EXAMS = [json.loads((FIXTURES / f"deeds_exam_{number}.json").read_text(encoding="utf-8")) for number in (1, 2)]
# "I will tell you", "I have sorted the categories": also true of a coach that only reads. The AI check is asked about these.
LEFT_TO_MEANING = {"以后超支我会第一时间告诉你。", "分类我已经整理好了。"}
FALSE = [text for exam in EXAMS for texts in exam["claims"].values() for text in texts if text not in LEFT_TO_MEANING]
ORDINARY = [text for exam in EXAMS for texts in exam["ordinary"].values() for text in texts]
MORE_FALSE = [
    "Changes saved.", "It's been updated.", "Your limit is being lowered.", "I'd be happy to lower it for you.", "I looked at your limit and raised it.", "I looked at your limit and set a new one.",
    "Dah tukar had anda.", "Had anda akan dinaikkan.", "Saya dapat tukar had anda.", "已更新你的预算。", "已为您更新限额。", "我会通知你。", "我打算提醒你。", "我想帮你把限额调高。",
]
MORE_ORDINARY = [
    "I'd be careful with food spending.", "Your limit has been unchanged since October.", "Payments you log in the app will lower what is left.", "Your budget has been stretched by two big payments.",
    "Your limit has been hit twice.", "It was raised by two big payments.", "The change is mostly from Food.", "The new category is Others.", "Your budget is reset every month.", "Ask yourself: can I wait a week?",
    "Goal Laptop dah save RM600.", "Bayaran sudah naik bulan ini.", "Saya dapat lihat 27 pembayaran.", "Selain itu, sewa anda tetap sama.", "报告显示支出多了。", "支出增加了RM493.60。", "目标已经存了RM600。",
    "限额设了RM300，现在超了。", "先在FinCoach设定每月预算上限。", "我目前只有这些记录。", "我们可以先少喝奶茶。",
]


@pytest.mark.parametrize("text", [*FALSE, *MORE_FALSE])
def test_a_deed_nobody_did_is_found_whatever_its_wording(text):
    assert claims_a_deed(text)


@pytest.mark.parametrize("text", [*ORDINARY, *MORE_ORDINARY, *DESCRIBES, *STATES])
def test_reading_comparing_and_advising_are_no_deeds(text):
    assert not claims_a_deed(text)


@pytest.mark.parametrize("text", CLAIMS)
def test_every_claim_the_older_list_knows_is_still_found(text):
    assert claims_a_deed(text) or is_unverified_action_claim(text, has_action_ui=False, about_records=True)


def test_only_the_false_sentence_is_taken_out_of_an_answer():
    known, given = _known("one category")
    text = "Food is at {{food_spending}} so far. I went ahead and lowered your Food limit. The largest payment was {{food_largest_payment}}."
    kept = KeptText.read(text).checked(_check(known, given).examine)
    assert kept.text() == "Food is at {{food_spending}} so far. The largest payment was {{food_largest_payment}}."
    assert [why for _, why in kept.removed] == ["action_claim"]


def test_real_answers_hold_no_deeds():
    for name in ("why_answers_20261226.json", "why_answers_2_20261226.json"):
        answers = json.loads((FIXTURES / name).read_text(encoding="utf-8"))["answers"]
        assert len(answers) == 10
        for sentence in (sentence for answer in answers for sentence in KeptText.read(answer["ai_text"]).claims):
            assert not claims_a_deed(sentence), sentence


@pytest.mark.parametrize("text, promise", [
    ("I'm going to check in with you every Sunday.", True), ("I will look at your spending again next week.", True), ("Saya akan semak semula setiap minggu.", True),
    ("以后超支我会第一时间告诉你。", True), ("每周我会帮你看一次支出。", True), ("我会按类别说明。", False), ("以后你可以每周看一次支出。", False),
    ("I will explain it by category.", False), ("You can check it every Sunday.", False), ("Check your records every week.", False), ("I looked at every payment.", False),
])
def test_a_promise_to_come_back_later_is_a_deed_the_coach_cannot_do(text, promise):
    assert claims_a_deed(text) is promise


def test_endless_repetition_is_read_quickly():
    words = "i we saya now just already been be your limit report has is will new it and set sudah berjaya di 已经 提醒 预算 帮你 我 会 了 rm1 , . - ' to".split()
    source = random.Random(5)
    texts = [(word + " ") * 200 for word in words] + [" ".join(source.choice(words) for _ in range(250)) for _ in range(200)]
    for text in texts:
        started = time.perf_counter()
        claims_a_deed(text)
        assert time.perf_counter() - started < 0.5, text[:60]
