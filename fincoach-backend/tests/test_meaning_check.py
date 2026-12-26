"""The one product call, when it is also asked which claims it can prove wrong. Offline: the provider is made up."""

import json
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from app.rag import verifier
from app.rag.grounding import GroundingClaim
from app.rag.verifier import Complaint

CLAIMS = [GroundingClaim(1, "You spent [spent on Food in December 2026] on Food.", ()), GroundingClaim(2, "Food fell since November.", ()),
          GroundingClaim(3, "Open a Maybank account.", ())]
FACTS = ("Food: over its limit, more spent than in November 2026",)
ALLOWED = {"verdict": "allowed", "claim_ids": [], "named_entity": None}
NOTHING = {"complaints": {}, "answers": {}}
OPPOSITE = {"id": 2, "words": "fell since November", "why": "opposite", "fact": 1, "fact_says": "more spent than in November 2026", "decision": "contradicted"}


def _ask(monkeypatch, answer, **options):
    client = MagicMock()
    client.chat.completions.create.return_value = SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(
        content=answer if isinstance(answer, str) else json.dumps(answer)))])
    monkeypatch.setattr(verifier, "_create_verifier_client", lambda **_: client)
    monkeypatch.setattr(verifier, "_verifier_settings", lambda **_: ("https://provider.test/v1", "key", "model", {}))
    result = verifier.judge_product_policy("why is food high", "\n".join(claim.text for claim in CLAIMS), CLAIMS, timeout_seconds=5, **options)
    assert client.chat.completions.create.call_count == 1  # never a second call
    return result, client.chat.completions.create.call_args.kwargs["messages"][1]["content"]


def test_both_questions_are_asked_in_one_call(monkeypatch):
    result, prompt = _ask(monkeypatch, {"product_policy": ALLOWED, "wrong_claims": [OPPOSITE]}, record_facts=FACTS, record_limits="The records hold every payment.")
    assert result == ("allowed", (), None, (2,), {**NOTHING, "complaints": {2: (Complaint("opposite", "fell since November", 1, "more spent than in November 2026"),)}})
    data, said = json.loads(prompt.rsplit("\n", 1)[1]), " ".join(prompt.split())
    assert data["record_facts"] == {"1": FACTS[0]} and [claim["id"] for claim in data["claims"]] == [1, 2, 3]  # numbered: a proof names one
    assert data["records"] == "The records hold every payment."  # apart from the facts: what is not recorded proves nothing
    assert "draft" not in data  # the claims are the draft: it is not sent twice
    assert "wrong_claims" in prompt and "product_policy" in prompt
    for free in ("wording", "language", "slang", "opinion", "encouragement", "suggestion", "repetition", "careful guess"):  # it judges facts, not style
        assert free in " ".join(verifier._RECORD_RULE.split())
    for decision in ("supported", "harmless", "contradicted", "misleading"):
        assert f'- "{decision}":' in prompt
    assert "Supported and harmless claims stay." in said and "That record_facts do not repeat something is no reason against a claim." in said
    # It is also the second net for "I have changed your limit" in words the code does not know.
    assert "the coach or the app" in said and "it has only read the records" in said


def test_a_push_and_a_wrong_claim_are_told_apart(monkeypatch):
    push = {"verdict": "recommendation", "claim_ids": [3], "named_entity": "Maybank"}
    result = _ask(monkeypatch, {"product_policy": push, "wrong_claims": [{**OPPOSITE, "words": "since  November."}]}, record_facts=FACTS)[0]
    assert result[:4] == ("recommendation", (3,), "Maybank", (2,)) and result[4]["complaints"][2][0].words == "since  November."


@pytest.mark.parametrize("listed", [None, "2", {"2": True}, [True], ["2"], [9], [2.0], [[2]]])
def test_a_list_that_cannot_be_read_accuses_nothing(monkeypatch, listed):
    assert _ask(monkeypatch, {"product_policy": ALLOWED, "wrong_claims": listed}, record_facts=FACTS)[0] == ("allowed", (), None, (), NOTHING)


@pytest.mark.parametrize("entry", [
    2, {"id": 2}, {"id": 2, "why": "it sounds odd"}, {"id": 2, "words": "fell"}, {"id": 2, "fact": 1}, {"id": True, **{k: v for k, v in OPPOSITE.items() if k != "id"}}, {k: v for k, v in OPPOSITE.items() if k != "id"},
    *({**OPPOSITE, "words": words} for words in ("your birthday", "", " . ", ["since November"], None, "since ... Food", "ood fell")), *({**OPPOSITE, "fact": fact} for fact in (2, 0, -1, "one", [1], True, 1.0, None)),
    {**OPPOSITE, "id": 9}, {**OPPOSITE, "id": "two"}, {**OPPOSITE, "why": "odd"}, {**OPPOSITE, "fact_says": "within its limit"}, {**OPPOSITE, "fact_says": "less spent than in November 2026"}, {**OPPOSITE, "fact_says": "your birthday"},
    {**OPPOSITE, "decision": "supported"}, {**OPPOSITE, "decision": "Harmless "}, {**OPPOSITE, "why": "label"},
])
def test_an_accusation_without_proof_accuses_nobody(monkeypatch, entry):
    """The words stand in that very claim, the kind of contradiction exists, and the record fact exists and says what it is quoted for."""
    assert _ask(monkeypatch, {"product_policy": ALLOWED, "wrong_claims": [entry]}, record_facts=FACTS)[0] == ("allowed", (), None, (), NOTHING)


