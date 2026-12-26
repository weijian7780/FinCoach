"""Every answer about the user's records gets the same one check by meaning, and nothing ready-made fills a gap.
The coach runs with all its real code; only the AI companies are pretend. Offline, no AI."""

import json
import re

import pytest
from made_up_students import records, second_student
from pretend_ai import CHECK, READ, WRITE, CutOff, PretendAI, judged, reading
from test_record_relations import _student

import app.rag.service as service
from app.rag.advice_recovery import availability_notice, no_step_notice

NOTICES = {language: (availability_notice(language), no_step_notice(language)) for language in ("en", "ms", "zh")}
GOALS = {"kind": "default"}


def _ask(monkeypatch, read, reply, check=None, *, question="why is that", rows=None):
    ai = PretendAI(monkeypatch, {READ: read, WRITE: reply, CHECK: judged() if check is None else check})
    return ai.ask(question, rows=records() if rows is None else rows), ai


# Every kind of answer about the records, with a reply whose second sentence can be judged wrong.
ANSWERS = {
    "spending, explained": (reading(), "Food is {{food_spending}} of it. Everything is on track. Rent is {{rent_spending}}."),
    "one category": (reading(category="Food"), "You paid for Food {{food_payments}} times. Everything is on track. Food is over its limit."),
    "budget": (reading("get_budget_status"), "You are over your budget by {{over_budget}}. Everything is on track. Food passed its limit too."),
    "two months": (reading("get_period_comparison", period={"kind": "months", "months": ["2026-11", "2026-12"]}), "Food rose by {{food_more_than_before}}. Everything is on track. Others rose too."),
    "goals": (reading("get_savings_goals"), "You have saved {{goal_1_saved}} for Laptop. Everything is on track. {{goal_1_to_go}} is still to go."),
    "overview": (reading("get_financial_overview"), "Food is your biggest cost. Everything is on track. You are over your budget."),
    "advice": (reading(category="Food", goal="advise"), "**Insight**\nFood passed its limit. Everything is on track.\n\n**Recommended action**\n1. Cook at home twice a week.\n\n**Educational guidance**\nThis is general guidance."),
    "savings estimate": (reading("predict_savings", goal="explain"), "You will be short by {{estimated_shortfall}} this month. Everything is on track. Rent and Food took most of the money."),
    "a list of payments": (reading("search_transactions", category="Food"), "The largest Food payment was RM62.30. Everything is on track. You paid for Food 13 times."),
}


@pytest.mark.parametrize("kind", ANSWERS)
def test_every_kind_of_answer_gets_one_writer_and_one_check(monkeypatch, kind):
    read, reply = ANSWERS[kind]
    message, ai = _ask(monkeypatch, read, reply)
    assert ai.jobs() == [READ, WRITE, CHECK], ai.jobs()
    asked = ai.asked_of_the_check()
    assert set(asked) <= {"question", "record_facts", "records", "claims", "doubts"} and (asked["record_facts"] or kind == "a list of payments"), asked
    assert asked["records"].startswith("The records hold ") and "no bank balance" in asked["records"] and not any(line.startswith("The records hold") for line in asked["record_facts"].values())
    assert "Everything is on track." in [claim["text"] for claim in asked["claims"]] and "Everything is on track." in message["content"]
    assert not re.search(r"RM\s?\d|\{\{", json.dumps(asked, ensure_ascii=False)), asked  # labels instead of amounts


@pytest.mark.parametrize("kind", ANSWERS)
def test_a_sentence_that_the_check_finds_wrong_goes_and_the_rest_stays(monkeypatch, kind):
    read, reply = ANSWERS[kind]
    message, _ = _ask(monkeypatch, read, reply, judged(wrong={2: "Everything is on track"}))
    assert "on track" not in message["content"] and message["model"] == "main/model"
    whole, _ = _ask(monkeypatch, read, reply)
    assert message["content"] == whole["content"].replace("Everything is on track. ", "").replace(" Everything is on track.", "")


@pytest.mark.parametrize("kind", ANSWERS)
@pytest.mark.parametrize("check", [TimeoutError("slow"), "not JSON", judged("uncertain"), {}])
def test_without_a_clear_check_the_figures_stand_alone(monkeypatch, kind, check):
    read, reply = ANSWERS[kind]
    message, ai = _ask(monkeypatch, read, reply, check)
    assert "on track" not in message["content"] and "RM" in message["content"] and message["model"] != "main/model"
    assert ai.jobs() == [READ, WRITE, CHECK]  # the check is not asked again


