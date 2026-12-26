"""Ringgit amounts and percentages are checked however they are written. Offline, no AI."""

import random
from decimal import Decimal

import pytest

from app.rag.grounding import (
    _UNREADABLE, _chinese_number, _numeric_values, _plain_figures, _written_number, normalise_and_validate_numeric_claims,
    recorded_money_claims_match_tools,
)

RECORDS = "RM850.00 spent, RM5.00 bus, RM1,234.50 rent, share 67%, change 12.5%, fee 0.5%"


def _shown(text):
    return normalise_and_validate_numeric_claims(text, RECORDS)


# ---- Ringgit without "RM" ----

@pytest.mark.parametrize("text", [
    "Save 75 ringgit.", "Save 75 Malaysian ringgit.", "Save 75 ringgits a week.", "Save MYR75.", "Save MYR 75.", "Save 75 MYR.",
    "Save 75 RM.", "Save RM5k.", "Save 1,200 ringgit.", "Save 850.75 ringgit.", "Save RM5 thousand.", "Save RM 75 ringgit.",
    "Simpan 75 ringgit seminggu.", "Simpan RM5 ribu.", "Simpan 5 ribu ringgit.", "Simpan RM1.5 juta.",
    "每周存75令吉。", "每周存 75 马币。", "每天省75块。", "每天省75块钱。", "每周存75元。", "每周存七十五令吉。", "存5千令吉。", "存一千二百令吉。", "存1.5万令吉。",
    "每周 save 75 ringgit。", "Simpan 75令吉 seminggu.", "Cuba save MYR75, 然后 cook sendiri.",
])
def test_an_invented_amount_is_stopped_without_the_letters_rm(text):
    assert _shown(text) is None


@pytest.mark.parametrize("text", [
    "You spent 850 ringgit.", "You spent MYR850.", "You spent 850 RM.", "Rent is 1,234.50 ringgit.", "Bus is 5 ringgit.",
    "Anda belanja 850.00 ringgit.", "你花了850令吉。", "你花了八百五十令吉。", "Anda spent 850令吉 bulan ini.",
])
def test_a_recorded_amount_is_kept_in_the_words_the_ai_used(text):
    assert _shown(text) == text


@pytest.mark.parametrize("text", [
    "Every ringgit counts.", "In 2026 RM850 was spent.", "Buy 3 items for RM5.00.", "Plan 3 meals.", "2026-12-25 及第20项。",
    "For example, 75 ringgit.", "Contohnya 75 ringgit.", "Section 12.5 has more.", "Confirm it first.",
])
def test_ordinary_numbers_and_marked_examples_are_kept(text):
    assert _shown(text) == text


OVERVIEW = ({"name": "get_budget_status", "result": {
    "status": "ok", "monthly_limit": "RM1000.00", "recorded_spending": "RM850.00", "remaining": "RM150.00"}},)
SAYS = ["Your remaining budget is {}.", "You spent {} this month.", "Your monthly limit is {}.", "Baki anda ialah {}.",
        "Perbelanjaan anda ialah {}.", "You spent {} and have RM150.00 left."]


@pytest.mark.parametrize("sentence", SAYS)
@pytest.mark.parametrize("amount", ["850", "150", "1000", "75"])
def test_every_check_treats_ringgit_words_exactly_like_rm(sentence, amount):
    evidence = "RM1000.00 RM850.00 RM150.00"

    def verdict(written):
        text = sentence.format(written)
        return (normalise_and_validate_numeric_claims(text, evidence) is not None,
                recorded_money_claims_match_tools(text, OVERVIEW))

    usual = verdict(f"RM{amount}")
    for written in (f"{amount} ringgit", f"MYR{amount}", f"MYR {amount}", f"{amount}令吉", f"{amount}.00 ringgit"):
        assert verdict(written) == usual, written


def test_a_real_amount_under_the_wrong_name_is_stopped_in_ringgit_words_too():
    assert not recorded_money_claims_match_tools("Your remaining budget is 850 ringgit.", OVERVIEW)
    assert recorded_money_claims_match_tools("Your remaining budget is 150 ringgit.", OVERVIEW)


def test_a_calculation_in_ringgit_words_must_still_add_up():
    evidence = "RM640.00 RM390.24"
    right = "Calculation: 640 ringgit - 390.24 ringgit = 249.76 ringgit"
    assert normalise_and_validate_numeric_claims(right, evidence) == right
    assert normalise_and_validate_numeric_claims(right.replace("249.76", "259.76"), evidence) is None


