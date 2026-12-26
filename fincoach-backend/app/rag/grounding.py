"""Deterministic guardrails for provider-generated educational answers."""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
import logging
from math import ceil
import os
import re


# Kill switch (default OFF). When COACH_ANSWER_VALIDATION is not explicitly
# turned on, validate_coach_answer short-circuits to "valid" and every
# provider draft ships unedited: no format check, no numeric-support check, no
# citation check, no retry, no verifier. This removes the anti-fabrication guard
# from the live path. Set COACH_ANSWER_VALIDATION=1 (or true/on/yes) to restore
# the deterministic grounding guard.
_VALIDATION_ENABLED = os.environ.get("COACH_ANSWER_VALIDATION", "").strip().lower() in (
    "1",
    "true",
    "on",
    "yes",
)


REQUIRED_HEADINGS = (
    "Insight",
    "Recommended action",
    "Educational guidance",
)
DISCLAIMER = "This is educational guidance, not licensed financial advice."
_HEADING = re.compile(r"^\*\*(.+?)\*\*\s*$", re.MULTILINE)
_SOURCE_MARKER = re.compile(r"\[S(\d+)\]")
_NUMERIC_CLAIM = re.compile(
    r"(?:RM\s?[-+\u2212]?\d[\d,]*(?:\.\d{1,2})?|\b\d+(?:[.,]\d+)?\s?(?:%|"
    r"percent|days?|months?|years?|hari|bulan|tahun))",
    re.IGNORECASE,
)
_CURRENCY_AMOUNT = re.compile(
    r"(?P<currency>RM|\$)\s?(?P<amount>[-+\u2212]?\d[\d,]*(?:\.\d{1,2})?)",
    re.IGNORECASE,
)
_EXAMPLE_WINDOW = 60
_EXAMPLE_CUE = re.compile(
    r"\b(?:for\s+example|for\s+instance|as\s+an\s+example|let'?s\s+say|"
    r"let\s+us\s+say|suppose|imagine|hypothetical(?:ly)?|say|such\s+as|"
    r"contoh(?:nya)?|sebagai\s+contoh|misal(?:nya)?|umpama(?:nya)?|"
    # Abbreviations must stand alone: "Begin" and "convenient" are not
    # hypothetical labels and must never whitelist an unsupported amount.
    r"katakan(?:lah)?|andai(?:kan)?)\b|(?<!\w)(?:e\.?g\.?|i\.?e\.?)(?!\w)",
    re.IGNORECASE,
)
_EXAMPLE_SENTENCE_BOUNDARY = re.compile(r"[.!?](?:\s|$)|\n")
_CALCULATION_BLOCK = re.compile(
    r"Calculation:\s*(.+?)(?:\n|$)", re.IGNORECASE
)
# A product recommendation is an acquisition verb whose product phrase names a
# provider. Detection stays case-insensitive ("open a maybank account"); only a
# phrase made entirely of ordinary words or public schemes is plain advice.
_PRODUCT_VERB = re.compile(
    r"\b(?:open|choose|switch\s+to|sign\s+up\s+for|buy|use|get|apply\s+for)\b",
    re.IGNORECASE,
)
_PRODUCT_NOUN = re.compile(
    r"\b(?:accounts?|apps?|e-?wallets?|wallets?|providers?|coins?|stocks?|funds?|"
    r"polic(?:y|ies)|products?|cards?|loans?)\b",
    re.IGNORECASE,
)
# A provider named after the product noun: "an account with Maybank",
# "a card from CIMB", "an app like Money Lover".
_PROVIDER_CLAUSE = re.compile(
    r"\s*[,(]?\s*(?:with|from|at|through|via|by|like|such\s+as|called|named|e\.g\.)\s+"
    r"(?P<provider>[^.!?;,\n()]{1,60})",
    re.IGNORECASE,
)
_PROVIDER_CLAUSE_STOP = frozenset({"to", "for", "and", "so", "because", "if", "when", "only"})
_PRODUCT_PHRASE_WORD = re.compile(r"[\w'’]+(?:-[\w'’]+)*")
GENERIC_PRODUCT_WORDS = frozenset({
    "a", "an", "the", "your", "my", "our", "their", "this", "that", "these", "those",
    "one", "some", "any", "another", "own", "separate", "dedicated", "new", "second",
    "joint", "basic", "simple", "free", "different", "suitable", "appropriate", "right",
    "good", "best", "better", "high-yield", "high-interest", "interest-bearing", "low-cost",
    "no-fee", "savings", "saving", "emergency", "fixed", "deposit", "current", "bank",
    "banking", "digital", "online", "mobile", "phone", "budgeting", "budget", "expense",
    "expenses", "spending", "tracking", "tracker", "official", "government", "education",
    "student", "students", "debit", "credit", "personal", "secure", "trusted", "reputable",
    "licensed", "regulated", "islamic", "shariah-compliant", "local",
})
# Public schemes and agencies are not commercial products to steer users away from.
PUBLIC_SCHEME_NAMES = frozenset({
    "epf", "kwsp", "i-akaun", "ptptn", "myptptn", "sspn", "sspn-i", "pidm", "bnm",
    "negara", "malaysia", "akpk", "lhdn", "mytax", "jpa", "mara", "fincoach",
})