@pytest.mark.parametrize("kind", ANSWERS)
def test_a_reply_that_is_cut_off_keeps_its_complete_sentences(monkeypatch, kind):
    read, reply = ANSWERS[kind]
    complete, _ = _ask(monkeypatch, read, reply)
    message, ai = _ask(monkeypatch, read, CutOff(reply + ("\n2. Then you could also" if "**" in reply else " And one more thing you should")))
    assert message["model"] == "main/model" and "one more thing" not in message["content"] and "Then you could" not in message["content"]
    assert message["content"] == complete["content"] and ai.jobs() == [READ, WRITE, CHECK]


# ---- What code was not sure of ----

DOUBTFUL = "You paid for Food {{food_payments}} times. Food rose because of the holidays. Save {{food_limit}} on Food."


def test_a_doubt_is_put_to_the_check_as_a_question(monkeypatch):
    message, ai = _ask(monkeypatch, reading(category="Food"), DOUBTFUL, judged(right=[2, 3]))
    assert ai.asked_of_the_check()["doubts"] == {"2": "Is its reason something the record facts show?", "3": "Does it call the amount what its label says?"}
    assert "doubt_answers" in ai.body(CHECK)["messages"][-1]["content"]
    assert message["content"].endswith("You paid for Food 13 times. Food rose because of the holidays. Save RM300.00 on Food.")
    _, ai = _ask(monkeypatch, *ANSWERS["budget"])  # nothing to ask: the prompt says nothing about it
    assert "doubt" not in ai.body(CHECK)["messages"][-1]["content"]


@pytest.mark.parametrize("answers", [None, {}, [], "right", {"2": "unsure", "3": None}, {"3": 1}])
def test_silence_costs_a_sentence_only_when_the_doubt_was_about_an_amount(monkeypatch, answers):
    message, _ = _ask(monkeypatch, reading(category="Food"), DOUBTFUL, {**judged(), "doubt_answers": answers})
    assert message["content"].endswith("You paid for Food 13 times. Food rose because of the holidays.")


def test_a_clear_no_takes_out_what_was_in_doubt_and_no_more(monkeypatch):
    message, _ = _ask(monkeypatch, reading(category="Food"), DOUBTFUL, {**judged(), "doubt_answers": {"2": "wrong", "3": "wrong"}})
    assert message["content"].endswith("You paid for Food 13 times. Food rose.")  # only its reason was in doubt


def test_a_yes_does_not_save_a_claim_that_is_proved_wrong(monkeypatch):
    message, _ = _ask(monkeypatch, reading(category="Food"), DOUBTFUL, judged(wrong={3: "Save"}, right=[2, 3]))
    assert message["content"].endswith("You paid for Food 13 times. Food rose because of the holidays.")


# ---- No crossing out without proof ----

STORY = "Food is over its limit. You paid for it more often: {{food_payments}} times now, {{food_payments_before}} times in November. Your payments were small, so a few trips add up fast."


@pytest.mark.parametrize("accused", [[1, 2, 3], [{"id": 2}], [{"id": 2, "fact": 99}], [{"id": 2, "fact": "five"}], [{"id": 2, "words": ""}], [{"id": 2, "words": "the festive season"}], [{"id": 9, "words": "Food"}],
                                     "all of them", {"2": "wrong"}, None, [{"id": "two", "words": "more often"}], [None, [2]]])
def test_an_accusation_without_a_valid_proof_removes_nothing(monkeypatch, accused):
    message, _ = _ask(monkeypatch, reading(category="Food"), STORY, {**judged(), "wrong_claims": accused})
    assert message["content"].endswith("Food is over its limit. You paid for it more often: 13 times now, 7 times in November. Your payments were small, so a few trips add up fast.")


def test_a_record_fact_is_no_proof_against_figures_that_code_has_recognised(monkeypatch):
    reply = "Food passed its limit by {{food_over_limit}}. It is a busy month."
    message, _ = _ask(monkeypatch, reading(category="Food"), reply, judged(wrong={1: ("passed", 1), 2: ("busy month", 1)}))
    assert message["content"].endswith("Food passed its limit by RM53.20.")  # the second sentence holds nothing that code could prove


