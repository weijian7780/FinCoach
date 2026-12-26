"""A pretend internet for whole-message tests: the coach runs with all its real code, every request to an AI
company is recorded exactly as it would leave the computer, and a made-up reply comes back. Nothing is sent."""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from unittest.mock import MagicMock

import httpx
from made_up_students import TODAY, second_student
from test_category_interpretation_contract import USER_ID, StoredClient

import app.llm as llm
import app.rag.service as service
import app.rag.verifier as verifier
from app import model_capabilities
from app.agent_tools import AgentToolExecutor

MAIN, SPARE = "https://openrouter.ai/api/v1", "https://api.experientiallabs.ai/v1"
READ, WRITE, CHECK = "read the question", "write", "check"


def reading(operation="get_spending_summary", category=None, goal="explain", language="en", period=None, **extra):
    return {"route": "personal_finance", "goal": goal, "response_language": language, "read": {
        "operation": operation, "category": {"decision": "named", "name": category} if category else {"decision": "none"}, "period": period or {"kind": "default"}, **extra}}


def judged(verdict="allowed", wrong=(), steering=(), entity=None, right=()):
    """The reply of the check by meaning; ``wrong`` maps a claim to its proof: the disputed words (something
    invented), these words and the number of the record fact that says the opposite, or a whole entry.
    ``right`` are the doubted claims it confirms."""
    accused = [{"id": number, **(proof if isinstance(proof, dict) else {"words": proof, "why": "invented", "decision": "misleading"} if isinstance(proof, str) else
                                 {"words": proof[0], "why": "opposite", "fact": proof[1], "decision": "contradicted"})} for number, proof in dict(wrong).items()]
    return {"product_policy": {"verdict": verdict, "claim_ids": list(steering), "named_entity": entity}, "wrong_claims": accused,
            **({"doubt_answers": {str(number): "right" for number in right}} if right else {})}


class CutOff(str):
    """A reply that stops in the middle because the AI ran out of room."""


class PretendAI:
    """``replies`` maps a job to its reply, or to a list of replies for its first, second ... request. A reply is
    text, a dict (sent as JSON), CutOff text, or an exception to raise. ``requests`` keeps (job, host, the whole request body)."""

    complaint: dict | None = None  # one thing the check holds against the reply, {} for a check that holds nothing

    def __init__(self, monkeypatch, replies):
        self.replies, self.requests = {job: list(reply) if isinstance(reply, list) else [reply] for job, reply in replies.items()}, []
        for module, name, value in (
                # The same order as docker-compose.yml: the main AI sits in the writer slot, the spare one in the primary slot.
                (llm, "COACH_WRITER_FALLBACK_BASE_URL", MAIN), (llm, "COACH_WRITER_FALLBACK_API_KEY_ENV", "PRETEND_KEY"), (llm, "COACH_WRITER_FALLBACK_MODEL", "main/model"),
                (llm, "LLM_PRIMARY_BASE_URL", SPARE), (llm, "LLM_PRIMARY_API_KEY", "offline"), (llm, "LLM_PRIMARY_MODEL", "spare-model"),
                (llm, "COACH_WRITER_PROVIDER_ORDER", "fallback_first"), (llm, "COACH_STRUCTURED_PROVIDER_ORDER", "writer_first"), (llm, "COACH_PRIMARY_REASONING", "off"),
                (verifier, "COACH_VERIFIER_BASE_URL", MAIN), (verifier, "COACH_VERIFIER_API_KEY_ENV", "PRETEND_KEY"), (verifier, "COACH_VERIFIER_MODEL", "main/model"),
                (verifier, "LLM_PRIMARY_BASE_URL", SPARE), (verifier, "LLM_PRIMARY_API_KEY", "offline"), (verifier, "LLM_PRIMARY_MODEL", "spare-model"),
                (service, "COACH_LLM_INTERPRETATION_ENABLED", True), (service, "COACH_PRODUCT_CHECK_EVERY_REPLY", True),
                (service, "judge_product_policy", verifier.judge_product_policy)):
            monkeypatch.setattr(module, name, value)
        monkeypatch.setenv("PRETEND_KEY", "offline")
        monkeypatch.setattr(service, "AgentToolExecutor", lambda *args, **options: AgentToolExecutor(
            *args, **{**options, "now": lambda: datetime(TODAY.year, TODAY.month, TODAY.day, 4, tzinfo=timezone.utc)}))
        monkeypatch.setattr(httpx.Client, "send", self._send)
        monkeypatch.setattr(model_capabilities, "_cache", {MAIN + "/models": (float("inf"), {})})  # what each model can do is not asked

    def _send(self, request, **_):
        body = request.content.decode("utf-8")
        job = CHECK if "product_policy" in body else READ if "INPUT DATA" in body else WRITE
        self.requests.append((job, request.url.host, body))
        if job == CHECK and self.complaint is not None:
            self.replies[CHECK] = [self._complain(json.loads(json.loads(body)["messages"][-1]["content"].rsplit("\n", 1)[1]))]
        waiting = self.replies.get(job) or [""]
        reply = waiting.pop(0) if len(waiting) > 1 else waiting[0]
        if isinstance(reply, Exception):
            raise reply
        content = reply if isinstance(reply, str) else json.dumps(reply, ensure_ascii=False)
        return httpx.Response(200, request=request, json={
            "id": "x", "object": "chat.completion", "created": 0, "model": "main/model", "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            "choices": [{"index": 0, "finish_reason": "length" if isinstance(reply, CutOff) else "stop", "message": {"role": "assistant", "content": content}}]})

    def _complain(self, asked):
        """The check's reply with one complaint about the sentence that holds the disputed words; its fact is a pattern."""
        entry = dict(self.complaint or {})
        words = re.findall(r"\w+", re.sub(r"\[[^\]]*\]", " ", entry.get("words", "")).casefold())
        about = max(asked["claims"], key=lambda claim: sum(word in claim["text"].casefold() for word in words))
        fact = next((int(number) for number, line in asked["record_facts"].items() if re.search(entry.get("fact") or "(?!)", line)), None)
        return {**judged(), "wrong_claims": [{**entry, "id": about["id"], "fact": fact}] if entry else [], "doubt_answers": {number: "right" for number in asked.get("doubts") or {}}}

    def jobs(self):
        return [job for job, _, _ in self.requests]

    def body(self, job, number=0):
        return [json.loads(body) for found, _, body in self.requests if found == job][number]

    def asked_of_the_check(self, number=0):
        """The question, record facts, claims and doubts that the check by meaning got."""
        return json.loads(self.body(CHECK, number)["messages"][-1]["content"].rsplit("\n", 1)[1])

    def ask(self, question, *, rows=None, history=()):
        self.repository = repository = MagicMock(user_id=USER_ID)
        repository.require_session.return_value = {"id": "s", "title": "Existing"}
        repository.find_user_message.return_value = None
        repository.insert_user_message.return_value = {"id": "m"}
        repository.list_messages.return_value = list(history)
        repository.complete_turn.side_effect = lambda **turn: turn["assistant_payload"]
        self.database = StoredClient(second_student() if rows is None else rows)
        return service.CoachingService(repository, self.database).send_message("s", "m", question)["assistant_message"]
