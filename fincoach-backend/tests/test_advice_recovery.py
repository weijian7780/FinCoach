"""Advice that fails the safety checks: keep the safe tips; when none is left, show figures and say so.

Since Version C.1 no advice is ready-made: only the AI writes it, for this user's records. No AI is called here."""

import json
import re
from pathlib import Path

import pytest
from test_semantic_first_order import _interpret, _read, _send, trace  # noqa: F401  (trace is a fixture)

import app.llm as llm
import app.rag.service as service
from app.rag.action_policy import ground_disabled_action_offer
from app.rag.advice_recovery import availability_notice, no_step_notice
from app.rag.grounding import contains_specific_product_recommendation, normalise_and_validate_numeric_claims
from app.rag.kept_text import KeptText

REAL_TEXTS = json.loads((Path(__file__).parent / "fixtures" / "coach_advice_texts.json").read_text(encoding="utf-8"))
LANGUAGES = ["en", "ms", "zh"]


def _supported(text):
    return normalise_and_validate_numeric_claims(text, "RM850.00 recorded spending")


# ---- One sentence has an unsupported amount: the other sentences stay ----

def _kept(text):
    def examine(sentence, topic, advice):
        return None if _supported(sentence) else "unknown_amount", topic, None
    return KeptText.read(text).checked(examine)


def test_only_the_tip_with_an_invented_amount_goes():
    kept = _kept(
        "**Insight**\nTransport is your largest category.\n\n**Recommended action**\n1. **Plan trips weekly** and combine "
        "errands.\n2. Put RM75 aside every Friday.\n3. **Watch food** so small buys do not add up.\n\n"
        "**Educational guidance**\nThis is educational guidance, not licensed financial advice.")
    assert kept.text() == (
        "**Insight**\nTransport is your largest category.\n\n**Recommended action**\n1. **Plan trips weekly** and combine "
        "errands.\n2. **Watch food** so small buys do not add up.\n\n"
        "**Educational guidance**\nThis is educational guidance, not licensed financial advice.")


@pytest.mark.parametrize("line, left", [
    # What leans on the bad sentence goes with it ...
    ("- Plan your meals each week. RM60 is realistic. That would help a lot.", "- Plan your meals each week."),
    # ... and an independent sentence after it stays (before Version C it was lost too).
    ("- Plan your meals each week. RM60 is realistic. Cook at home on weekdays.", "- Plan your meals each week. Cook at home on weekdays."),
    # The bold instruction still makes sense without its invented amount.
    ("- **Set a monthly budget limit** — RM300 would suit you.", "- **Set a monthly budget limit.**"),
    ("- **Tetapkan had bajet bulanan** — RM300 sesuai untuk anda.", "- **Tetapkan had bajet bulanan.**"),
    ("- Rancang perjalanan setiap minggu. Simpan 20% daripada elaun.", "- Rancang perjalanan setiap minggu."),
    ("- 每周先安排好行程和餐食。记得记账。每周存 RM75。", "- 每周先安排好行程和餐食。记得记账。"),
    # An amount from the records, or one clearly marked as an example, was always fine.
    ("- Your RM850.00 is mostly transport, so plan trips first.", None),
    ("- Set aside a fixed amount, for example RM50, on allowance day.", None),
])
def test_what_is_left_of_one_tip(line, left):
    assert _kept(f"**Recommended action**\n{line}").text() == f"**Recommended action**\n{left or line}"


@pytest.mark.parametrize("text", [
    "**Recommended action**\n1. Save RM75 a week.\n2. Cut food by 15%.",
    "**Recommended action**\n1. **Save:** RM75 a week.", "Save RM75 a week.", "", "**Recommended action**",
])
def test_nothing_is_kept_when_no_whole_tip_is_left(text):
    assert _kept(text).text() == "" and not service._stands_alone(_kept(text), "advise")


def test_an_observation_alone_is_not_advice():
    kept = _kept("**Insight**\nTransport is your largest category.\n\n**Recommended action**\n1. Save RM75 a week.")
    assert not service._stands_alone(kept, "advise")
    # The AI's observation stays; the heading of the lost steps goes, and nobody makes up a step.
    assert kept.text() == "**Insight**\nTransport is your largest category."


def test_plain_text_without_headings_is_recovered_too():
    assert _kept("Plan your trips each week. Keep RM75 for food.").text() == "Plan your trips each week."


@pytest.mark.parametrize("text", REAL_TEXTS)
def test_an_invented_amount_in_any_line_of_real_advice_never_gets_through(text):
    lines = text.split("\n")
    assert _kept(text).claims  # real advice without amounts is kept
    for number, line in enumerate(lines):
        if not line.strip() or re.match(r"^\*\*[A-Za-z ]+\*\*$", line.strip()):
            continue
        for bad in (" Aim for RM999.", " Cut it by 99%.", " Do this for 99 days."):
            kept = _kept("\n".join([*lines[:number], line + bad, *lines[number + 1:]])).text()
            assert "99" not in kept and normalise_and_validate_numeric_claims(kept or "none", "")
            untouched = [other for other in lines if other.startswith("- ") and other != line]
            assert all(other in kept for other in untouched)


# ---- Nothing usable is left ----

def test_the_product_check_never_sees_the_name_of_this_app_but_sees_every_other_name(monkeypatch):
    seen = []
    monkeypatch.setattr(service, "judge_product_policy",
                        lambda question, draft, claims, **_: seen.append((question, draft, claims)) or ("allowed", (), None))
    verdict = service._product_checker_verdict(
        "is FinCoach enough?", "Set a limit in FinCoach. Open a Maybank account for RM50.", llm.CoachRequestBudget.start())
    (question, draft, claims), = seen
    assert verdict == "allowed" and "fincoach" not in (question + draft + "".join(c.text for c in claims)).lower()
    assert draft == "Set a limit in this app. Open a Maybank account for [number]." or "Maybank" in draft


