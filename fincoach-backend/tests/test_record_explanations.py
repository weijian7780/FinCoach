""""Why" questions about the user's own records get a true reason. Offline, no AI: the AI's replies are made up or saved."""

import json
import re
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from made_up_students import STUDENT, TODAY, executor, random_student, records, second_student
from test_category_interpretation_contract import USER_ID, StoredClient

import app.llm as llm
import app.rag.service as service
from app.agent_tools import AgentToolExecutor
from app.rag import grounding
from app.rag import request_interpretation as intent
from app.rag.advice_recovery import availability_notice
from app.rag.grounding import contains_specific_product_recommendation, normalise_and_validate_numeric_claims
from app.rag.kept_text import KeptText
from app.rag.record_check import RecordCheck, amounts_match_records
from app.rag.record_explanations import _TEXT, code_explanation, explain, sentences, writer_prompt

FIXTURES = Path(__file__).parent / "fixtures"
SAVED = json.loads((FIXTURES / "why_answers_20261226.json").read_text(encoding="utf-8"))["answers"]
SAVED_2 = json.loads((FIXTURES / "why_answers_2_20261226.json").read_text(encoding="utf-8"))["answers"]
LANGUAGES = sorted(_TEXT)
DECEMBER = {"kind": "month", "month": "2026-12"}
READS = {
    "spending": ("get_spending_summary", {}), "one category": ("get_spending_summary", {"category_name": "Food"}),
    "budget": ("get_budget_status", {}), "months": ("get_period_comparison", {"periods": ["2026-11-01", "2026-12-01"]}),
    "goals": ("get_savings_goals", {}), "overview": ("get_financial_overview", {}), "report": ("get_report_summary", {}),
    "one week": ("get_spending_summary", {"start_date": "2026-12-21", "end_date": "2026-12-27"}),
    "a finished month": ("get_spending_summary", {"start_date": "2026-11-01", "end_date": "2026-11-30"}),
}


def _known(kind, rows=None):
    tool, arguments = READS[kind]
    reader = executor(rows)
    result = reader.execute(tool, arguments)
    if arguments.get("category_name"):
        result = {**result, "category_filter": arguments["category_name"]}
    background = reader.explanation_background(tool, result)
    return explain(tool, result, background, today=TODAY), ({"name": tool, "result": result}, {"name": "background", "result": background})


def _check(known, given):
    return RecordCheck(given, known.fields, today=TODAY, about=given[1]["result"].get("focus"))


def _ask(monkeypatch, reply, read, *, rows=None, goal="explain", language="en", verdict="allowed", question="why is that", wrong=()):
    """One whole coach message with a made-up AI reply. Returns (message, the prompts the AI writer got)."""
    proposal = intent.IntentProposal.model_validate({"route": "personal_finance", "goal": goal, "response_language": language, "read": read})
    monkeypatch.setattr(service, "COACH_LLM_INTERPRETATION_ENABLED", True)
    monkeypatch.setattr(service, "interpret_request", lambda *a, **k: intent.InterpretedRequest(
        proposal, intent.compile_read(proposal, TODAY), None,
        context={"version": 1, "anchor_date": TODAY.isoformat(), "proposal": proposal.model_dump()}))
    monkeypatch.setattr(service, "AgentToolExecutor", lambda *args, **kwargs: AgentToolExecutor(
        *args, **{**kwargs, "now": lambda: datetime(TODAY.year, TODAY.month, TODAY.day, 4, tzinfo=timezone.utc)}))
    prompts = []

    def write(prompt, **_):
        prompts.append(prompt)
        if isinstance(reply, Exception):
            raise reply
        return reply if isinstance(reply, llm.LLMResult) else llm.LLMResult(content=reply, model="ai")
    monkeypatch.setattr(service, "generate_result", write)
    monkeypatch.setattr(service, "COACH_PRODUCT_CHECK_EVERY_REPLY", True)
    monkeypatch.setattr(service, "judge_product_policy", lambda *a, **k: (verdict, (), None, wrong))
    repository = MagicMock(user_id=USER_ID)
    repository.require_session.return_value = {"id": "s", "title": "Existing"}
    repository.find_user_message.return_value = None
    repository.insert_user_message.return_value = {"id": "m"}
    repository.list_messages.return_value = []
    repository.complete_turn.side_effect = lambda **kw: kw["assistant_payload"]
    message = service.CoachingService(repository, StoredClient(records() if rows is None else rows)).send_message("s", "m", question)
    return message["assistant_message"], prompts