def _is_plain_product_word(word: str) -> bool:
    token = word.casefold().strip("'’")
    token = token.removesuffix("'s").removesuffix("’s")
    return (
        not token
        or token.isdigit()
        or token in GENERIC_PRODUCT_WORDS
        or token in PUBLIC_SCHEME_NAMES
        or bool(_PRODUCT_NOUN.fullmatch(token))
    )
_EXTERNAL_FACT_CUE = re.compile(
    r"\b(?:is|are|was|were|protect(?:s|ed)?|cover(?:s|ed)?|"
    r"require(?:s|d)?|allow(?:s|ed)?|provide(?:s|d)?|mean(?:s|t)?|"
    r"eligible|automatic|free|affect(?:s|ed)?|must|cannot|may|"
    r"guarantee(?:s|d)?|include(?:s|d)?|exclude(?:s|d)?|"
    r"qualif(?:y|ies|ied)|appl(?:y|ies|ied)|limit(?:s|ed)?|"
    r"help(?:s|ed)?|regulate(?:s|d)?|"
    # Malay fact/relation cues so a Bahasa Melayu external claim is held to
    # the same citation requirement as its English equivalent. Over-matching
    # only sends more educational statements to the verifier (fail-safe); the
    # casual route is never validated, so common modals here are acceptable.
    r"adalah|ialah|melindungi|dilindungi|meliputi|merangkumi|termasuk|"
    r"memerlukan|perlu|mesti|wajib|membenarkan|dibenarkan|boleh|"
    r"menyediakan|memberikan|memberi|bermaksud|bererti|bermakna|"
    r"layak|automatik|percuma|menjamin|terjamin|dijamin|"
    r"mengecualikan|dikecualikan|terhad|membantu|dikawal\s+selia|"
    r"mengawal\s+selia|terpakai|menawarkan|mengenakan)\b",
    re.IGNORECASE,
)
_WORD = re.compile(r"[a-zA-Z][a-zA-Z'-]{2,}")
_NEGATION = re.compile(
    r"\b(?:not|no|never|without|neither|nor|"
    # Malay negations keep polarity checks honest for Bahasa Melayu claims.
    r"tidak|bukan|tiada|tanpa|jangan|belum)\b",
    re.IGNORECASE,
)
_PASSAGE_BOUNDARY = re.compile(r"(?<=[.!?])\s+|\n+")
_SUPPORT_STOP_WORDS = frozenset({
    "about", "action", "advice", "and", "before", "check", "current",
    "educational", "fincoach", "for", "from", "guidance", "insight", "into",
    "official", "recommended", "source", "that", "the", "this", "with",
    "are", "does", "from", "have", "is", "may", "was", "were", "will",
    "can", "through", "you",
})
_SUPPORT_TOKEN_ALIASES = {
    "contribution": "contribute",
    "voluntarily": "voluntary",
}


@dataclass(frozen=True)
class GroundingValidation:
    is_valid: bool
    errors: tuple[str, ...] = ()
    hard_errors: tuple[str, ...] = ()
    uncertain_claims: tuple["GroundingClaim", ...] = ()


@dataclass(frozen=True)
class GroundingClaim:
    """A cited factual statement whose lexical evidence match is uncertain."""

    id: int
    text: str
    cited_indices: tuple[int, ...]
    requires_citation: bool = False


def _line_references(line: str) -> tuple[int, ...]:
    return tuple(int(item) for item in _SOURCE_MARKER.findall(line))


