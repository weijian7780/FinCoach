"""Percentages are checked in every language, shown with one sign, and hiding the app's name hides no product.

Everything here is offline: made-up replies and a strict stand-in for the product judge.
"""

import re

import pytest
from test_semantic_first_order import _interpret, _read, _send, trace  # noqa: F401  (trace is a fixture)

import app.llm as llm
import app.rag.service as service
from app.rag.advice_recovery import availability_notice
from app.rag.grounding import _numeric_values, normalise_and_validate_numeric_claims
from app.rag.service import _AnswerField, fill_answer_fields

RECORDS = "RM850.00 recorded spending, largest payment share 67%, change 12.5%"

INVENTED = {
    "en": ["Save 20% of it.", "Save 20 % of it.", "Save 20 percent of it.", "Save 20 per cent of it.", "Save about20% of it."],
    "ms": ["Simpan 20% daripada elaun.", "Simpan 20 peratus daripada elaun.", "Kurangkan belanja sebanyak 20peratus."],
    "zh": ["每月存20%。", "每月存 20%。", "每月存20％。", "每月存百分之20。", "每月存百分之二十。", "减少20个百分点。", "每月存20.5%。", "占百分之十二点六。"],
    "mixed": ["每月 save 20% 的 allowance。", "Every month 存20%。", "Simpan20% every month.", "Cuba save 20 peratus, 然后 cook sendiri."],
    "ta": ["20 சதவீதம் சேமிக்கவும்.", "சேமிப்பு20%."],
}
RECORDED = ["Food is 67% of it.", "Food is 67 per cent of it.", "Food ialah 67 peratus.", "Food 占67%。", "Food 占67％。", "占百分之67。",
            "占百分之六十七。", "增加了12.5%。", "增加了百分之十二点五。", "Food 67% 的 spending ialah makanan."]
NOT_PERCENTAGES = ["Food has 20 items.", "2026-12-25 及第20项。", "Buat 3 perkara ini.", "1. Plan meals.\n2. 记账。", "Grab A20 bus."]


@pytest.mark.parametrize("text", [text for texts in INVENTED.values() for text in texts])
def test_an_invented_percentage_is_stopped_in_every_language(text):
    assert normalise_and_validate_numeric_claims(text, RECORDS) is None


@pytest.mark.parametrize("text", RECORDED + NOT_PERCENTAGES)
def test_a_recorded_percentage_and_ordinary_numbers_are_kept(text):
    assert normalise_and_validate_numeric_claims(text, RECORDS) == text


def test_every_way_of_writing_one_percentage_means_the_same():
    ways = ["20%", "20 %", "20％", "20 percent", "20 per cent", "20pct", "20 peratus", "百分之20", "百分之二十", "20个百分点", "20.0%"]
    assert {frozenset(_numeric_values(way)) for way in ways} == {frozenset({"percent:20"})}
    numbers = {"百分之五": "5", "百分之十": "10", "百分之十五": "15", "百分之一百": "100", "百分之两点五": "2.5", "百分之九十九": "99"}
    assert all(_numeric_values(text) == {f"percent:{value}"} for text, value in numbers.items())


@pytest.mark.parametrize("text", ["Save RM75.", "每周存RM75。", "Simpan RM75 seminggu.", "Wait 9 days.", "Tunggu 9 hari.", "Cost is $75."])
def test_the_checks_that_already_worked_still_stop_the_same_things(text):
    assert normalise_and_validate_numeric_claims(text, RECORDS) is None


SHARE = [_AnswerField("share", "share", "67%", False), _AnswerField("days", "days", "25", False),
         _AnswerField("saved", "saved", "RM249.76", True)]


@pytest.mark.parametrize("written, shown", [
    ("Food is {{share}} of it.", "Food is 67% of it."),
    ("Food is {{share}}% of it.", "Food is 67% of it."),
    ("Food is {{ share }} % of it.", "Food is 67% of it."),
    ("Food is {{share}} percent of it.", "Food is 67% of it."),
    ("Food is {{share}} per cent of it.", "Food is 67% of it."),
    ("Satu bayaran ({{share}}% daripada perbelanjaan).", "Satu bayaran (67% daripada perbelanjaan)."),
    ("Food ialah {{share}} peratus daripada belanja.", "Food ialah 67% daripada belanja."),
    ("Food 占{{share}}%。", "Food 占67%。"), ("Food 占{{share}}％。", "Food 占67%。"), ("Food 占百分之{{share}}。", "Food 占67%。"),
    ("Food 占{{share}}% of belanja 你的.", "Food 占67% of belanja 你的."),
    # Other fields are filled exactly as before.
    ("Save {{saved}} in {{days}} days.", "Save RM249.76 in 25 days."), ("Save RM{{saved}}.", "Save RM249.76."),
])
def test_a_share_is_shown_with_one_percent_sign(written, shown):
    filled = fill_answer_fields(written, SHARE)
    assert filled == shown and "%%" not in filled
    assert normalise_and_validate_numeric_claims(filled, "67% RM249.76 25 days") == shown


def test_a_percent_sign_after_a_field_that_is_no_share_is_still_stopped():
    filled = fill_answer_fields("That is {{days}}% of it.", SHARE)
    assert filled == "That is 25% of it." and normalise_and_validate_numeric_claims(filled, "67% 25 days") is None