def _read(operation, category=None, period=DECEMBER, **extra):
    return {"operation": operation, "category": {"decision": "named", "name": category} if category else {"decision": "none"},
            "period": period, **extra}


FOOD = _read("get_spending_summary", "Food")
MONTHS = _read("get_period_comparison", period={"kind": "months", "months": ["2026-11", "2026-12"]})
GOALS = _read("get_savings_goals", period={"kind": "default"})
FOOD_REASON = ("You made 13 Food payments so far in December 2026, compared with 7 in November 2026. Food passed its RM300.00 limit by RM53.20. "
               "Food has already cost RM148.20 more than in all of November 2026.")


# ---- The twenty real replies of 26 December ----

def _replay(monkeypatch, answer):
    # The wording of a period inside a question was read on the day itself.
    return _ask(monkeypatch, answer["ai_text"], answer["reading"]["read"], language=answer["reading"]["response_language"],
                question=answer["question"])[0]


@pytest.mark.parametrize("answer", SAVED, ids=[str(answer["n"]) for answer in SAVED])
def test_every_saved_why_question_now_gets_an_explanation(monkeypatch, answer):
    message = _replay(monkeypatch, answer)
    assert "{" not in message["content"]
    if answer["n"] in (4, 9):  # one sentence was wrong and the other only repeated the figures: code gives the reason
        assert message["model"] == "fincoach-verified-read" and " payments so far in December 2026" in message["content"]
    else:
        assert message["model"] == "ai"
        shown = KeptText.read(message["content"]).claims
        assert all(any(claim.split("{{")[0].strip() in one for one in shown) for claim in KeptText.read(answer["ai_text"]).claims)


def test_one_category_is_never_called_the_only_one(monkeypatch):
    for number in (4, 9):
        answer = next(answer for answer in SAVED if answer["n"] == number)
        assert "only category" in answer["ai_text"]
        content = _replay(monkeypatch, answer)["content"]
        assert "only category" not in content and "entire recorded" not in content and "Highest category" not in content


@pytest.mark.parametrize("answer", SAVED_2, ids=[str(answer["n"]) for answer in SAVED_2])
def test_the_second_ten_real_answers_are_shown_whole(monkeypatch, answer):
    """Version B showed six of them whole, cut two after the first sentence and replaced two."""
    rows = second_student() if answer["student"] == "second" else None
    message, _ = _ask(monkeypatch, answer["ai_text"], answer["reading"]["read"], language=answer["reading"]["response_language"],
                      question=answer["question"], rows=rows)
    assert message["model"] == "ai" and "{" not in message["content"] and "CATEGORY_" not in message["content"]
    told = message["content"].split("\n\n")[-1]
    assert len(KeptText.read(told).claims) == len(KeptText.read(answer["ai_text"]).claims)
    assert "The fields" not in told and "the fields" not in told


# ---- What the AI is given ----

def test_a_limit_question_about_one_category_gets_that_category(monkeypatch):
    message, (prompt,) = _ask(monkeypatch, TimeoutError(), _read("get_budget_status", "Transport"))
    assert "The question is about Transport only." in prompt
    assert message["content"].startswith("Transport budget limit: RM150.00. Recorded spending: RM166.50. Remaining: -RM16.50.")
    assert "Transport passed its RM150.00 limit by RM16.50." in message["content"]


def test_without_a_budget_it_says_there_is_none(monkeypatch):
    message, _ = _ask(monkeypatch, TimeoutError(), _read("get_budget_status"), rows=records(limit=None, limits={}))
    assert "No monthly budget is set for December 2026, so there is nothing to compare your spending with yet." in message["content"]