@pytest.mark.parametrize("sentence, held", [
    ("Food passed its limit by {{food_over_limit}}.", True), ("You are {{over_budget}} over your {{monthly_budget}} budget.", True), ("Food took {{food_spending}}, up {{food_more_than_before}}.", True), ("Food 花了{{food_spending}}，多了{{food_more_than_before}}。", True),
    ("Food took {{food_spending}}, so eating out is your habit.", False), ("That {{food_largest_payment}} Food payment was for a gift.", False), ("Your spending has not reached the {{monthly_budget}} budget yet.", False), ("Food used to cost {{food_spending}}.", False),
    ("{{total_spending}} has gone into Laptop so far.", False), ("That is 6 payments more than last week.", False), ("Food took {{food_spending}} because of a party.", False), ("Food took it all.", False), ("You are over your budget.", False),
    ("Food went up by {{total_spending_change_percent}}.", False), ("That is most of your {{monthly_budget}}.", False),
    ("Your income was higher before, and Food took {{food_spending}}.", False), ("Laptop took {{total_spending}} of your spending.", False), ("Food 花了{{food_spending}}，都是请客。", False),
])
def test_only_a_sentence_of_nothing_but_recognised_figures_is_held_against_a_record_fact(sentence, held):
    _, check = _student(records(), "get_financial_overview")
    check.examine(sentence, frozenset(), False)
    assert (sentence in check.proven) == held


def test_only_the_wrong_end_of_a_sentence_goes(monkeypatch):
    reply = "Food rose by {{food_more_than_before}}, so your birthday party was expensive. You paid for it {{food_payments}} times."
    message, _ = _ask(monkeypatch, reading(category="Food"), reply, judged(wrong={1: "your birthday party was expensive"}))
    assert message["content"].endswith("Food rose by RM148.20. You paid for it 13 times.")
    message, _ = _ask(monkeypatch, reading(category="Food"), "Food took {{food_spending}}, which is still inside the plan. You paid for it {{food_payments}} times.", judged(wrong={1: ("still inside the plan", 1)}))
    assert message["content"].endswith("Food took RM353.20. You paid for it 13 times.")  # a record fact and the words it proves wrong
    message, _ = _ask(monkeypatch, reading(category="Food"), "Your birthday party made Food rise by {{food_more_than_before}}. You paid for it {{food_payments}} times.", judged(wrong={1: "Your birthday party"}))
    assert "birthday" not in message["content"] and "You paid for Food" not in message["content"] and "13" in message["content"]


def test_the_check_is_told_what_counts_as_proof(monkeypatch):
    _, ai = _ask(monkeypatch, *ANSWERS["budget"])
    prompt, asked = ai.body(CHECK)["messages"][-1]["content"], ai.asked_of_the_check()
    assert '{"id": 3, "words": "the disputed words", "why": "opposite", "fact": 5, "fact_says": "the words of fact 5 that say the opposite", "decision": "contradicted"}' in prompt and "each with its proof" in prompt and "copied exactly" in prompt
    assert list(asked["record_facts"]) == [str(number) for number in range(1, len(asked["record_facts"]) + 1)]  # so that a fact can be named


def test_only_the_reason_goes_when_only_the_reason_is_wrong(monkeypatch):
    message, _ = _ask(monkeypatch, reading(category="Food"), "Food rose by {{food_more_than_before}} because of the holidays. You paid for it {{food_payments}} times.", judged(wrong={1: "the holidays"}))
    assert message["content"].endswith("\n\nFood rose by RM148.20. You paid for it 13 times.")


def test_without_a_second_check_a_doubt_counts_as_wrong(monkeypatch):
    ai = PretendAI(monkeypatch, {READ: reading(category="Food"), WRITE: "You paid for Food {{food_payments}} times. Food rose because of the holidays."})
    monkeypatch.setattr(service, "COACH_PRODUCT_CHECK_EVERY_REPLY", False)
    message = ai.ask("why is that", rows=records())
    assert ai.jobs() == [READ, WRITE] and "holidays" not in message["content"] and "You paid for Food 13 times." in message["content"]


def test_the_check_hears_how_the_amounts_compare_and_what_can_still_be_done(monkeypatch):
    _, ai = _ask(monkeypatch, reading("get_savings_goals"), "You have saved {{goal_1_saved}} for Laptop. It takes {{goal_1_needed_per_month}} a month.",
                 rows=records(allowance="1800", reminders=[("Rent", 350, "2026-12-30T01:00:00+00:00")]))
    facts = " ".join(ai.asked_of_the_check()["record_facts"].values())
    assert "[what is left of this month's income] is more than [the bills in the reminders still due this month]" in facts
    assert "is less than [what would have to be set aside each month to reach Laptop by its deadline]" in facts
    _, ai = _ask(monkeypatch, *ANSWERS["budget"])
    assert "over its limit, so that limit can no longer be kept this month" in " ".join(ai.asked_of_the_check()["record_facts"].values())


