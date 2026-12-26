"""A document answer with one bad line is mended, not rewritten: every line that stays is still checked. Offline, no AI."""

from dataclasses import replace
from unittest.mock import patch

import pytest
from test_research_answer import QUESTION, answer, decision, recover, supported

from app.llm import AgentLLMResult, LLMResult
from app.rag import research_answer as module
from app.rag.grounding import DISCLAIMER, GroundingClaim
from app.rag.research_coverage import PartCoverage
from app.rag.verifier import GroundingVerification

END = f"\n\n**Educational guidance**\n{DISCLAIMER}"


def mend(text, **options):
    return module.mend_research_draft(text, **{"source_count": 2, "max_words": 200, **options})


def test_a_good_draft_is_left_as_it_is():
    assert mend(answer()) == answer()


def test_an_extra_heading_stays_as_the_condition_of_its_lines():
    mended = mend("**Insight**\nYou can apply online [S1].\n\n**Diploma students**\nYou need a result slip [S1].\n- A copy of your IC [S2]." + END)
    assert mended == ("**Insight**\nYou can apply online [S1].\nDiploma students:\n- You need a result slip [S1].\n- A copy of your IC [S2]." + END)
    seen = []
    with patch.object(module, "verify_grounding_claims", side_effect=lambda claims, *a, **k: seen.extend(claims) or supported(claims)):
        module.check_research_draft(mended, public_question=QUESTION, decision=decision(), budget=module.CoachRequestBudget.start())
    assert [claim.text for claim in seen if "result slip" in claim.text][0].startswith("Diploma students: - You need a result slip")


@pytest.mark.parametrize("text", [
    "You can apply online [S1].",                                                     # no headings at all
    "You can apply online [S1]." + END,                                               # the first heading is missing
    "**Insight**\nYou can apply online [S1].",                                        # the last section is missing
    "**Insight**\nYou can apply online [S1].\n\n**Educational guidance**\nAsk us.",   # other words in the fixed section
])
def test_the_sections_are_put_right_without_a_rewrite(text):
    assert mend(text) == "**Insight**\nYou can apply online [S1]." + END


def test_a_sentence_that_stops_in_the_middle_goes_and_the_rest_stays():
    assert mend(answer("You can apply online [S1]. You can submit your application to [S1]. Applications are free [S2].")) == answer(
        "You can apply online [S1].\nApplications are free [S2].")


def test_a_list_with_an_unfinished_item_goes_as_a_whole():
    # Two of three documents would look like the complete list.
    mended = mend(answer("You can apply online [S1].\n\nYou need:\n- A payslip [S1]\n- A copy of the [S1]\n- Your IC [S1]"))
    assert "payslip" not in mended and "You need" not in mended and "apply online" in mended


def test_a_draft_that_was_cut_off_loses_its_last_sentence_or_list():
    text = "**Insight**\nYou can apply online [S1]. Applications are free [S1]. The office is open"
    assert mend(text, cut_off=True) == "**Insight**\nYou can apply online [S1].\nApplications are free [S1]." + END
    listed = "**Insight**\nYou can apply online [S1].\n\nYou need:\n- A payslip [S1]\n- Your IC [S1]"
    assert mend(listed, cut_off=True) == "**Insight**\nYou can apply online [S1]." + END


def test_a_long_draft_loses_its_last_blocks_not_everything():
    long = " ".join(f"Rule number {word} is explained in plain words here [S1]." for word in ("one", "two", "three", "four", "five", "six", "seven", "eight"))
    mended = mend(answer(long), max_words=60)
    assert "Rule number one" in mended and "Rule number eight" not in mended and mended.endswith(END.strip())
    assert len(mended.replace("[S1]", "").split()) <= 66  # the headings are not counted


def test_a_source_that_does_not_exist_supports_nothing():
    assert mend(answer("According to [S9], you can apply online [S1].")).count("[S9]") == 0


def test_a_draft_that_names_no_source_is_still_rewritten():
    assert mend("Everyone gets free money.") == "Everyone gets free money."
    outcome, generate = recover(AgentLLMResult("Everyone gets free money.", "primary"))
    assert generate.call_count == 1 and "free money" not in outcome.result.content


def test_a_cut_off_draft_no_longer_costs_a_second_writer_call():
    outcome, generate = recover(LLMResult(answer()[:-120] + "\nThen you should bring", "primary", finish_reason="length"))
    assert generate.call_count == 0 and "official portal" in outcome.result.content and "bring" not in outcome.result.content


# ---- A verified partial answer is shown when it still explains every part ----

def _parts(evidence, *parts):
    return replace(evidence, assessment=replace(evidence.assessment, parts=tuple(
        PartCoverage(part, status, (1,) if status != "missing" else (), complete=status != "missing") for part, status in parts)))


def _verdict(bad, part_claims):
    def verify(claims, *_a, **_k):
        good = {claim.id: "unsupported" if bad in claim.text else "supported" for claim in claims}
        return GroundingVerification(good, {number: 1 for number, verdict in good.items() if verdict == "supported"},
                                     answered_part_ids=tuple(part_claims), requested_scope_covered=True,
                                     answered_part_claims=tuple((part, tuple(claim.id for claim in claims if words in claim.text))
                                                                for part, words in part_claims.items()))
    return verify


TEXT = answer("You can apply online [S1]. Applications are free for everyone [S1]. You need a payslip [S1].", "Prepare your payslip before you apply [S1].")


def test_a_rejected_sentence_does_not_force_a_rewrite_when_every_part_is_still_explained():
    evidence = _parts(decision(), ("apply", "confirmed"), ("documents", "confirmed"), ("fees", "missing"))
    outcome, generate = recover(AgentLLMResult(TEXT, "primary"), evidence, verifier=_verdict("free for everyone", {"apply": "apply online", "documents": "payslip"}))
    assert generate.call_count == 0 and outcome.result.model == "primary"
    assert "apply online" in outcome.result.content and "payslip" in outcome.result.content and "free for everyone" not in outcome.result.content


def test_a_part_that_lost_its_explanation_is_still_rewritten_once():
    evidence = _parts(decision(), ("apply", "confirmed"), ("documents", "confirmed"))
    _, generate = recover(AgentLLMResult(TEXT, "primary"), evidence, verifier=_verdict("payslip", {"apply": "apply online", "documents": "payslip"}))
    assert generate.call_count == 1


def test_a_sentence_may_be_supported_by_another_approved_source_than_the_one_it_names():
    evidence = decision("Apply through the portal.")
    second = replace(evidence.chunks[0], id=2, content="Applications close on Friday.", url="https://agency.gov.my/dates")
    evidence = replace(evidence, chunks=[evidence.chunks[0], second], assessment=replace(
        evidence.assessment, supported_sources=(1, 2), supported_quotes=((1, evidence.chunks[0].content), (2, second.content))))
    seen = []

    def verify(claims, *_a, **_k):
        seen.extend(claims)
        return GroundingVerification({claim.id: "supported" for claim in claims}, {claim.id: 2 if "Friday" in claim.text else 1 for claim in claims})
    with patch.object(module, "verify_grounding_claims", side_effect=verify):
        result = module.check_research_draft(answer("Applications close on Friday [S1]."), public_question=QUESTION, decision=evidence,
                                             budget=module.CoachRequestBudget.start())
    assert seen[0].cited_indices == (1, 2)  # its own source first
    assert "Applications close on Friday [S2]." in result.approved_text  # the reader's card is the source that supports it
    assert isinstance(seen[0], GroundingClaim)