def test_the_ai_is_told_that_one_category_is_not_everything(monkeypatch):
    _, (prompt,) = _ask(monkeypatch, "{{food_spending}} went to Food.", FOOD)
    assert "The question is about Food only. Food is one of 6 categories: never the only one, and its amount is not the total." in prompt
    # Facts, one line per category: a field for every amount, counts and shares as they are.
    assert ("- Food: {{food_spending}}=RM353.20 (28% of all spending) in 13 payments, the largest {{food_largest_payment}}=RM62.30; limit "
            "{{food_limit}}=RM300.00, {{food_over_limit}}=RM53.20 over it; in November 2026 {{food_spending_before}}=RM205.00 in 7 payments, so "
            "{{food_more_than_before}}=RM148.20 more now (72%)") in prompt
    assert "- Rent: {{rent_spending}}=RM350.00 (27% of all spending)\n" in prompt and "{{total_spending}}=RM1,252.00 in 27 payments" in prompt


def test_other_answers_about_one_category_are_told_too(monkeypatch):
    _, prompts = _ask(monkeypatch, "Plan your meals each week.", FOOD, goal="advise")
    assert "The question is about Food only. Food is one of 6 categories" in prompts[0]
    # A plain lookup reads nothing else, so it cannot count the others; it still says what the amount is not.
    _, prompts = _ask(monkeypatch, "Plan your meals each week.", FOOD, goal="show")
    assert "The question is about Food only; its amount may not be all the student spent." in prompts[0]


def test_every_category_is_given_however_many_there_are(monkeypatch):
    names = [f"Own Thing {letter}" for letter in "ABCDEFGHIJ"]
    rows = records({"2026-12": {**{name: [(3, 10 + number)] for number, name in enumerate(names)}, "Food": [(4, 5.5)], "Rent": [(1, 300.25)]}},
                   own_categories=names, limits={})
    message, (prompt,) = _ask(monkeypatch, "Food took {{food_spending}} and CATEGORY_A took {{category_a_spending}}.", _read("get_spending_summary"), rows=rows)
    assert prompt.count("CATEGORY_") > 10 and "Own Thing" not in prompt and "{{food_spending}}=RM5.50" in prompt
    assert re.search(r"Food took RM5\.50 and Own Thing [A-J] took RM1\d\.00\.$", message["content"])


def test_the_goal_the_user_names_comes_first(monkeypatch):
    goals = [("Phone", 1200, 900, "2027-02-28"), ("Camera", 3000, 100, None), ("Japan Trip", 5000, 450, "2027-11-30"), ("Laptop", 900, 900, "2027-01-31"),
             ("Bicycle", 700, 20, "2027-05-31")]
    _, (prompt,) = _ask(monkeypatch, TimeoutError(), GOALS, rows=records(goals=goals), question="why is my japan trip so slow")
    order = re.findall(r"^- Goal ([\w ]+):", prompt, re.MULTILINE)
    assert order == ["Japan Trip", "Phone", "Bicycle", "Camera", "Laptop"]  # asked, then by deadline, then without one, then finished


def test_a_category_the_user_made_up_never_reaches_the_ai(monkeypatch):
    rows = records({"2026-12": {"Secret Boba": [(3, 90.5), (9, 80)], "Food": [(4, 20.4)]}}, own_categories=["Secret Boba"], limits={"Secret Boba": 100})
    message, (prompt,) = _ask(monkeypatch, "CATEGORY_A took {{category_a_spending}}, far more than Food.", _read("get_spending_summary"), rows=rows,
                              question="why did secret BOBA eat my money")
    assert "boba" not in prompt.casefold() and "why did CATEGORY_A eat my money" in prompt
    assert message["content"].endswith("Secret Boba took RM170.50, far more than Food.")


# ---- The AI's words are kept when they are right ----