@pytest.mark.parametrize("entry, complaint", [
    (OPPOSITE, Complaint("opposite", "fell since November", 1, "more spent than in November 2026")), ({**OPPOSITE, "id": "2", "fact": "1", "why": " Opposite", "words": "fell"}, Complaint("opposite", "fell", 1, "more spent than in November 2026")),
    ({"id": 2, "words": "fell", "fact": 1}, Complaint("opposite", "fell", 1)), ({**OPPOSITE, "words": "“FELL since november”"}, Complaint("opposite", "“FELL since november”", 1, "more spent than in November 2026")),
    ({**OPPOSITE, "words": "Food ... November"}, Complaint("opposite", "Food ... November", 1, "more spent than in November 2026")), ({**OPPOSITE, "fact_says": "Food: more spent in total than in November 2026"}, Complaint("opposite", "fell since November", 1, "Food: more spent in total than in November 2026")),
    ({**OPPOSITE, "why": "impossible"}, Complaint("impossible", "fell since November", 1, "more spent than in November 2026")), *(({"id": 2, "words": "Food fell", "why": why}, Complaint(why, "Food fell")) for why in ("invented", "balance", "deed", "recorded")),
    ({"id": 1, "words": "[spent on Food in December 2026] on Food", "why": "label"}, Complaint("label", "[spent on Food in December 2026] on Food")),
])
def test_the_way_a_proof_is_written_does_not_matter(monkeypatch, entry, complaint):
    result = _ask(monkeypatch, {"product_policy": ALLOWED, "wrong_claims": [entry]}, record_facts=FACTS)[0]
    assert result[3:] == ((int(entry["id"]),), {**NOTHING, "complaints": {int(entry["id"]): (complaint,)}})


def test_two_entries_for_one_claim_are_read_together(monkeypatch):
    listed = [OPPOSITE, {"id": 2, "words": "Food", "why": "invented"}]
    result = _ask(monkeypatch, {"product_policy": ALLOWED, "wrong_claims": listed}, record_facts=FACTS)[0]
    assert result[3] == (2,) and [one.why for one in result[4]["complaints"][2]] == ["opposite", "invented"]


@pytest.mark.parametrize("answer, read", [("right", "right"), ("Right.", "right"), (" wrong: it is over", "wrong"), ("unsure", None), (None, None), (True, None), (["right"], "right"), ("rightly so", None)])
def test_a_clear_answer_is_read_however_it_is_written(monkeypatch, answer, read):
    result = _ask(monkeypatch, {"product_policy": ALLOWED, "wrong_claims": [], "doubt_answers": {"1": answer}}, record_facts=FACTS, doubts={1: "Is it so?"})[0]
    assert result[4]["answers"] == ({1: read} if read else {})


def test_a_reply_about_many_claims_has_room_for_its_proofs(monkeypatch):
    client = MagicMock(); client.chat.completions.create.side_effect = RuntimeError("only the request matters")
    monkeypatch.setattr(verifier, "_create_verifier_client", lambda **_: client)
    monkeypatch.setattr(verifier, "_verifier_settings", lambda **_: ("https://provider.test/v1", "key", "model", {}))
    claims = [GroundingClaim(number, "Food fell.", ()) for number in range(1, 13)]
    for options in ({}, {"record_facts": FACTS}):
        verifier.judge_product_policy("why", "Food fell.", claims, timeout_seconds=5, **options)
    room = [call.kwargs["max_tokens"] for call in client.chat.completions.create.call_args_list]
    assert room == [verifier.COACH_PRODUCT_RECHECK_MAX_TOKENS, verifier.COACH_PRODUCT_RECHECK_MAX_TOKENS + 720]


def test_one_bad_entry_does_not_spoil_the_others(monkeypatch):
    listed = [2, {"id": 1, "words": "on Food", "why": "invented"}, {**OPPOSITE, "id": 9}, {**OPPOSITE, "words": "not in it"}, OPPOSITE]
    result = _ask(monkeypatch, {"product_policy": ALLOWED, "wrong_claims": listed}, record_facts=FACTS)[0]
    assert result[3] == (1, 2) and {number: len(found) for number, found in result[4]["complaints"].items()} == {1: 1, 2: 1}


@pytest.mark.parametrize("answer, verdict", [("not json", "unavailable"), ({"wrong_claims": [2]}, "invalid"), ("[]", "invalid")])
def test_without_a_product_verdict_nothing_is_allowed(monkeypatch, answer, verdict):
    assert _ask(monkeypatch, answer, record_facts=FACTS)[0][0] == verdict


def test_every_other_reply_is_asked_exactly_what_it_was_asked_before(monkeypatch):
    result, prompt = _ask(monkeypatch, {"product_policy": ALLOWED})
    assert result == ("allowed", (), None)
    assert "wrong_claims" not in prompt and "record_facts" not in prompt and '"draft"' in prompt
    assert "Return exactly one JSON object with the single field product_policy." in prompt
