"""What is said when none of the AI's words can be used: never ready-made advice.

The user then sees the figures that code worked out from the records, and one honest line that a
personal explanation is missing. Advice itself is only ever written by the AI for this user's records.
"""

from __future__ import annotations

ADVICE_GOALS = frozenset({"advise", "plan"})
_NOTICE = {
    "en": "I can't add a personal explanation right now, so these are only the figures from your records.",
    "ms": "Saya tidak dapat menambah penjelasan peribadi buat masa ini, jadi ini hanya angka daripada rekod anda.",
    "zh": "我现在无法补充个人化的说明，所以这里只有你记录里的数字。",
}
_NO_STEP = {
    "en": "I can't add a personal next step right now.",
    "ms": "Saya tidak dapat menambah langkah peribadi buat masa ini.",
    "zh": "我现在无法补充个人化的下一步。",
}


def _in(messages: dict[str, str], language: str | None) -> str:
    return messages.get((language or "en").split("-")[0], messages["en"])


def availability_notice(language: str | None) -> str:
    """For figures that stand without any words of the AI."""
    return _in(_NOTICE, language)


def no_step_notice(language: str | None) -> str:
    """For advice whose steps all had to go while the rest of it is right."""
    return _in(_NO_STEP, language)