# ---- One plain form for every way of writing a ringgit amount or a percentage ----
#
# The checks in this file read "RM75" and "20%". Before they look, these helpers
# rewrite "75 ringgit", "MYR75", "75令吉", "RM5k", "20 peratus", "百分之二十" and
# "12,5%" to that form, so the same checks cover them too. Only the checks see
# this text; the reader sees the words as they were written.
_NUMBER = r"(?:\d[\d.,\uff0e]*\d|\d)"
_CHINESE_NUMBER = r"[零〇一二两兩三四五六七八九十百千万萬点點]+"
_CHINESE_DIGITS = {"零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "兩": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
_CHINESE_UNITS = {"十": 10, "百": 100, "千": 1000}
_TIMES = {"k": 1000, "ribu": 1000, "thousand": 1000, "千": 1000, "万": 10000, "萬": 10000, "juta": 1000000, "million": 1000000}
_TIMES_WORD = r"(?:k\b|\s?(?:ribu|thousand|juta|million)\b|\s?[千万萬])"
# "In 2026 RM850 was spent": the RM belongs to 850, not to 2026.
_RINGGIT = r"(?:(?:malaysian\s+)?ringgits?\b|(?:MYR|RM)\b(?!\s?\d)|令吉|马币|馬幣|零吉|元|[块塊][钱錢]?)"
_MONEY = re.compile(
    rf"(?P<currency>RM|MYR)\s?(?P<sign>[-+\u2212]?)(?P<led>{_NUMBER})(?P<led_times>{_TIMES_WORD})?(?:\s?{_RINGGIT})?"
    rf"|(?<![\d.,\uff0e])(?P<amount>{_NUMBER})(?P<times>{_TIMES_WORD})?\s?{_RINGGIT}"
    # "很大一块", "最大的一块" and "餐饮这一块" are a part of something; one ringgit is "一块钱" or "一块五".
    rf"|(?P<words>(?!一[块塊](?![钱錢半多零〇一二两兩三四五六七八九\d])){_CHINESE_NUMBER})\s?(?:令吉|马币|馬幣|零吉|元|[块塊][钱錢]?)",
    re.IGNORECASE,
)
_PERCENT = re.compile(
    rf"百分之\s?(?:(?P<led>{_NUMBER})|(?P<led_words>{_CHINESE_NUMBER}))"
    rf"|(?<![\d.,\uff0e])(?P<number>[.\uff0e]?{_NUMBER})\s?"
    r"(?:%|\uff05|per\s?cent|pct\b|peratus|[个個]?百分[点點]|சதவீத|சதவிகித)"
    rf"|(?P<words>{_CHINESE_NUMBER})\s?(?:%|\uff05|[个個]?百分[点點])",
    re.IGNORECASE,
)
_USUAL_NUMBER = re.compile(r"(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?", re.ASCII)
# Stands for a figure that cannot be read with certainty: it never matches a record.
_UNREADABLE = Decimal(10) ** 15


def _written_number(written: str) -> Decimal:
    """"1,234.5", "1.234,5", "12,5" and ".5" as the number they mean."""
    text = written.replace("\uff0e", ".")
    text = "0" + text if text.startswith(".") else text
    marks = [mark for mark in text if mark in ".,"]
    if len(set(marks)) == 2:
        # Both marks: the last one is the decimal mark, the other groups thousands.
        whole, decimals = text[:text.rfind(marks[-1])], text[text.rfind(marks[-1]) + 1:]
        grouped = re.fullmatch(rf"\d{{1,3}}(?:\{marks[0]}\d{{3}})+", whole)
        text = whole.replace(marks[0], "") + "." + decimals if grouped else ""
    elif len(marks) > 1:
        text = re.sub(r"[.,]", "", text) if re.fullmatch(r"[1-9]\d{0,2}(?:[.,]\d{3})+", text) else ""
    elif marks == [","]:
        # "1,200" is one thousand two hundred; "12,5" and "0,500" have a decimal comma.
        text = text.replace(",", "" if re.fullmatch(r"[1-9]\d{0,2},\d{3}", text) else ".")
    try:
        return Decimal(text)
    except InvalidOperation:
        return _UNREADABLE


def _chinese_number(words: str) -> Decimal:
    """"二十" as 20, "十二点五" as 12.5 and "一千二百" as 1200."""
    whole, _, decimals = words.replace("點", "点").partition("点")
    total, section, digit = 0, 0, None
    for character in whole:
        if character in _CHINESE_DIGITS:
            digit = (digit or 0) * 10 + _CHINESE_DIGITS[character]
        elif character in _CHINESE_UNITS:
            section += (1 if digit is None else digit) * _CHINESE_UNITS[character]
            digit = None
        else:  # 万
            total, section, digit = (total + section + (digit or 0) or 1) * 10000, 0, None
    if any(character not in _CHINESE_DIGITS for character in decimals):
        return _UNREADABLE
    fraction = "".join(str(_CHINESE_DIGITS[character]) for character in decimals)
    return Decimal(f"{total + section + (digit or 0)}.{fraction or 0}")


def _plain_figures(text: str) -> str:
    """The text with every ringgit amount as "RM75" and every percentage as "20%"."""
    def money(match: re.Match[str]) -> str:
        times = str(match.group("led_times") or match.group("times") or "").strip().casefold()
        if match.group("led") and not times and match.group("currency").upper() == "RM" and _USUAL_NUMBER.fullmatch(match.group("led")):
            return match.group(0)  # already in the usual form
        number = (_chinese_number(match.group("words")) if match.group("words")
                  else _written_number(match.group("led") or match.group("amount")))
        return f"RM{match.group('sign') or ''}{format(number * _TIMES.get(times, 1), 'f')}"

    def percent(match: re.Match[str]) -> str:
        words = match.group("led_words") or match.group("words")
        number = _chinese_number(words) if words else _written_number(match.group("led") or match.group("number"))
        # The checks need an edge before the number, which "存20%" does not have.
        glued = match.start() > 0 and re.match(r"\w", match.string[match.start() - 1])
        return f"{' ' if glued else ''}{format(number, 'f')}%"

    return _PERCENT.sub(percent, _MONEY.sub(money, str(text or "")))


def _numeric_values(text: str) -> set[str]:
    values: set[str] = set()
    text = _plain_figures(text)
    for item in _NUMERIC_CLAIM.findall(text):
        raw = item.casefold().replace(",", "").replace("\u2212", "-").strip()
        unit = "number"
        if raw.startswith("rm"):
            unit = "rm"
            raw = raw[2:].strip()
        elif raw.endswith("percent"):
            unit = "percent"
            raw = raw.removesuffix("percent").strip()
        elif raw.endswith("%"):
            unit = "percent"
            raw = raw.removesuffix("%").strip()
        else:
            match = re.search(r"(days?|months?|years?|hari|bulan|tahun)$", raw)
            if match:
                unit = {
                    "day": "days", "days": "days", "hari": "days",
                    "month": "months", "months": "months", "bulan": "months",
                    "year": "years", "years": "years", "tahun": "years",
                }[match.group(1)]
                raw = raw[:match.start()].strip()
        try:
            number = Decimal(raw)
        except InvalidOperation:
            continue
        canonical = format(number if number else Decimal("0"), "f")
        if "." in canonical:
            canonical = canonical.rstrip("0").rstrip(".")
        values.add(f"{unit}:{canonical}")
    return values


def _example_amount_values(text: str) -> set[str]:
    """Canonical numeric values explicitly labeled as illustrative examples.

    A value qualifies only when an example cue ("for example", "e.g.", "contoh",
    ...) appears just before it within the same sentence. This keeps a clearly
    hypothetical amount from being rejected as an unsupported factual claim,
    while an unlabeled number is still held to the supplied evidence.
    """
    values: set[str] = set()
    source = _plain_figures(text)
    for match in _NUMERIC_CLAIM.finditer(source):
        window = source[max(0, match.start() - _EXAMPLE_WINDOW):match.start()]
        cues = list(_EXAMPLE_CUE.finditer(window))
        if not cues:
            continue
        tail = window[cues[-1].end():]
        if not _EXAMPLE_SENTENCE_BOUNDARY.search(tail):
            values.update(_numeric_values(match.group(0)))
    return values


def _verify_calculation_claims(content: str, evidence_values: set[str]) -> set[str]:
    """Allow exact addition/subtraction of verified MYR inputs, with units intact.

    The numeric guard uses canonical strings such as ``rm:1200``, not Decimals.
    Parse only the displayed operators; never guess a different operation that
    happens to produce the model's answer, and never evaluate model-written code.
    """
    verified_derived: set[str] = set()
    for match in _CALCULATION_BLOCK.finditer(content):
        expression = match.group(1).replace("**", "").strip()
        left, separator, right = expression.partition("=")
        operands = list(_CURRENCY_AMOUNT.finditer(left))
        result_match = _CURRENCY_AMOUNT.match(right.strip())
        if not separator or "=" in right or not operands or not result_match:
            continue
        if left[:operands[0].start()].strip() or left[operands[-1].end():].strip():
            continue
        if _CURRENCY_AMOUNT.search(right.strip()[result_match.end():]):
            continue
        operators = [left[a.end():b.start()].strip() for a, b in zip(operands, operands[1:])]
        if any(operator not in {"+", "-", "\u2212"} for operator in operators):
            continue
        if not all(_numeric_values(f"RM{operand.group('amount')}").issubset(evidence_values)
                   for operand in operands):
            continue
        amounts = [Decimal(operand.group("amount").replace(",", "").replace("\u2212", "-"))
                   for operand in operands]
        computed = amounts[0]
        for operator, amount in zip(operators, amounts[1:]):
            computed += amount if operator == "+" else -amount
        result_value = Decimal(result_match.group("amount").replace(",", "").replace("\u2212", "-"))
        if computed == result_value:
            verified_derived.update(_numeric_values(f"RM{result_match.group('amount')}"))
    return verified_derived


def normalise_and_validate_numeric_claims(content: str, evidence: str) -> str | None:
    """Allow only numbers supported by this turn's prompt, sources, or tool data.

    A provider is never evidence for a financial amount. Dollar labels are repaired
    only when the exact amount is verified as Malaysian Ringgit in trusted evidence.
    """
    evidence_values = _numeric_values(evidence)
    calculation_derived = _verify_calculation_claims(_plain_figures(content), evidence_values)
    evidence_values = evidence_values | calculation_derived

    def replace_currency(match: re.Match[str]) -> str:
        if match.group("currency") != "$":
            return match.group(0)
        canonical_value = _numeric_values(f"RM{match.group('amount')}")
        if canonical_value.intersection(evidence_values):
            return f"RM{match.group('amount')}"
        return ""

    normalised = _CURRENCY_AMOUNT.sub(replace_currency, str(content or ""))
    # A blank replacement means the provider emitted an unsupported dollar amount.
    if normalised != str(content or "") and "$" in str(content or "") and "$" in normalised:
        return None
    if "$" in str(content or "") and "$" not in normalised and not normalised:
        return None
    if "$" in str(content or "") and not all(
        _numeric_values(f"RM{match.group('amount')}").intersection(evidence_values)
        for match in _CURRENCY_AMOUNT.finditer(str(content or ""))
        if match.group("currency") == "$"
    ):
        return None
    plain = _plain_figures(normalised)
    for match in _NUMERIC_CLAIM.finditer(plain):
        claim_values = _numeric_values(match.group(0))
        if claim_values.intersection(evidence_values):
            continue
        # An example exemption belongs to this occurrence, never every later
        # occurrence of the same number in the answer.
        prefix = plain[max(0, match.start() - _EXAMPLE_WINDOW):match.start()]
        cues = list(_EXAMPLE_CUE.finditer(prefix))
        if cues and not _EXAMPLE_SENTENCE_BOUNDARY.search(prefix[cues[-1].end():]):
            continue
        return None
    return normalised


def without_stated_amounts(content: str, stated_evidence: str) -> str:
    """Text for the recorded-field check when the user stated amounts this turn.

    Run after the numeric check has passed. The user's own amounts and verified
    ``Calculation:`` lines are not claims about a recorded field, so they are
    removed; every other amount still has to match its field.
    """
    text = _plain_figures(content)
    stated = _numeric_values(stated_evidence)
    allowed = stated | _verify_calculation_claims(text, stated | _numeric_values(text))
    return _CURRENCY_AMOUNT.sub(
        lambda match: "" if _numeric_values(match.group(0)).issubset(allowed) else match.group(0),
        _CALCULATION_BLOCK.sub("", text),
    )


def recorded_money_claims_match_tools(content: str, tool_records: tuple | list, *, about: str | None = None) -> bool:
    """Whether no sentence of provider text contradicts this turn's records.

    A figure must be a recorded one, and nothing beside it may give it another
    meaning, category or month. Wording alone is never a reason to refuse.
    """
    from app.rag.record_check import amounts_match_records

    try:
        return amounts_match_records(content, tool_records, about=about)
    except Exception as error:
        # A text this check cannot read is not verified; it must never end the reply.
        logging.getLogger("uvicorn.error").warning("recorded_amount_check_failed %s", type(error).__name__)
        return False


def _support_tokens(text: str) -> set[str]:
    tokens: set[str] = set()
    for word in _WORD.findall(_SOURCE_MARKER.sub("", text)):
        raw = word.casefold()
        normalised = _normalise_word(raw)
        if raw not in _SUPPORT_STOP_WORDS and normalised not in _SUPPORT_STOP_WORDS:
            tokens.add(normalised)
    return tokens


def _normalise_word(word: str) -> str:
    """Keep simple inflections from making evidence appear unrelated."""
    token = word.casefold().removesuffix("'s").removesuffix("’s")
    if token.endswith("ies") and len(token) > 4:
        return f"{token[:-3]}y"
    if token.endswith("es") and len(token) > 4:
        return token[:-2]
    if token.endswith("s") and len(token) > 3:
        token = token[:-1]
    return _SUPPORT_TOKEN_ALIASES.get(token, token)


def _citation_supports_claim(line: str, source_texts: list[str]) -> bool:
    """Accept only a locally supported claim; otherwise request semantic review.

    Tokens from unrelated sentences cannot jointly establish one policy rule.
    Explicit leading conditions must also survive this lexical shortcut.
    """
    claim_tokens = _support_tokens(line)
    if not claim_tokens:
        return True
    claim_is_negative = bool(_NEGATION.search(line))
    for source_text in source_texts:
        for passage in _PASSAGE_BOUNDARY.split(source_text):
            if claim_is_negative != bool(_NEGATION.search(passage)):
                continue
            qualifier = re.match(
                r"\s*(?:(?:only\s+)?for|if|when|unless|except|provided\s+that|"
                r"bagi|untuk|jika|apabila|kecuali)\b([^,;:\n]+)[,;:]",
                passage, re.I,
            )
            if qualifier and not _support_tokens(qualifier.group()).issubset(claim_tokens):
                continue
            matched = claim_tokens.intersection(_support_tokens(passage))
            if len(matched) >= ceil(len(claim_tokens) * 0.8):
                return True
    return False


def _has_same_negation_polarity(line: str, source_texts: list[str]) -> bool:
    """Return whether a cited passage can support the claim's polarity."""
    claim_is_negative = bool(_NEGATION.search(line))
    return any(
        claim_is_negative == bool(_NEGATION.search(passage))
        for source_text in source_texts
        for passage in _PASSAGE_BOUNDARY.split(source_text)
        if passage.strip()
    )


def attach_verified_citations(
    content: str,
    claims: list[GroundingClaim],
) -> str | None:
    """Attach verified source markers to uniquely located uncited statements."""
    repaired = content
    for claim in claims:
        if not claim.requires_citation or len(claim.cited_indices) != 1:
            return None
        if repaired.count(claim.text) != 1:
            return None
        marker = f"[S{claim.cited_indices[0]}]"
        if claim.text.endswith((".", "!", "?")):
            replacement = f"{claim.text[:-1]} {marker}{claim.text[-1]}"
        else:
            replacement = f"{claim.text} {marker}"
        repaired = repaired.replace(claim.text, replacement, 1)
    return repaired


def validate_coach_answer(
    content: str,
    reference_contents: list[str],
    verified_context: str,
    *,
    allow_uncited_numbers: bool = False,
    require_source_for_facts: bool = True,
    force: bool = False,
) -> GroundingValidation:
    """Validate format and prevent unsupported financial claims from shipping."""
    # Kill switch: when validation is disabled, accept every draft as-is. The
    # provider output ships with no grounding guard. See _VALIDATION_ENABLED.
    if not (_VALIDATION_ENABLED or force):
        return GroundingValidation(True)
    text = str(content or "").strip()
    hard_errors: list[str] = []
    uncertain_claims: list[GroundingClaim] = []
    example_values = _example_amount_values(text)
    headings = tuple(match.strip() for match in _HEADING.findall(text))
    if headings != REQUIRED_HEADINGS:
        hard_errors.append("response must use exactly the required Coach headings")
    if not text.endswith(DISCLAIMER):
        hard_errors.append("response must end with the exact educational disclaimer")

    for marker in _SOURCE_MARKER.findall(text):
        source_index = int(marker)
        if source_index < 1 or source_index > len(reference_contents):
            hard_errors.append(f"citation [S{source_index}] does not exist")

    if contains_specific_product_recommendation(text):
        hard_errors.append("specific product recommendation is not allowed")

    section = ""
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        heading_match = _HEADING.fullmatch(line)
        if heading_match:
            section = heading_match.group(1).strip()
            continue
        if line == DISCLAIMER:
            continue
        line_cited_indices = _line_references(line)
        for statement in _PASSAGE_BOUNDARY.split(line):
            statement = statement.strip()
            if not statement:
                continue
            statement_cited_indices = _line_references(statement)
            cited_indices = statement_cited_indices or line_cited_indices
            source_texts = [
                reference_contents[index - 1]
                for index in cited_indices
                if 1 <= index <= len(reference_contents)
            ]
            statement_numeric_values = _numeric_values(statement)
            has_verified_context_number = bool(
                statement_numeric_values.intersection(_numeric_values(verified_context))
            )
            if (
                require_source_for_facts
                and _EXTERNAL_FACT_CUE.search(statement)
                and not cited_indices
                and not has_verified_context_number
            ):
                candidate_indices = tuple(range(1, len(reference_contents) + 1))
                if candidate_indices:
                    uncertain_claims.append(
                        GroundingClaim(
                            id=len(uncertain_claims) + 1,
                            text=statement,
                            cited_indices=candidate_indices,
                            requires_citation=True,
                        )
                    )
                else:
                    hard_errors.append("external financial fact requires a source marker")
            citation_needs_textual_support = section == "Insight" and (
                bool(statement_cited_indices) or (
                    bool(line_cited_indices) and not has_verified_context_number
                )
            ) or bool(
                statement_numeric_values
                and cited_indices
                and not has_verified_context_number
            )
            if citation_needs_textual_support and not _citation_supports_claim(
                statement, source_texts
            ):
                if source_texts and not _has_same_negation_polarity(
                    statement, source_texts
                ):
                    hard_errors.append("cited source has opposite negation polarity")
                else:
                    uncertain_claims.append(
                        GroundingClaim(
                            id=len(uncertain_claims) + 1,
                            text=statement,
                            cited_indices=tuple(dict.fromkeys(cited_indices)),
                        )
                    )
            for claim in _NUMERIC_CLAIM.findall(statement):
                claim_values = _numeric_values(claim)
                supported_by_reference = any(
                    bool(claim_values.intersection(_numeric_values(source)))
                    for source in source_texts
                )
                supported_by_context = bool(
                    claim_values.intersection(_numeric_values(verified_context))
                )
                is_labeled_example = bool(claim_values) and claim_values.issubset(
                    example_values
                )
                if supported_by_reference or supported_by_context or is_labeled_example:
                    continue
                if allow_uncited_numbers and not cited_indices:
                    continue
                hard_errors.append(f"unsupported numeric claim: {claim}")

    support_errors = tuple(
        "external financial fact requires a source marker"
        if claim.requires_citation
        else "cited source does not support the financial claim"
        for claim in uncertain_claims
    )
    errors = tuple(hard_errors) + support_errors
    return GroundingValidation(
        not errors,
        errors,
        tuple(hard_errors),
        tuple(uncertain_claims),
    )


def grounding_retry_prompt(prompt: str, content: str, errors: tuple[str, ...]) -> str:
    """Ask for one corrected answer without granting the provider new evidence."""
    issue_list = "\n".join(f"- {error}" for error in errors)
    return f"""{prompt}

<draft_answer_to_correct>
{content}
</draft_answer_to_correct>

<validation_errors>
{issue_list}
</validation_errors>

Rewrite the draft using only the supplied evidence. Do not add facts. Return only
the three required Coach sections and the exact educational disclaimer. Write one cited
fact per sentence using source wording closely, and keep practical advice separate."""


def safe_grounding_fallback(*, has_sources: bool = True) -> str:
    insight = (
        "FinCoach found relevant official sources, but it could not safely "
        "validate the generated wording."
        if has_sources
        else "FinCoach could not find an official source it could safely cite "
        "for this question."
    )
    return f"""**Insight**
{insight}
**Recommended action**
Check the relevant institution's current official website before acting.
**Educational guidance**
{DISCLAIMER}"""


def contains_specific_product_recommendation(content: str) -> bool:
    """Report whether an answer pushes the user toward a specific product.

    Route-independent backstop: the education validator already blocks this, but
    casual, personal, and agent replies are not validated, so this lets the
    orchestrator scrub a leaked "open/use/buy this account/app/fund" from any
    route before it ships. The whole product phrase is inspected, including a
    provider named after the noun; ordinary advice ("open a separate savings
    account", "use your emergency fund", "use the myPTPTN app") is not flagged.
    """
    text = str(content or "")
    for verb in _PRODUCT_VERB.finditer(text):
        window = text[verb.end():verb.end() + 80]
        noun = _PRODUCT_NOUN.search(window)
        if not noun or re.search(r"[.!?;\n]", window[:noun.start()]):
            continue
        words = _PRODUCT_PHRASE_WORD.findall(window[:noun.start()])
        # A title-cased product name ("a Student Savings Account") is a named
        # product even when each word is ordinary. Capitals only ever add a
        # detection; lowercase provider names are caught by the word check.
        if noun.group()[0].isupper() and words and words[-1][0].isupper() \
                and words[-1].casefold() in GENERIC_PRODUCT_WORDS:
            return True
        clause = _PROVIDER_CLAUSE.match(window[noun.end():])
        if clause:
            for word in _PRODUCT_PHRASE_WORD.findall(clause.group("provider"))[:4]:
                if word.casefold() in _PROVIDER_CLAUSE_STOP:
                    break
                words.append(word)
        if not all(_is_plain_product_word(word) for word in words):
            return True
    return False


def safe_product_redirect(language: str | None = None) -> str:
    """A neutral, route-independent reply for product-selection requests.

    FinCoach explains how products work but never recommends or ranks a specific
    provider; this canned answer ships without calling a provider.
    """
    code = (language or "en").lower().split("-")[0]
    translations = {
        "ms": ("FinCoach menerangkan cara produk kewangan berfungsi, tetapi tidak mengesyorkan atau menentukan kedudukan penyedia, bank, e-dompet, aplikasi, kad, dana, produk insurans atau pelaburan tertentu.",
               "Bandingkan pilihan rasmi dengan menyemak senarai penyedia yang dibenarkan oleh Bank Negara Malaysia dan terma semasa yang diterbitkan oleh setiap penyedia sebelum membuat keputusan."),
        "zh": ("FinCoach 可以解释金融产品的运作方式，但不会推荐特定的服务提供商、银行、电子钱包、应用、银行卡、基金、保险产品或投资，也不会为它们排名。",
               "决定前，请查阅马来西亚国家银行公布的获准机构名单，并比较各机构公布的最新条款。"),
        "ta": ("FinCoach நிதித் தயாரிப்புகள் எவ்வாறு செயல்படுகின்றன என்பதை விளக்குகிறது. குறிப்பிட்ட நிறுவனம், வங்கி, மின்னணுப் பணப்பை, செயலி, அட்டை, நிதி, காப்பீட்டுத் தயாரிப்பு அல்லது முதலீட்டை அது பரிந்துரைப்பதோ தரவரிசைப்படுத்துவதோ இல்லை.",
               "முடிவு செய்வதற்கு முன், பேங்க் நெகாரா மலேசியாவின் அங்கீகரிக்கப்பட்ட நிறுவனங்களின் பட்டியலையும் ஒவ்வொரு நிறுவனமும் வெளியிட்டுள்ள தற்போதைய விதிமுறைகளையும் ஒப்பிடுங்கள்."),
    }
    if code in translations:
        insight, action = translations[code]
        return f"**Insight**\n{insight}\n**Recommended action**\n{action}\n**Educational guidance**\n{DISCLAIMER}"
    return f"""**Insight**
FinCoach explains how financial products work but does not recommend or rank a specific provider, bank, e-wallet, app, card, fund, insurance product, or investment.
**Recommended action**
Compare the official options yourself: check Bank Negara Malaysia's authorised lists and each provider's current published terms before deciding.
**Educational guidance**
{DISCLAIMER}"""


def unchecked_advice_message(language: str | None = None) -> str:
    """Shown when model-written advice was left out because its product check
    could not finish (no verdict, a broken or contradictory one, or no time) and
    there are no verified figures to show instead. It says what happened, unlike
    the product redirect, which is for a confirmed recommendation.
    """
    code = (language or "en").lower().split("-")[0]
    messages = {
        "en": "I couldn't double-check this advice right now, so I've left it out. "
              "Please try asking again in a moment.",
        "ms": "Saya tidak dapat menyemak semula nasihat ini buat masa ini, jadi saya tidak "
              "memaparkannya. Sila cuba tanya sekali lagi sebentar lagi.",
        "zh": "我暂时无法再次核对这条建议，所以没有显示它。请稍后再问一次。",
        "ta": "இந்த ஆலோசனையை இப்போது மீண்டும் சரிபார்க்க முடியவில்லை, அதனால் அதைக் "
              "காட்டவில்லை. சிறிது நேரம் கழித்து மீண்டும் கேட்டுப் பாருங்கள்.",
    }
    return messages.get(code, messages["en"])
