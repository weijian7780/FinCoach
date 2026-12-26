"""Shared text normalisation: for matching intent, and for checking figures.

Deterministic routing spreads its own ad-hoc whitespace handling across several
modules. This helper gives them one consistent normaliser for *matching intent*
— it must never be used to parse dates, amounts, or category names, which always
read the ORIGINAL message.

It does two safe things and nothing else:

* collapse runs of whitespace to single spaces;
* expand a small allow-list of hyphenated financial compound phrases
  ("savings-goal" -> "savings goal") so grammatical variants match the routing
  patterns, which were written with whitespace between the words.

It deliberately does NOT:

* lowercase — every routing pattern already compiles with ``re.IGNORECASE``;
* rewrite "spend" — "spend" as a noun vs a verb is decided in context by the
  router, not here (blindly widening it would misread "spend time with friends");
* touch any hyphen outside the allow-list — so ISO dates ("2026-09-22"), negative
  amounts ("-50"), and hyphenated category names ("Take-away") survive unchanged.
"""

from __future__ import annotations

import re

# Hyphenated spellings of multi-word finance phrases the routing patterns expect
# to see with a space. Longest first so "savings-goals" wins over "savings-goal".
_COMPOUND_REPLACEMENTS: tuple[tuple[str, str], ...] = (
    ("savings-goals", "savings goals"),
    ("saving-goals", "saving goals"),
    ("savings-goal", "savings goal"),
    ("saving-goal", "saving goal"),
    ("savings-plan", "savings plan"),
    ("saving-plan", "saving plan"),
    ("emergency-fund", "emergency fund"),
)
_COMPOUND_PATTERN = re.compile(
    r"\b(?:" + "|".join(
        re.escape(key).replace(r"\-", r"[-\u2010-\u2014]")
        for key, _ in _COMPOUND_REPLACEMENTS
    ) + r")\b",
    re.IGNORECASE,
)
_COMPOUND_MAP = {key.lower(): value for key, value in _COMPOUND_REPLACEMENTS}


# ---- Figures and dates as the checks read them; the reader always sees the original ----

_CHINESE = r"\u3400-\u9fff"
# Full-width digits, letters, "％" and "．" as their ordinary forms.
_FULL_WIDTH = {code: code - 0xFEE0 for code in (*range(0xFF10, 0xFF1A), *range(0xFF21, 0xFF3B), *range(0xFF41, 0xFF5B), 0xFF05, 0xFF0E)}
_ODD_SPACES = re.compile(r"[\u00a0\u2002-\u200a\u202f\u3000]")
# "11 月", "5 笔", "第 3": writers put a space between a number and a Chinese character, or not.
_LOOSE_NUMBER = re.compile(rf"(?<=\d)\s+(?=[{_CHINESE}])|(?<=[{_CHINESE}])\s+(?=\d)")
_CHINESE_MONTH = re.compile(r"(?<![\d每])(十[一二]?|[一二三四五六七八九])月(?![\d一二三四五六七八九十])")
_CHINESE_NUMBERS = {word: number for number, word in enumerate("一 二 三 四 五 六 七 八 九 十 十一 十二".split(), 1)}


def plain_figures_text(text: str) -> str:
    """One way of writing for numbers and months: "１１ 月", "11 月" and "十一月" all become "11月"."""
    text = _ODD_SPACES.sub(" ", str(text or "")).translate(_FULL_WIDTH)
    text = _LOOSE_NUMBER.sub("", text)
    return _CHINESE_MONTH.sub(lambda match: f"{_CHINESE_NUMBERS[match.group(1)]}月", text)


def quoted_span(words: str, text: str) -> tuple[int, int] | None:
    """Where a text says these words, or None. How the quote writes capitals, spaces, dots, brackets and
    apostrophes does not matter, and "..." in it stands for words that were left out."""
    start, end, between = -1, 0, r"[\W_]*"
    for part in re.split(r"\.{3}|…", words):
        pieces = re.findall(rf"[{_CHINESE}]|[^\W_{_CHINESE}]+", part)
        if not pieces:
            continue
        found = re.compile(rf"(?<![A-Za-z0-9]){between.join(map(re.escape, pieces))}(?![A-Za-z0-9])", re.IGNORECASE).search(text, end)
        if not found:
            return None
        start, end = found.start() if start < 0 else start, found.end()
    return (start, end) if start >= 0 else None


def quoted_at(words: str, text: str) -> int:
    """The place where a text begins to say these words, or -1."""
    span = quoted_span(words, text)
    return span[0] if span else -1


def normalize_for_intent(message: str) -> str:
    """Return a whitespace-collapsed, compound-expanded copy for intent matching.

    The original ``message`` must still be used for any date/amount/category
    resolution — this output is only safe for deciding *what the user is asking*.
    """
    collapsed = " ".join((message or "").strip().split())
    if not collapsed:
        return collapsed
    return _COMPOUND_PATTERN.sub(
        lambda match: _COMPOUND_MAP[
            re.sub(r"[\u2010-\u2014]", "-", match.group(0)).lower()
        ], collapsed
    )