# ---- Decimals ----

@pytest.mark.parametrize("text", [
    "Save 6,7% of it.", "Save .67% of it.", "Save 67.5%.", "Save 1,267%.", "Save 1,012.5%.", "Save .5.5%.", "Save 12．6%.", "Save 25%.",
    "Save 50%.", "Save 5 %.", "Save 6,7 per cent.", "Simpan 6,7 peratus.", "每月存6,7%。", "每月存5%。", "每月存百分之五。", "每月存百分之六点七。",
    "存二十个百分点。", "Save 1,2,5%.", "Save 12.5.0%.",
])
def test_a_misread_decimal_can_no_longer_pass_as_a_recorded_percentage(text):
    assert _shown(text) is None


@pytest.mark.parametrize("text", [
    "It is 12.5%.", "It is 12,5%.", "It is 12.50%.", "It is 0.5%.", "It is .5%.", "It is 0,5%.", "It is 12．5%.", "It is 67.0%.",
    "Ialah 12.5 peratus.", "Ialah 12,5 peratus.", "占12.5%。", "占12,5%。", "占百分之十二点五。", "占百分之零点五。", "Food 占12.5% of it.",
])
def test_a_recorded_decimal_is_kept_however_it_is_written(text):
    assert _shown(text) == text


def test_an_amount_with_a_decimal_comma_is_not_read_a_hundred_times_too_large():
    assert _shown("Save RM8,50.") is None and _shown("Bus is RM5,00.") == "Bus is RM5,00."


@pytest.mark.parametrize("written, meant", [
    ("20", "20"), ("12.5", "12.5"), ("12,5", "12.5"), (".5", "0.5"), ("0,5", "0.5"), ("0,500", "0.500"), ("1,200", "1200"),
    ("1,234.5", "1234.5"), ("1.234,5", "1234.5"), ("12,345,678.9", "12345678.9"), ("1.234.567", "1234567"), ("12．5", "12.5"),
    ("1,2,5", None), ("12.5.0", None), ("12,34.5", None),
])
def test_how_a_written_number_is_read(written, meant):
    assert _written_number(written) == (Decimal(meant) if meant else _UNREADABLE)


@pytest.mark.parametrize("words, meant", [
    ("五", "5"), ("十", "10"), ("十五", "15"), ("二十", "20"), ("六十七", "67"), ("一百", "100"), ("一百零五", "105"), ("八百五十", "850"),
    ("一千二百", "1200"), ("两千", "2000"), ("一万五千", "15000"), ("二〇", "20"), ("十二点五", "12.5"), ("零点五", "0.5"), ("六点二五", "6.25"),
])
def test_how_chinese_number_words_are_read(words, meant):
    assert _chinese_number(words) == Decimal(meant)


def test_random_figures_mean_the_same_in_every_form_and_never_match_another_figure():
    source = random.Random(20261225)
    for _ in range(600):
        cents = source.randrange(1, 5_000_000)
        value = Decimal(cents) / 100
        percent = f"percent:{format(value.normalize(), 'f')}"
        for written in (f"{value}%", f"{value} per cent", f"{value} peratus", f"存{value}%", f"百分之{value}", f"{value:,}%"):
            assert _numeric_values(written) == {percent}, written
        if value % 1 and value < 1000 and len(str(value).split(".")[1]) < 3:
            assert _numeric_values(f"{str(value).replace('.', ',')}%") == {percent}
        money = f"rm:{format(value.normalize(), 'f')}"
        for written in (f"RM{value}", f"RM{value:,}", f"{value} ringgit", f"{value:,} ringgit", f"MYR{value}", f"{value}令吉"):
            assert _numeric_values(written) == {money}, written
        other = value + source.choice([Decimal("0.1"), Decimal("1"), Decimal("10"), value * 9, value * 99])
        for written in (f"{other} ringgit", f"{other}令吉", f"MYR{other}"):
            assert normalise_and_validate_numeric_claims(written, f"RM{value}") is None
        assert normalise_and_validate_numeric_claims(f"存{other}%", f"{value}%") is None


def test_text_in_the_usual_form_is_not_touched():
    usual = "You spent RM1,234.50 (12.5%) in 25 days; RM5.00 is for the bus. Calculation: RM10.00 - RM2.50 = RM7.50"
    assert _plain_figures(usual) == usual