@pytest.mark.parametrize("read, reply, shown", [
    (FOOD, "Mostly because you paid for food more often: {{food_payments}} times so far, against {{food_payments_before}} in November. That is "
           "{{food_more_than_before}} more, and it took you {{food_over_limit}} over your limit.",
     "Mostly because you paid for food more often: 13 times so far, against 7 in November. That is RM148.20 more, and it took you RM53.20 over your limit."),
    # The answer the plan of 26 December asked for, with its amounts typed instead of named.
    (FOOD, "Your food spending reached RM353.20 across 13 transactions, exceeding your RM300 budget by RM53.20. Food is also your largest spending "
           "category this month.",
     "Your food spending reached RM353.20 across 13 transactions, exceeding your RM300 budget by RM53.20. Food is also your largest spending "
     "category this month."),
    (FOOD, "主要是因为 Food 的付款次数比11月多，共{{food_payments}}次。", "主要是因为 Food 的付款次数比11月多，共13次。"),
    (MONTHS, "Food is the main reason: it rose by {{food_more_than_before}}, and Others by {{others_more_than_before}}.",
     "Food is the main reason: it rose by RM148.20, and Others by RM126.90."),
    (GOALS, "You have saved {{goal_1_saved}} of {{goal_1_target}}, and this month's spending is {{spent_above_income}} above your income.",
     "You have saved RM600.00 of RM2,500.00, and this month's spending is RM52.00 above your income."),
])
def test_a_right_reason_is_shown_as_the_ai_wrote_it(monkeypatch, read, reply, shown):
    message, prompts = _ask(monkeypatch, reply, read)
    assert message["content"].endswith("\n\n" + shown) and message["model"] == "ai" and len(prompts) == 1


# ---- One bad sentence no longer costs the whole answer ----

def test_only_the_bad_sentence_goes_with_what_leans_on_it(monkeypatch):
    message, prompts = _ask(monkeypatch, "Food rose by {{food_more_than_before}} compared with November. You could cut RM75 a week. That would help. "
                            "Rent stayed the same.", FOOD)
    assert message["content"].endswith("\n\nFood rose by RM148.20 compared with November. Rent stayed the same.") and len(prompts) == 1


def test_when_the_answer_itself_was_wrong_code_answers_first(monkeypatch):
    # What is left is true but does not say why Food is high.
    message, _ = _ask(monkeypatch, "Food took {{food_spending}} because of the holidays. Rent stayed at {{rent_spending}}.", FOOD, wrong=(1,))
    assert message["content"].endswith("\n\nFood took RM353.20. Rent stayed at RM350.00.")  # only the cause goes, once the check by meaning says so
    message, _ = _ask(monkeypatch, "You could cut RM75 a week. Rent stayed at {{rent_spending}}.", FOOD)
    assert message["content"].endswith("\n\nYou made 13 Food payments so far in December 2026, compared with 7 in November 2026. Rent stayed at RM350.00.")
    message, _ = _ask(monkeypatch, "You could cut RM75 a week. You paid for Food {{food_payments}} times.", FOOD)  # that point is told already
    assert message["content"].endswith("\n\nFood passed its RM300.00 limit by RM53.20. You paid for Food 13 times.")


def test_a_reason_the_records_cannot_know_is_taken_out(monkeypatch):
    # The example of the plan of 26 December.
    message, _ = _ask(monkeypatch, "You spent {{food_spending}} on Food this month. Your food spending increased by {{food_more_than_before}} compared "
                      "with November. This happened because restaurant prices increased.", FOOD)
    assert message["content"].endswith("\n\nYou spent RM353.20 on Food this month. Your food spending increased by RM148.20 compared with November.")
    joined, _ = _ask(monkeypatch, "Food rose by {{food_more_than_before}} because restaurant prices went up.", FOOD)
    assert joined["content"].endswith("\n\nFood rose by RM148.20.") and joined["model"] == "ai"