@pytest.mark.parametrize("language", [*LANGUAGES, "ta", None])
def test_the_honest_lines_hold_no_amount_no_product_no_offer_and_no_advice(language):
    for sentence in (availability_notice(language), no_step_notice(language)):
        assert not re.search(r"\d|RM|%|\*\*", sentence) and not contains_specific_product_recommendation(sentence)
        assert ground_disabled_action_offer(sentence) == sentence
        assert not re.search(r"\b(?:save|cook|bus|borrow|review|budget)\b", sentence, re.IGNORECASE)


# ---- The whole answer, with made-up AI replies ----

SEPTEMBER = {"kind": "month", "month": "2026-09"}
GOOD = "**Recommended action**\n1. **Plan trips weekly** and combine errands."


def _answer(monkeypatch, trace, reply, *, goal="plan", operation="get_spending_summary", language="en", verdict="allowed"):
    _interpret(monkeypatch, trace, _read(operation, SEPTEMBER, goal=goal, response_language=language))
    calls = []

    def write(prompt, **_):
        calls.append(prompt)
        if isinstance(reply, Exception):
            raise reply
        return reply if isinstance(reply, llm.LLMResult) else llm.LLMResult(content=reply, model="m")

    monkeypatch.setattr(service, "generate_result", write)
    monkeypatch.setattr(service, "_product_backstop_verdict", lambda *a, **k: verdict)
    monkeypatch.setattr(service, "COACH_PRODUCT_CHECK_EVERY_REPLY", True)
    monkeypatch.setattr(service, "judge_product_policy", lambda *a, **k: (verdict, (), None, ()))
    message, _ = _send("help me plan")
    return message, calls


FACTS = "Recorded expenses from 2026-09-01 to 2026-09-30: RM350.00 across 2 transaction(s). Highest category: Transport (RM250.00)."


def test_good_advice_is_shown_exactly_as_the_ai_wrote_it(monkeypatch, trace):
    message, calls = _answer(monkeypatch, trace, GOOD)
    assert message["content"] == f"{FACTS}\n\n{GOOD}" and message["model"] == "m" and len(calls) == 1


def test_the_safe_tips_of_rejected_advice_are_shown(monkeypatch, trace):
    message, calls = _answer(monkeypatch, trace, GOOD + "\n2. Put RM75 aside every Friday.")
    assert message["content"] == f"{FACTS}\n\n{GOOD}" and len(calls) == 1


@pytest.mark.parametrize("language", LANGUAGES)
@pytest.mark.parametrize("reply", [
    "**Recommended action**\n1. Save RM75 a week.", TimeoutError("slow"), "", "NONE",
    llm.LLMResult(content="**Recommended action**\n1. **Plan trips", model="m", finish_reason="length"),
])
def test_missing_or_wholly_invalid_advice_leaves_the_figures_and_says_so(monkeypatch, trace, reply, language):
    message, calls = _answer(monkeypatch, trace, reply, language=language)
    # The figures, what they show for this user, and that a personal explanation is missing. No tip.
    assert message["content"].startswith(FACTS + "\n\n") and message["content"].endswith("\n\n" + availability_notice(language))
    assert "RM250.00" in message["content"][len(FACTS):] and "Recommended action" not in message["content"]
    assert "RM75" not in message["content"] and len(calls) == 1  # no second AI call


def test_advice_cut_off_in_the_middle_keeps_its_finished_sentences(monkeypatch, trace):
    message, calls = _answer(monkeypatch, trace, llm.LLMResult(content=GOOD + "\n2. Then you could", model="m", finish_reason="length"))
    assert message["content"] == f"{FACTS}\n\n{GOOD}" and message["model"] == "m" and len(calls) == 1


@pytest.mark.parametrize("verdict", ["unavailable", "uncertain", "recommendation"])
def test_advice_stopped_by_the_product_check_leaves_the_figures(monkeypatch, trace, verdict):
    message, _ = _answer(monkeypatch, trace, GOOD, verdict=verdict)
    assert message["content"].startswith(FACTS) and message["content"].endswith(availability_notice("en")) and "Plan trips weekly" not in message["content"]


def test_a_plain_question_still_gets_only_the_figures(monkeypatch, trace):
    message, _ = _answer(monkeypatch, trace, "You could save RM75 a week.", goal="show")
    assert message["content"] == FACTS


def test_a_why_question_gets_a_reason_and_never_advice(monkeypatch, trace):
    message, calls = _answer(monkeypatch, trace, "You could save RM75 a week.", goal="explain")
    assert message["content"].startswith(FACTS + "\n\nTransport is your biggest cost")
    assert "RM75" not in message["content"] and "Recommended action" not in message["content"] and len(calls) == 1


def test_a_savings_plan_whose_text_is_rejected_twice_leaves_the_estimate(monkeypatch, trace):
    message, calls = _answer(monkeypatch, trace, "Save RM75 a week.", operation="predict_savings")
    assert "RM75" not in message["content"] and message["content"].endswith(availability_notice("en")) and len(calls) == 2
    shown, _ = _answer(monkeypatch, trace, "Save RM75 a week.", operation="predict_savings", goal="show")
    assert availability_notice("en") not in shown["content"] and shown["content"] in message["content"]


def test_a_right_insight_stays_when_every_step_had_to_go(monkeypatch, trace):
    message, _ = _answer(monkeypatch, trace, "**Insight**\nTransport is your biggest cost.\n\n**Recommended action**\n1. Save RM75 a week.")
    assert message["content"] == f"{FACTS}\n\n**Insight**\nTransport is your biggest cost.\n\n{no_step_notice('en')}"