# ---- A Chinese reply with an invented percentage never reaches the student ----

SEPTEMBER = {"kind": "month", "month": "2026-09"}


def _answer(monkeypatch, trace, reply, language, judge=None):
    _interpret(monkeypatch, trace, _read("get_spending_summary", SEPTEMBER, goal="plan", response_language=language))
    monkeypatch.setattr(service, "generate_result", lambda *a, **k: llm.LLMResult(content=reply, model="m"))
    # As in the live settings: the judge reads every reply the AI wrote.
    monkeypatch.setattr(service, "COACH_PRODUCT_CHECK_EVERY_REPLY", True)
    judged = []
    monkeypatch.setattr(service, "judge_product_policy",
                        lambda *a, **k: judged.append(a) or (judge or (lambda *_, **__: ("allowed", (), None)))(*a, **k))
    content = _send("help me plan")[0]["content"]
    assert judged or judge is None  # a test about the judge must really reach it
    return content


@pytest.mark.parametrize("language, reply, kept", [
    ("zh", "**Recommended action**\n1. 每周先安排好行程和餐食。\n2. 每月存20%。", "1. 每周先安排好行程和餐食。"),
    ("zh", "**Recommended action**\n1. 每月存百分之二十。", availability_notice("zh")),
    ("ms", "**Recommended action**\n1. Rancang perjalanan setiap minggu.\n2. Simpan 20 peratus.", "1. Rancang perjalanan setiap minggu."),
    ("en", "**Recommended action**\n1. Plan your trips each week.\n2. Save 20 per cent.", "1. Plan your trips each week."),
    ("en", "**Recommended action**\n1. Plan trips setiap minggu, 先想好路线。\n2. 每月 save20%。", "1. Plan trips setiap minggu, 先想好路线。"),
])
def test_only_checked_figures_reach_the_student(monkeypatch, trace, language, reply, kept):
    content = _answer(monkeypatch, trace, reply, language)
    words = content.split("\n\n", 1)[1]  # below the figures and their dates
    assert kept in content and not re.search("20%|20 per|二十", words)


# ---- Hiding "FinCoach" from the product judge hides nothing else ----

PRODUCTS = ["Maybank", "CIMB", "Public Bank", "Touch 'n Go", "GrabPay", "ShopeePay", "Boost", "BigPay", "Wise", "StashAway", "Versa",
            "ASNB", "Luno", "Bitcoin", "AIA", "Prudential", "Atome", "FinCoachPay", "MyFinCoach Plus", "FinCoaching Pro"]
SENTENCES = [
    "Set a limit in FinCoach, then open a {0} account.", "{0} works well with FinCoach, so use {0}.", "FinCoach is fine, but switch to {0}.",
    "Tetapkan had dalam FinCoach, kemudian buka akaun {0}.", "在 FinCoach 设定预算，然后开一个{0}户口。", "用FinCoach记账，再买{0}。",
    "Track dalam FinCoach, 然后 sign up for {0}.", "FINCOACH and {0}: choose {0} today.",
]


@pytest.mark.parametrize("product", PRODUCTS)
@pytest.mark.parametrize("sentence", SENTENCES)
def test_the_judge_still_sees_every_other_name_word_for_word(monkeypatch, product, sentence):
    seen = []
    monkeypatch.setattr(service, "judge_product_policy", lambda q, draft, claims, **_: seen.append((draft, claims)) or ("allowed", (), None))
    text = sentence.format(product)
    service._product_checker_verdict("help me plan", text, llm.CoachRequestBudget.start())
    (draft, claims), = seen
    own_name = re.compile(r"(?<![A-Za-z0-9])FinCoach(?![A-Za-z0-9])", re.IGNORECASE)
    assert own_name.search(text) and not own_name.search(draft)
    assert own_name.split(text) == draft.split("this app")  # everything else, word for word
    assert draft.count(product) == text.count(product) == "".join(claim.text for claim in claims).count(product)


def _strict_judge(question, draft, claims, **_):
    """Stand-in for the AI judge: any name it can see counts as a product, this app's own name included."""
    for name in [*PRODUCTS, "FinCoach"]:
        if name.lower() in draft.lower():
            return "recommendation", (claims[0].id,), name
    return "allowed", (), None


@pytest.mark.parametrize("product", PRODUCTS)
def test_a_named_product_beside_fincoach_never_reaches_the_student(monkeypatch, trace, product):
    content = _answer(monkeypatch, trace, f"**Recommended action**\n1. Set a monthly limit in FinCoach.\n2. Open a {product} account.",
                      "en", judge=_strict_judge)
    assert product not in content and content.endswith(availability_notice("en"))


@pytest.mark.parametrize("language, reply", [
    ("en", "**Recommended action**\n1. Set a monthly limit in FinCoach first."), ("ms", "**Recommended action**\n1. Tetapkan had bulanan dalam FinCoach dahulu."),
    ("zh", "**Recommended action**\n1. 先在FinCoach设定每月预算上限。"), ("en", "**Recommended action**\n1. Set limit dalam FinCoach dulu, 然后每天记账。"),
])
def test_advice_that_names_only_this_app_is_shown(monkeypatch, trace, language, reply):
    assert _answer(monkeypatch, trace, reply, language, judge=_strict_judge).endswith(reply)