@pytest.mark.parametrize("reply", [
    "You could cut RM75 a week.", "Food took {{rent_spending}} this month.", "You have {{over_budget}} left to spend.", "Food took {{food_total}}.",
    "You made {{rent_payments}} Food payments.", "Food is {{rent_share}} of your spending.", "Food fell by {{food_more_than_before}}.",
    "You spent {{total_spending}} on Food.", "You spent {{food_spending}} on Food in November.",
    "I have updated your budget.", "Your food budget has been updated.", "Let me set a reminder for you.", "Food is 71% of it.", "", "NONE",
    "Your food spending is {{food_spending}}.", TimeoutError("slow"), RuntimeError("down"), llm.LLMResult(content="Food rose", model="ai", finish_reason="length"),
    "Saya telah mengemas kini bajet anda.", "我已经帮你更新了预算。", "Food went down compared with November.", "Rent is your biggest cost.",
])
@pytest.mark.parametrize("language, reason", [("en", FOOD_REASON), ("ms", "Anda membuat 13 pembayaran Food"), ("zh", "你有13笔 Food 支出")])
def test_without_usable_words_from_the_ai_code_gives_the_reason(monkeypatch, reply, language, reason):
    message, prompts = _ask(monkeypatch, reply, FOOD, language=language)
    assert reason in message["content"] and message["model"] == "fincoach-verified-read" and len(prompts) == 1
    assert "RM75" not in message["content"] and "71%" not in message["content"]


@pytest.mark.parametrize("verdict", ["unavailable", "uncertain", "recommendation"])
def test_words_stopped_by_the_product_check_leave_the_reason(monkeypatch, verdict):
    message, _ = _ask(monkeypatch, "Food rose by {{food_more_than_before}} because of one delivery app.", FOOD, verdict=verdict)
    assert message["content"].endswith("\n\n" + FOOD_REASON + "\n\n" + availability_notice("en"))


def test_with_nothing_recorded_it_says_what_is_missing_and_asks_no_ai(monkeypatch):
    empty = records({"2026-10": {"Food": [(3, 5)]}}, limits={}, goals=[])
    for read, words in ((_read("get_spending_summary"), "No expenses are recorded so far in December 2026"), (GOALS, "No savings goal is recorded yet"),
                        (MONTHS, "Nothing is recorded in November 2026")):
        message, prompts = _ask(monkeypatch, "made up", read, rows=empty)
        assert words in message["content"] and prompts == []


def test_when_the_records_around_it_cannot_be_read_the_figures_stay(monkeypatch):
    def broken(*_):
        raise RuntimeError("database down")
    monkeypatch.setattr(AgentToolExecutor, "explanation_background", broken)
    message, prompts = _ask(monkeypatch, "Food took RM353.20 across 13 payments, which is a lot of small ones.", FOOD)
    assert "RM353.20" in message["content"] and message["content"].endswith("a lot of small ones.") and len(prompts) == 1


@pytest.mark.parametrize("broken", ["explain", "code_explanation", "writer_prompt", "RecordCheck"])
def test_a_fault_in_the_explanation_never_costs_the_answer(monkeypatch, broken):
    monkeypatch.setattr(service, broken, lambda *a, **k: 1 / 0)
    message, _ = _ask(monkeypatch, "Food took RM353.20 across 13 payments, which is a lot of small ones.", FOOD)
    assert message["content"].startswith("Food category:") and "RM353.20" in message["content"]


def test_a_fault_in_the_amount_check_counts_as_not_verified(monkeypatch):
    monkeypatch.setattr("app.rag.record_check.recorded_facts", lambda *a: 1 / 0)
    assert grounding.recorded_money_claims_match_tools("Food took RM353.20.", ()) is False


# ---- Only what belongs to the question ----

def test_a_why_answer_leaves_out_empty_sections_and_reminders_without_money(monkeypatch):
    overview = _read("get_financial_overview")
    errands, bill = ("Submit essay", None, "2026-12-29T01:00:00+00:00"), ("Pay rent", 350, "2026-12-30T01:00:00+00:00")
    nothing, _ = _ask(monkeypatch, TimeoutError(), overview, rows=records(goals=[]))
    assert "reminders" not in nothing["content"] and "savings goals" not in nothing["content"]
    essay, _ = _ask(monkeypatch, TimeoutError(), overview, rows=records(reminders=[errands]))
    assert "Submit essay" not in essay["content"]
    rent, _ = _ask(monkeypatch, TimeoutError(), overview, rows=records(reminders=[errands, bill]))
    assert "Pay rent" in rent["content"] and "Submit essay" not in rent["content"]
    shown, _ = _ask(monkeypatch, "NONE", overview, goal="show", rows=records(goals=[]))
    assert "No enabled reminders" in shown["content"]  # a question to see everything still shows everything


# ---- Fresh sentences, written to score the check on words it was not tuned on ----