def test_a_product_named_in_a_savings_estimate_is_taken_out_like_anywhere_else(monkeypatch):
    message, _ = _ask(monkeypatch, *ANSWERS["savings estimate"][:1], "You will be short by {{estimated_shortfall}}. Put money in a Tabung Haji account. Rent took {{rent_spending}} of your spending.",
                      judged("recommendation", steering=[2], entity="Tabung Haji"))
    assert "Tabung Haji" not in message["content"] and "You will be short by RM" in message["content"] and "Rent took RM350.00 of your spending." in message["content"]


# ---- Nothing ready-made ----

def _lines_without_a_figure(content, known):
    return [line for line in content.split("\n") if line.strip() and not re.search(r"RM|\d", line) and line not in known]


@pytest.mark.parametrize("language", ["en", "ms", "zh"])
@pytest.mark.parametrize("goal", ["advise", "plan"])
@pytest.mark.parametrize("operation", ["get_spending_summary", "get_budget_status", "get_savings_goals", "get_financial_overview", "predict_savings"])
def test_when_the_ai_is_down_only_figures_and_one_honest_line_are_shown(monkeypatch, operation, goal, language):
    message, ai = _ask(monkeypatch, reading(operation, goal=goal, language=language), TimeoutError("down"), question="how can I save")
    content = message["content"]
    assert content.count(NOTICES[language][0]) == 1 and content.rstrip().endswith(NOTICES[language][0]) and CHECK not in ai.jobs()
    # No advice, no headings of an advice answer, no step: every other line holds a figure of this student.
    assert not re.search(r"\*\*(Insight|Recommended action|Educational guidance)\*\*", content), content
    left = _lines_without_a_figure(content, NOTICES[language])
    assert all(line.startswith("This estimate assumes") or re.search(r"\bno\b|\bnot\b|tiada|没有|[:：]$", line, re.IGNORECASE) for line in left), left


def test_a_step_that_is_gone_is_said_to_be_missing_and_never_made_up(monkeypatch):
    reply = "**Insight**\nFood passed its limit by {{food_over_limit}}.\n\n**Recommended action**\n1. Keep Food within its {{food_limit}} limit this month.\n\n**Educational guidance**\nThis is general guidance."
    message, _ = _ask(monkeypatch, reading(category="Food", goal="advise"), reply)
    assert "Food passed its limit by RM53.20." in message["content"] and "within its" not in message["content"]
    assert message["content"].endswith(NOTICES["en"][1]) and "Recommended action" not in message["content"]


def test_a_step_for_next_month_stays(monkeypatch):
    reply = "**Insight**\nFood passed its limit by {{food_over_limit}}.\n\n**Recommended action**\n1. Plan Food for next month within {{food_limit}}, week by week.\n\n**Educational guidance**\nThis is general guidance."
    message, _ = _ask(monkeypatch, reading(category="Food", goal="advise"), reply)
    assert "1. Plan Food for next month within RM300.00, week by week." in message["content"] and not any(line in message["content"] for line in NOTICES["en"])


# ---- Speed: how often the AI and the database are asked ----

def test_a_reading_without_its_main_parts_is_the_only_reason_to_read_twice(monkeypatch):
    ai = PretendAI(monkeypatch, {READ: [{"route": "personal_finance"}, reading(category="Food")], WRITE: "You paid for Food {{food_payments}} times.", CHECK: judged()})
    ai.ask("why is that", rows=records())
    assert ai.jobs() == [READ, READ, WRITE, CHECK]
    form = ai.body(READ)["messages"][-1]["content"]
    wanted = json.loads(form[form.index('{"$defs"'):form.index("\nINPUT DATA")])
    assert set(wanted["required"]) == set(wanted["properties"]) >= {"route", "read", "goal", "response_language"}


def test_the_apps_own_categories_are_read_once_for_many_messages(monkeypatch):
    ai = PretendAI(monkeypatch, {READ: reading(category="Food"), WRITE: "You paid for Food {{food_payments}} times.", CHECK: judged()})
    ai.ask("why is that", rows=second_student())
    first = len(ai.database.executed)
    service.CoachingService(ai.repository, ai.database).send_message("s", "m2", "why is that")
    assert len(ai.database.executed) - first == first - 1  # every other table is read again: it holds this user's own rows