SENTENCES = json.loads((FIXTURES / "record_sentences_20261226.json").read_text(encoding="utf-8"))
# No word beside the amount says that it is what was saved; left to the check by meaning.
NOT_CAUGHT = {"RM600.00 is a lot to cover by June."}


@pytest.mark.parametrize("kind, text", [(kind, text) for kind, texts in SENTENCES["true"].items() for text in texts])
def test_a_true_sentence_in_other_words_is_accepted(kind, text):
    _, given = _known(kind)
    assert amounts_match_records(text, given, today=TODAY, about=given[1]["result"].get("focus"))


@pytest.mark.parametrize("kind, text", [(kind, text) for kind, texts in SENTENCES["wrong"].items() for text in texts])
def test_a_wrong_sentence_in_other_words_is_rejected(kind, text):
    _, given = _known(kind)
    assert amounts_match_records(text, given, today=TODAY, about=given[1]["result"].get("focus")) is (text in NOT_CAUGHT)


# ---- 120 other students: the reason written by code is always true ----

@pytest.mark.parametrize("seed", range(120))
def test_the_reason_written_by_code_passes_every_check_for_any_student(seed):
    rows = random_student(seed)
    # A category this student really spent on, so there is something to explain.
    names = {row["category"]["name"] for row in rows["transactions"] if row["category"]["type"] == "expense"}
    for kind in READS:
        known, given = _known(kind, rows) if kind != "one category" or "Food" in names else (None, None)
        if not known:
            continue
        for language in LANGUAGES:
            text = code_explanation(known, language)
            assert "{" not in text and text
            if known.lacks_records:
                continue
            # The sentences with their fields, and the same sentences with typed amounts.
            assert KeptText.read(sentences(known, language)).checked(_check(known, given).examine).removed == (), (kind, language, text)
            assert amounts_match_records(text, given, today=TODAY), (kind, language, text)
            assert not service.is_unverified_action_claim(text, has_action_ui=False)
            assert service.ground_disabled_action_offer(text) == text and not contains_specific_product_recommendation(text)
        assert "{" not in re.sub(r"\{\{\w+\}\}", "", writer_prompt(known, "why?", "en"))
        # What the check by meaning is told is true, holds no amount and agrees with the code check.
        assert (known.truths or known.lacks_records) and not re.search(r"RM|\d%|\{", " ".join(known.truths))
        for line in known.truths:
            name, _, told = line.partition(": ")
            if name in names and told:
                for word, claim in (("more spent", "rose"), ("less spent", "fell"), ("over its limit", "is over its limit"), ("within its limit", "is within its limit")):
                    if word in told:
                        assert _check(known, given).problem(f"{name} {claim}.") is None, (line, claim)
        # What stands out never names a field that does not exist, however many categories there are.
        assert set(re.findall(r"\{\{(\w+)\}\}", " ".join(known.facts))) <= {field.name for field in known.fields}


@pytest.mark.parametrize("seed", range(60))
def test_a_reason_with_two_categories_mixed_up_is_never_shown(seed):
    known, given = _known("months", random_student(seed))
    movers = [slots for sentence, slots in known.points if sentence in ("riser", "next_riser")]
    if len(movers) < 2:
        return
    first, second = movers[0], movers[1]
    for right, text in ((True, f"{first['name']} rose by {first['more']} and {second['name']} by {second['more']}."),
                        (False, f"{first['name']} rose by {second['more']} and {second['name']} by {first['more']}.")):
        assert (KeptText.read(text).checked(_check(known, given).examine).removed == ()) is right, text


def test_every_language_says_the_same_things():
    assert {frozenset(texts) for texts in _TEXT.values()} == {frozenset(_TEXT["en"])}
    for name in _TEXT["en"]:
        slots = {frozenset(re.findall(r"\{(\w+)\}", texts[name])) - {"before", "all_before", "in_before", "when", "now", "share"} for texts in _TEXT.values()}
        assert len(slots) == 1, name


def test_the_other_months_of_the_student_are_untouched():
    assert set(STUDENT) == {"2026-12", "2026-11"}  # the figures in this file are worked out from these two months
