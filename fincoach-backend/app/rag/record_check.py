"""Does a sentence of the AI contradict the user's records?

The AI decides what it says and how. Code settles only what arithmetic and the records can settle:

1. an amount, a count or a share that is in no record;
2. an amount given another meaning, owner or month, when the records hold another value for exactly that;
3. an amount called more, less or enough when it is not;
4. a wrong rank, rise or fall, and a limit said to be passed, kept or missing when it is not;
5. a step that can no longer be taken this month;
6. something the coach or the app is said to have done (``coach_deeds``).

The AI may write as freely as it likes: other wording, slang, mixed languages, opinions, suggestions and
careful guesses are never a reason. Code crosses a sentence out by itself only where it cannot misread it:
plain arithmetic, or a short statement with one figure. In anything longer ``RecordCheck.doubts`` puts a
question to the check by meaning (``verifier.judge_product_policy``). Without an answer a sentence goes only
when the question was about an amount (``AMOUNT_DOUBTS``).
``kept_text`` cuts a whole reply into sentences and takes out only the wrong ones.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from decimal import Decimal, InvalidOperation
from typing import Any
from zoneinfo import ZoneInfo

from app.rag.action_policy import ground_disabled_action_offer, is_unverified_action_claim
from app.rag.coach_deeds import claims_a_deed
from app.rag.grounding import _EXAMPLE_CUE, _plain_figures
from app.rag.kept_text import KeptText
from app.rag.record_facts import (
    BILL, COUNT, DAILY, DOWN, GAP, INCOME, LEFT, LIMIT, MONEY, PACE, OTHER, OVER, PAYMENT, PERCENT, PLANNED, SAVED, SET_ASIDE, SHARE,
    SHORT, SPARE, SPENT, TARGET, TO_GO, UP, EQUAL, GREATER, LESS, Fact, called, operator_of, recorded_facts)
from app.rag.text_normalize import plain_figures_text, quoted_span

# In the text that is searched one character stands for a figure, a category or goal, a month, or a rank.
# Every repeating group is possessive ("*+"): it never gives back what it read, so a reply that
# repeats itself without end is read in one pass. A word in such a group ends at "(?![A-Za-z])",
# or "a" would swallow the start of "anda".
FIELD, FIGURE, NAME, MONTH, RANK = "\ue000", "\ue001", "\ue002", "\ue003", "\ue004"
_PLACEHOLDER = re.compile(r"(?:RM\s?)?\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}", re.IGNORECASE)
_TYPED_MONEY = re.compile(r"(?:RM|MYR|\$)\s?[-\u2212]?\d[\d,]*(?:\.\d+)?|\d[\d,]*(?:\.\d+)?\s?(?:ringgit\b|令吉|马币|馬幣)", re.IGNORECASE)


_LONGEST = 1500  # characters of one sentence; longer is a reply that went wrong
# Doubts about what an amount is. The others are only about words: they never cost a sentence by themselves.
AMOUNT_DOUBTS = frozenset({"wrong_meaning", "wrong_category", "wrong_month"})


class Wrong(Exception):
    """The sentence says something the records contradict; the text names the kind of problem."""


@dataclass(frozen=True)
class _Figure:
    facts: tuple[Fact, ...]
    negative: bool = False


# ---- Words that give the figure beside them a meaning: English, Malay, Chinese ----
#
# A row is (words, the meanings they allow). Only the words touching a figure are read, so this
# table never has to know how the rest of a sentence is written.
_ALL = frozenset({SPENT, LIMIT, LEFT, OVER, INCOME, TARGET, SAVED, TO_GO, SET_ASIDE, UP, DOWN, PLANNED, SPARE, SHORT, DAILY, BILL,
                  PAYMENT, SHARE, OTHER, COUNT})
_MORE, _LESS, _LEFT = {UP, OVER, SHORT}, {DOWN, LEFT, SPARE}, {LEFT, SPARE, TO_GO}
# Two that exclude each other: what rose did not fall, and what is over is not left.
_OPPOSITE = {UP: DOWN, DOWN: UP, OVER: LEFT, LEFT: OVER, SHORT: SPARE, SPARE: SHORT}
_TOO_MUCH = {OVER, SHORT}  # measured against a limit, a budget or the income, never against a month
_PAID = {SPENT, PLANNED, DAILY, PAYMENT, BILL, SHARE, OTHER}
_KEPT = {SAVED, SPARE, LEFT, DOWN, SET_ASIDE, SHARE}
_NOUN = r"(?:budget|limits?|cap|income|allowance|had(?:\s+bajet)?|bajet|belanjawan|pendapatan|预算|預算|限额|限額|收入|上限)"
_WHOSE = r"(?:your|the|its|their|a|that|own|overall|monthly|total|category|spending|anda|自己的|你的|每月的?|的|了)"
_DET = r"(?:your|the|its|their|a|that|own|overall|monthly|anda|自己的|你的|每月的?|的|了)"
_EXCEEDS = r"(?:over|above|past|beyond|exceed(?:s|ed|ing)?|pass(?:es|ed|ing)?|cross(?:es|ed|ing)?|br(?:oke|oken|eaks?)|melebihi|melepasi|(?<!bulan )(?<!minggu )(?<!tahun )lepas|超出|超过|超過)"
_BELOW = r"(?:under|below|within|bawah|低于|低於)"
_FILL = (r"(?:only|just|already|now|still|currently|about|around|roughly|nearly|almost|approximately|exactly|even|you|a\s+total\s+of|hanya|"
         r"cuma|baru|sudah|dah|telah|masih|kini|hampir|kira-kira|lebih\s+kurang|大约|约|大概|差不多|只有?|仅|已经?|目前|现在|了|共|总共|一共|有|[(（\"'“])")
_IS = r"(?:is|are|was|were|at|of|ialah|adalah|iaitu|sebanyak|是|为|為)"


def _marked(pattern: str) -> re.Pattern[str]:
    """In these tables \u2460 is a category or goal and \u2461 a month."""
    return re.compile(pattern.replace("\u2460", NAME).replace("\u2461", MONTH), re.IGNORECASE)


def _before(core: str, link: str = "", allowed: Iterable[str] = (), *, use: str = "") -> tuple[re.Pattern[str], frozenset[str], str]:
    joined = "|".join(filter(None, (link, _FILL)))
    return _marked(rf"(?<![A-Za-z])(?:{core})(?:\s*(?:{joined})(?![A-Za-z]))*+\s*[:：]?\s*$"), frozenset(allowed), use


_BEFORE = (
    _before(r"(?:account|akaun|账户|户口)\s*(?:balance\s+)?(?:has|have|holds|is|ada|有|余额)", "", ()),
    _before(r"rose|rise[ns]?|risen|increase[ds]?|climb(?:s|ed)?|jump(?:s|ed)?|grows?|grew|grown|(?:is|are|was|were|went|gone|goes|already|also|now|still|①|②|^|[,(])\s*up|"
            r"up\s+by|naik|meningkat|bertambah|增加|上升|上涨|涨", r"by|sebanyak|an?|of|了|的", {UP}),
    _before(r"more|extra|additional|lebih(?:\s+(?:tinggi|banyak))?|(?<![不最很太许至])多出?|高出", r"by|sebanyak|an?|of|了|的", _MORE | {TO_GO, SET_ASIDE}),
    _before(r"fell|fallen|falls?|dropped|drops?|decreased?|declined?|reduced|(?:is|are|was|were|went|gone|came|come|already|also|now|①|②|^|[,(])\s*down|"
            r"down\s+by|turun|menurun|berkurang(?:an)?|减少|下降|降", r"by|sebanyak|an?|of|了", {DOWN}),
    _before(r"less|fewer|lower|(?<!lebih )kurang|(?<![不至最很])少花?|低", r"by|sebanyak|an?|of|了", _LESS | {TO_GO, SHORT}),
    _before(r"省(?:下|了)", "了", {DOWN, LEFT, SPARE, SAVED}),
    _before(r"overspen(?:t|ds?|ding)|over\s+by|terlebih(?:\s+belanja)?|terlajak|超支|超了", rf"by|{_IS}|sebanyak", _TOO_MUCH),
    _before(r"short(?:fall)?|deficit|kekurangan|defisit|(?:not|\w+n['’]t|tidak|tak)\s+(?:enough|cukup)|赤字|不够|短缺", rf"by|{_IS}|sebanyak", _TOO_MUCH | {TO_GO}),
    _before(r"多花|lebih\s+(?:belanja|guna)", "了", _MORE),
    _before(rf"{_EXCEEDS}[^.;!?。！？；②]{{0,50}}?{_NOUN}[^.;!?。！？；②]{{0,30}}?(?:(?<![A-Za-z])by|sebanyak|共)", "", _TOO_MUCH),
    _before(rf"{_EXCEEDS}[^.;!?。！？；]{{0,70}}?(?:(?<![A-Za-z])by|sebanyak|共)", "", _MORE),
    _before(rf"{_EXCEEDS}\s*(?:(?:{_WHOSE}|①)(?![A-Za-z])\s*)*+{_NOUN}", rf"{_IS}|{_WHOSE}|①|bulanan", _TOO_MUCH | {LIMIT, INCOME}),
    _before(r"left|leaves?|leaving|remain(?:s|ing)?|balance|unspent|available|still\s+ha(?:ve|s)|masih\s+ada|baki|berbaki|tinggal|剩下?|剩余|剩餘|余额|餘額|还有|還有",
            rf"{_IS}|{_NOUN}|{_WHOSE}|①|②|with|for\s+(?:it|you)|money|amount|wang|duit|lagi|钱", _LEFT),
    _before(r"①\s+allowance", rf"{_IS}|②", {LIMIT}, use="noun"),
    _before(r"income|allowance|salary|(?:was|were|been|get|got|getting)\s+paid|earn(?:ed|s|ings?)?|received|(?:me)?n?erima|terima|pendapatan|elaun|gaji|收入|生活费|生活費|津贴|津貼",
            rf"{_IS}|②|for|in|anda|有", {INCOME}, use="noun"),
    _before(r"limits?|budget(?:ed)?|cap(?:ped)?|planned|allowed|had(?=\s+(?:bajet|anda|①|bulanan|ialah|adalah|sebanyak))|bajet|belanjawan|peruntukan|限额|限額|"
            r"预算|預算|上限", rf"{_IS}|{_DET}|①|②|on\s+spending|spend|set|for|on|it|to|month|bulanan|untuk|bagi|到|设为|设定为", {LIMIT}, use="noun"),
    # "Your Laptop goal is at RM600.00" is what is saved, "the goal is RM2,500.00" the target.
    _before(r"(?:targets?|goals?|sasaran|matlamat|目标|目標)(?!\s+(?:is|was)\s+(?:now\s+|already\s+)?at\b)", rf"{_IS}|{_WHOSE}|①|set|for|untuk", {TARGET}, use="noun"),
    _before(r"离|離|距离|距離", "", {TARGET, LIMIT}, use="noun"),
    _before(r"(?<!not )(?<!n't )(?<!n’t )spent|spending|expenses?|expenditure|paid|used|(?<!boleh )(?<!dapat )(?<!untuk )(?:ber|mem|di)?belanja(?:kan)?|"
            r"perbelanjaan|(?:meng|di)?guna(?:kan)?|支出|花了|花费|花費|花掉|开销|開銷|消费|消費|用了|用掉",
            rf"{_IS}|①|②|on|for|in|to|has|have|total(?:s|led)?|came|comes|reache[sd]|hit|anda|berjumlah|mencapai|mencecah|untuk|pada|达|到", _PAID),
    _before(r"costs?|costing", rf"{_IS}|①|②", _PAID | {TARGET}),
    # "Food is at RM353.20", "Food took RM353.20", "most of it went to Food, at RM353.20": the whole amount.
    _before(r"(?:is|are|was|were|stands?|sits?|now|already|①\s*[,，]?)\s+at|took|takes|taken|(?:came|comes|come|add(?:s|ed)?\s+up)\s+to|makes?\s+up|made\s+up|"
            r"mengambil|berjumlah", "", {SPENT, PLANNED, SHARE, SAVED, INCOME, DAILY, SET_ASIDE}),
    # "Food hit RM353.20" is what was spent, "before you hit RM300.00" the limit.
    _before(r"reache[sd]|(?<!to )hits?|mencapai|(?:men)?cecah|达到?", "", {SPENT, PLANNED, SHARE, SAVED, INCOME, DAILY, LIMIT, TARGET}),
    _before(r"(?:(?:recorded|running|overall|grand)\s+)?total|总额|合计", rf"{_IS}|②", _PAID | {INCOME, SAVED}),
    _before(r"savings|simpanan|积蓄", rf"{_IS}|{_WHOSE}|①|for|untuk|stand|have|has|reached", _KEPT),
    _before(r"(?:put|set)\s+(?:aside|away)", rf"{_IS}|up", _KEPT),
    _before(r"saved|terkumpul|(?:telah|sudah|dah|berjaya)\s+(?:me)?(?:ny|s)impan|disimpan|存了|存到|存下|已存|攒了|存款",
            rf"{_IS}|up|anda", _KEPT - {SET_ASIDE}),
    _before(r"(?:(?:['’]ve|have|has|had|already)\s+)++put", "", {SAVED, SET_ASIDE}),
    _before(r"save|saving|(?:me)?(?:ny|s)impan|(?:meng)?asingkan|存(?![了到下款])", r"up|another|sebanyak", _ALL - _MORE - {SPENT, PAYMENT, LIMIT, PLANNED}),
    _before(r"still\s+need(?:s|ed)?|masih\s+(?:perlu(?:kan)?|memerlukan)|还差|還差|还缺|還缺|还需要?|還需要?",
            r"another|to\s+(?:save|find|set\s+aside)|sebanyak|存", {TO_GO, SET_ASIDE, SHORT, OVER}),
    _before(r"needs?|require[sd]?|perlu(?:kan)?|memerlukan|需要|缺|差(?![不距额額])",
            r"another|to\s+(?:save|find|set\s+aside|reach)|sebanyak|存", {TO_GO, SET_ASIDE, SHORT, OVER, TARGET, LIMIT}),
    _before(r"jump|rise|increase|kenaikan|peningkatan|增幅|涨幅", rf"{_IS}|①|in|for", {UP}),
    _before(r"drop|fall|decrease|penurunan|降幅|跌幅", rf"{_IS}|①|in|for", {DOWN}),
    _before(r"gap|difference|beza|perbezaan(?:nya)?|jurang|差距|差额|差額", rf"{_IS}|①|in|for|between", _MORE | _LESS | {TO_GO}),
    _before(r"(?:largest|biggest|single|terbesar|最大)[^\ue001.;，,]{0,30}?(?:payment|purchase|transaction|pembayaran|transaksi|pembelian|一?[笔筆])",
            rf"{_IS}|①|for", {PAYMENT, BILL}),
    # The records hold no average payment and no smallest one.
    _before(r"(?:each|every|average|typical|cheapest|smallest|lowest|setiap|purata|termurah)\s+(?:①\s+)?(?:payment|purchase|transaction|visit|pembayaran|pembelian|transaksi)|每[次笔筆]|最便宜的?一?[次笔筆]?",
            rf"{_IS}|①|for|cost|costs", {BILL}),
    # "The biggest was RM62.30": without a category it is one payment.
    (_marked(r"^[^①]*\b(?:biggest|largest|terbesar)(?:\s+one)?\s+(?:was|is|ialah)\s+(?:only\s+)?$"), frozenset({PAYMENT, BILL}), ""),
)
# "Every month you set aside RM316.67": what a month takes, never a whole goal or a difference.
_EVERY_MONTH = re.compile(r"(?:\b(?:each|every)\s+month\b|\bsetiap\s+bulan\b|每个?月)[^.,;，。；\ue001]{0,24}$", re.IGNORECASE)
_OF_A_MONTH = frozenset({SET_ASIDE, INCOME, LIMIT, PLANNED, SPENT, BILL, OTHER, PAYMENT})
# What a difference is measured against: "RM148.20 more than in November", "RM53.20 over its limit". The one is never the other.
_THAN_A_MONTH = re.compile(r"^[^.,;:。，；：\ue001]{0,40}?(?:than|above|over|below|under|from|on|compared\s+(?:with|to)|berbanding|daripada|dari)\s+"
                           r"(?:(?:in|for|all|the|whole|of|that|bulan)\s+)*+\ue003", re.IGNORECASE)
_THAN_A_LIMIT = re.compile(rf"^[^.,;:。，；：\ue001]{{0,40}}?(?:than|above|over|past|beyond|below|under|daripada|dari)\s+(?:(?:{_WHOSE}|\ue002)(?![A-Za-z])\s*)*+{_NOUN}",
                           re.IGNORECASE)
# "The biggest jump is Food: RM205.00 in November, ...": the words before the colon are a statement, not a name for the figure.
_STATEMENT_AND_COLON = re.compile(r"(?:\b(?:is|are|was|were|does|did|has|have|passed|exceeds?|exceeded|rose|fell|went|ialah|adalah|sudah|dah|telah|lebih|kurang|melebihi|naik|turun)\b|[是超比])[^.;。；:：]*[^\s.;。；:：][^.;。；:：]*[:：]\s*$", re.IGNORECASE)
# Malay has no word for "is": "RM353.20 lebih tinggi daripada RM300.00" measures the amount itself, "RM53.20 lebih tinggi daripada had" is a difference.
_MAY_BE_MEASURED = re.compile(r"^\s*(?:(?:sudah|masih|juga|telah|dah)\s+)*+(?:(?:lebih\s+(?:tinggi|besar|banyak|mahal|rendah|kecil|sedikit|sikit|murah)|kurang)\s+(?:daripada|dari|berbanding)|di\s+bawah|me(?:lebihi|lepasi))\b", re.IGNORECASE)
# One payment, an amount for each day, or money that is over or missing has to be called that.
_ONE_PAYMENT = re.compile(r"\b(?:one|none\s+of\s+(?:them|these|those)|single|once|biggest|largest|highest|larger|bigger|payments?|purchases?|transactions?|bill|order|satu|sekali|terbesar|tunggal|bayaran|"
                          r"pembayaran|pembelian|transaksi)\b|[笔筆次]|最大", re.IGNORECASE)
_A_DAY = re.compile(r"\b(?:days?|daily|sehari|hari(?:an)?)\b|[天日]", re.IGNORECASE)
_OF_IT = rf"(?:of|daripada)\s+(?:(?:{_WHOSE}|②(?:['’]s)?|this)(?![A-Za-z])\s*)*+(?:it|{_NOUN}|target|goal|money|total|wang)"
_STATE = rf"^\s*(?:(?:is|are|was|were|has|have|been|still|already|now|so\s+far|all|also|only|masih|sudah|telah|dah|lagi|已经?|还|還|{_OF_IT})(?![A-Za-z])\s*)*+"


def _after(words: str, allowed: Iterable[str], *, start: str = _STATE, use: str = "") -> tuple[re.Pattern[str], frozenset[str], str]:
    return _marked(rf"{start}(?:{words})"), frozenset(allowed), use


_PLAIN = r"^\s*(?:(?:still|already|also|so\s+far)\s+)*+"
_YOU = r"^\s*(?:that\s+|(?:is|was)\s+(?:what|how\s+much)\s+)?you(?:['’](?:ve|d)|\s+have|\s+had)?\s+(?:already\s+|also\s+)?"
# "difference": the word names a difference ("you spent RM148.20 more"); "noun": it names the
# figure itself ("the RM300.00 limit"). Both settle it, whatever stands before the figure.
# "weak": it only says that money was spent or saved, so a noun before the figure counts first.
_IS_THE = r"^\s*(?:is|are|was|were|ialah|adalah|是)\s+(?:(?:your|the|its|a|this|that|whole|full|total|monthly|own)\s+)*+"
_AFTER = (
    _after(r"what(?:['’]s|\s+(?:is|you(?:['’]ve|\s+have)?|remains))?\s+(?:still\s+|got\s+)*+(?:left|remaining|unspent)\b", _LEFT, use="noun"),
    _after(r"(?:limit|budget|cap)\b(?!\s*['’]|\s+(?:left|surplus|overrun|shortfall|gap|remain|excess|deficit))", {LIMIT}, start=_IS_THE, use="noun"),
    _after(r"(?:left(?!\s+(?:your|the)\b)|remain(?:s|ing)?|unspent|(?:not|(?:is|are|was|has)n['’]t)\s+(?:yet\s+)?(?:been\s+)?(?:spent|used)|baki|berbaki|tinggal|"
           r"belum\s+(?:di)?(?:belanja|guna)(?:kan)?)\b|没花|未花|剩|的?余额", _LEFT),
    _after(r"to\s+go\b", {TO_GO, LEFT}),
    _after(r"(?:short(?:fall)?|missing|away)\b|不够|不足|的?缺口", {TO_GO, SHORT, OVER}),
    _after(r"(?:over(?!\s+(?:\ue001|\d|②|the\s+(?:month|period|year|week|last|past|same|course|whole|next)|this\b|these\b|time\b|all\b|several|many|"
           r"a\s+(?:few|couple|month|week|year)))|above|past|beyond|in\s+excess|in\s+the\s+(?:red|hole)|too\s+much|terlebih|overspent|melebihi|melepasi|di\s+atas)\b", _MORE,
           start=_PLAIN, use="difference"),
    _after(rf"ahead\s+of\s+(?:(?:{_WHOSE}|recorded)\s+)*+{_NOUN}\b", _TOO_MUCH, start=_PLAIN, use="difference"),
    _after(r"(?:more|higher|extra|greater|up|lebih(?!\s+kurang)(?:\s+(?:tinggi|banyak))?)\s+(?:\w+\s+){0,2}?(?:than|compared|versus|berbanding|daripada|from)\b",
           _MORE, start=_PLAIN, use="difference"),
    _after(r"(?:more(?!\s+or\s+less)|higher|extra|additional|up(?!\s+(?:to|until|till)\b)|lebih(?!\s+kurang)|tambahan)\b",
           _MORE | _LEFT | {SET_ASIDE}, start=_PLAIN, use="difference"),
    _after(r"(?:less|lower|fewer|cheaper|under(?!\s+①)|below|down(?!\s+to\b)|kurang|di\s+bawah)\b", _LESS, start=_PLAIN, use="difference"),
    _after(r"(?:needed\s+|required\s+)?(?:(?:a|per|each|every)\s+month|monthly(?!\s+(?:budget|limit))|sebulan|setiap\s+bulan)\b|每个?月|/\s*month",
           _OF_A_MONTH, start=_PLAIN, use="difference"),
    _after(rf"(?:(?:monthly|overall|total|category|spending|own|①)\s+)*+(?:limit|budget|cap|had(?!\s+(?:to|been|come|gone|not|never|already|no|a|the)\b)|bajet)\b(?!\s+(?:left|surplus|overrun|shortfall|gap|"
           r"remain|excess|deficit))|的?(?:总|每月|①)?(?:限额|限額|预算|預算|上限)(?![还还剩超])", {LIMIT}, start=r"^\s*", use="noun"),
    _after(r"(?:①\s+)?(?:payment|purchase|transaction|order|bill)\b", {PAYMENT, BILL}, start=r"^\s*", use="noun"),
    # "the RM300.00 you planned for it", "the RM353.20 you spent"
    _after(r"(?:planned|allowed|budgeted|set(?:\s+aside)?|put\s+aside|gave)\b", {LIMIT, TARGET, SAVED, SET_ASIDE}, start=_YOU, use="noun"),
    _after(r"(?:spent|paid|used)\b", _PAID | {UP}, start=_YOU, use="noun"),
    _after(r"(?:saved|put\s+(?:aside|away)|set\s+aside|disimpan|terkumpul)\b|存了|的?存款", _KEPT, use="weak"),
    _after(r"(?:spent|gone|used|paid|dibelanja(?:kan)?|digunakan|habis)\b|的?(?:支出|开销|消费|花费)", _PAID, use="weak"),
    _after(r"went\s+(?:out|to|on|into|towards?)\b", _PAID | {UP}, use="weak"),
)

# The worst mix-up for a student: an amount that is over read as money that is left, or the other way round. The words
# need not touch the amount: "There is RM152.00 you can still use".
_STILL_THERE = re.compile(r"\b(?:left|leftover|remain\w*|still\s+(?:have|has|got|use|spend|free|available|there)(?!\s+to\b)|can\s+(?:still\s+)?(?:spend|use)|free|available|unspent|"
                          r"unused|spare|(?<!no\s)(?:room|space)|baki|berbaki|tinggal|masih\s+(?:ada|boleh)|boleh\s+(?:guna|belanja)|lagi)\b|剩|[还還](?:有|可以|能)|[余餘][额額]|可用|[没沒]用", re.IGNORECASE)
_TOO_FAR = re.compile(r"\b(?:over\w*|above|past|beyond|exce\w+|more|higher|too|short\w*|pass\w*|cross\w*|brok?e\w*|extra|red|lebih\w*|melebihi|melepasi|terlebih|terlajak|"
                      r"kekurangan|defisit|need\w*|perlu\w*|cut|less|back|under|below|within|difference|gap|wrong\s+side|better\s+off|then\s+some|ahead\s+of|on\s+top\s+of|behind|ketinggalan|minus|negati(?:ve|f)|(?:not|\w+n['’]t|tidak|tak)\s+(?:enough|cukup)|\w*beza\w*|jurang|kurang|atas|lepas|lari)\b|超|多|不[够夠足]|短缺|[过過]|亏|虧|少|差|缺|[负負]", re.IGNORECASE)
# "Savings to cover the RM215.81", "the remaining RM215.81 came from other money": what is over or missing, and who may have paid
# for it. Only the income did not.
_COVERS = re.compile(r"(?:(?<![A-Za-z])(?:cover(?:s|ed|ing)?|absorb(?:s|ed|ing)?|cushion(?:s|ed|ing)?|bridg(?:es?|ed|ing)|clos(?:es?|ed|ing)|fill(?:s|ed|ing)?|(?:pay(?:s|ing)?|paid|ma(?:kes?|de|king)\s+up)\s+for|"
                     r"(?:take[sn]?|took)\s+care\s+of|help(?:s|ed)?\s+(?:\w+\s+)?with|(?:use[ds]?|using|dip(?:s|ped|ping)?|took|taking|guna(?:kan)?|pakai)\s+(?:\w+\s+){1,3}(?:for|untuk)|(?:men)?(?:t?ampung|t?utup)|datangnya)|[补補垫墊]|(?:[用拿靠由]|存款|积蓄|積蓄)[^。；，,\ue001]{0,8}?付)"
                     r"(?:\s*(?:up|the|that|this|those|your|an?|extra|other|last|remaining|whole|full|kekurangan|lebihan|baki|上|回|了|这|這|那|笔|筆|多出的?|剩下的?)(?![A-Za-z]))*+\s*$", re.IGNORECASE)
_IS_COVERED = re.compile(r"^(?P<between>[^.;:!?。；：！？\ue001]{0,45}?)(?:\b(?:(?:come|came|comes|coming)\s+(?:from|out\s+of)|(?:covered|paid|met|funded|absorbed)(?:\s+for)?\s+(?:by|from|with|out\s+of|using)|"
                         r"(?:(?:did|does|do|could)(?:n['’]t|\s+not)|can(?:['’]t|\s?not))\s+(?:cover|pay\s+for|reach|match|explain)|datang(?:nya)?\s+dari(?:pada)?|di(?:bayar|tampung|tanggung|tutup|ambil)\s+(?:oleh|dengan|guna|dari(?:pada)?)|(?:with\s+no|without|tanpa|tiada)\s+(?:\w+\s+){0,2}?(?:income|allowance|pendapatan|elaun))\b|"
                         r"来自|來自|靠(?!近)|[用由从從拿](?![来來于於在作做去])[^。；，,\ue001]{0,12}?(?:[付补補垫墊拿出]|[来來]的)|[没沒]有?[^。；，,\ue001]{0,6}?(?:收入|津贴|津貼))[^.,;:!?。，；：！？]*", re.IGNORECASE)
_THE_REST = re.compile(r"(?:\bremaining|\bbaki|剩下的?|剩[余餘]的?)\s*$", re.IGNORECASE)
_AN_INCOME = re.compile(r"\b(?:incomes?|allowance|salary|wages?|(?:your|the|monthly)\s+pay(?!\s+for)|paychecks?|pendapatan|elaun|gaji|upah)\b|收入|津贴|津貼|生活费|生活費|工资|工資|薪水", re.IGNORECASE)
_BUT_NOT = re.compile(r"\b(?:not|never|no|without|outside|besides|beyond|other\s+than|tidak|tak|bukan|luar|selain)\b|n['’]t\b|[不没沒]|以外|除了", re.IGNORECASE)
# Two sides and their difference: "you earned RM50.00 more than you spent", "the Food limit is RM53.20 lower than what you spent",
# "收入比支出多RM50.00". Every difference has a larger and a smaller side; the order of the words tells which of them a sentence
# calls the larger one, whichever it names first.
_SIDES = {SPARE: ("income", "spending"), SHORT: ("spending", "income"), LEFT: ("limit", "spending"), OVER: ("spending", "limit"), TO_GO: ("target", "saved"), UP: ("now", "before"), DOWN: ("before", "now")}
_STANDS_FOR = {INCOME: "income", LIMIT: "limit", TARGET: "target", SAVED: "saved"}
_A_GOAL = r"(?!\s*(?:limits?|budgets?|caps?|plans?|targets?|goals?|限额|限額|预算|預算|上限|目标|目標))"
_COMPARES = re.compile(
    r"(?P<income>\b(?:incomes?|allowance|salary|wages?|earn(?:s|ed|ings?)?|(?:bring(?:s|ing)?|brought|t(?:akes?|aking|ook))\s+(?:in|home)|receive[sd]?|got|made|c(?:ame|omes?|oming)\s+in|pendapatan|elaun|gaji|dapat|terima|masuk)\b|收入|津贴|津貼|生活费|生活費|[赚賺]|[进進][来來])|"
    rf"(?P<spending>(?:\b(?:spend(?:s|ing)?|spent|expenses?|expenditure|(?:went|goes|gone|going|paid|pay)\s+out|(?:per|ber)?belanja(?:an|kan)?|keluar)\b|支出|开销|開銷|花费?|花費|出去){_A_GOAL})|"
    rf"(?P<saved>(?:\b(?:sav(?:ed|ings?)|(?:put|set)\s+aside|simpanan|terkumpul)\b|存款|积蓄|積蓄|存了|已存){_A_GOAL})|"
    r"(?P<limit>\b(?:budget(?:ed)?|limits?|cap|plan(?:ned)?|bajet|belanjawan)\b|(?:(?<=dari )|(?<=daripada )|(?<=melebihi )|(?<=melepasi )|(?<=bawah )|(?<=atas ))had\b|\bhad(?=\s+(?:\ue002|bajet|anda|bulanan|belanja))|预算|預算|限额|限額|上限|计划|計劃)|"
    r"(?P<target>\b(?:goals?|targets?|sasaran|matlamat)\b|目标|目標)|"
    r"(?P<name>\ue002(?!(?:['’]s|的)?\s*(?:(?:monthly|own|savings?|spending)\s+)?(?:limits?|budget|cap|targets?|goals?|spending|savings?|限额|限額|预算|預算|上限|目标|目標|支出|花|存款)))|"
    r"(?P<more_than>\b(?:above|over(?!\s+(?:the\s+(?:month|period|year|week|last|past|same|course|whole|next)|this|these|time|all)\b)|(?<!the )past|beyond|ahead\s+of|exceed(?:s|ed|ing)?|beat(?:s|en)?|top(?:s|ped)|pass(?:es|ed)|"
    r"out(?:ran|runs|pace[sd]?|weigh(?:s|ed)?|strip(?:s|ped)?)|melebihi|melepasi|(?:di\s+)?atas)\b|超[过過出]|[高多大][于於])|"
    r"(?P<less_than>\b(?:below|under|inside|within|behind|short\s+of|miss(?:es|ed)?|trail(?:s|ed)?|(?:di\s+)?bawah)\b|[低少小][于於]|不[够夠])|"
    r"(?P<more>\b(?:more|higher|greater|bigger|larger|terlebih|terlajak|lebih(?!\s+(?:kurang|rendah|sedikit|kecil|murah)\b))\b|[多高])|(?P<less>\b(?:less|lower|smaller|cheaper|(?<!lebih )kurang|rendah|sedikit|murah)\b|[少低])|"
    r"(?P<than>\b(?:than|daripada|dari|berbanding|compared\s+(?:with|to))\b|比(?![较較]))|(?P<token>[\ue001\ue003])", re.IGNORECASE)
_SIGNS = {"more_than": "+=", "less_than": "-=", "more": "+", "less": "-", "than": "="}
# a is the larger side, b the smaller one and x anything else; "=" stands before what something is compared with, in Chinese before the sign.
_LARGER = re.compile(r"(?P<way>[+-])[abx]*=(?P<than>[ab])|=(?P<zh_than>[ab])[abx]*?(?P<zh_way>[+-])")
# Words touching a difference that settle its direction alone: "RM50.00 left", "RM50.00 over", "rose by RM50.00". "Down" beside what
# is left of the income does not, and neither does "an extra RM50.00" beside what is missing.
_PLAINLY = {LEFT: _LEFT, SPARE: _LEFT, OVER: _MORE | {TO_GO, LIMIT, INCOME}, SHORT: _MORE | {TO_GO, LIMIT, INCOME}, UP: _MORE | {TO_GO, SET_ASIDE}, DOWN: _LESS | {TO_GO, SHORT}}
_NOT_SO = re.compile(r"\b(?:not|never|no\s+longer|tidak|tak|bukan)\b|n['’]t\b|[没沒]|不(?![够夠])", re.IGNORECASE)
_WENT_TOO_FAR = re.compile(r"\b(?:too\s+(?:far|much)|oversp\w+|overshot|overbudget|terlebih|terlajak)\b|超支|超[标標]", re.IGNORECASE)

# "You kept RM81.00 more in your pocket": what was kept grew, so the spending fell.
_KEEPS = re.compile(r"\b(?:kept|keep(?:s|ing)?|sav(?:ed|es?|ing)|pocket(?:ed)?|jimat|simpan)\b[^.;,\ue001]{0,20}$|[省存留][了下]?$", re.IGNORECASE)
# "You have collected all of the RM2,500.00": the whole target, said of a goal that is not reached.
_ALL_OF = re.compile(r"\b(?:all|whole|entire|full|fully|semua|seluruh|penuh)\b[^.;,\ue001]{0,14}$|(?:全部|整整|全数)的?$", re.IGNORECASE)

# ---- Who and when a figure belongs to ----
_BREAK = re.compile(r"[,;:()\[\]，；：（）、。—–]|\s-\s|\b(?:while|but|whereas|although|though|manakala|tetapi|tapi|and|dan|so|because|jadi|sebab|kerana)\b|而|但|所以|因为",
                    re.IGNORECASE)
_LISTED = re.compile(r"\s*(?:,|、|，)?\s*(?:and|&|dan|serta|和|及|与|與)?\s*", re.IGNORECASE)
# "Food, at RM353.20", "Food is the main reason, up RM148.20", "Food, which rose by RM148.20".
_IN_ORDER = re.compile(r"\ue002\s*(?:and|&|dan|和)\s*\ue002(?!\s*(?:,|and|dan|和|、)\s*\ue002)[^.;:。；：\ue001\ue002]{1,40}\ue001\s*(?:and|&|dan|和)\s*\ue001"
                       r"(?!\s*(?:for|on|untuk|bagi)\s)", re.IGNORECASE)
_CARRIED = re.compile(r"^\W*(?:(?:which|that|it|its|yang|ia|它)\b.*|(?:(?:at|with|about|around|only|just|up|down|by|now|already|and|dan|taking|costing|"
                      r"totall?ing|iaitu|sebanyak|ialah|naik|turun|共|大约|约|达|占|为|是|仅|只|了|花了|增加|减少|多|少|和|及|与|目前|已经)(?![A-Za-z])\s*)*+)$",
                      re.IGNORECASE)
_TOUCHING = re.compile(r"\s*(?:['’]s|的)?\s*[(（:：]?\s*(?:(?:was|is|were|are|at|total|spending|figure|came|to|of|ialah|sebanyak|perbelanjaan|是|为|為|花了|支出|"
                       rf"{_FILL})(?![A-Za-z])\s*)*+", re.IGNORECASE)
_COMPARED = re.compile(r"(?:\b(?:than|with|to|against|versus|vs\.?|from|since|like|unlike|as|ahead\s+of|behind|berbanding|daripada|dari|sejak)\b|比起?|和|跟|与|與|较|對比|对比)"
                       r"\s*(?:(?:in|for|on|all|the|whole|of|that|what|your|bulan|seluruh|sepanjang|整个?|全|\d+|\ue001)(?![A-Za-z])\s*)*+$", re.IGNORECASE)
_COMPARED_NAME = re.compile(r"(?:\b(?:than|(?:compared|relative|next|similar|close)\s+(?:with|to)|versus|vs\.?|unlike|like|as\s+\w+\s+as|ahead\s+of|behind|"
                            r"berbanding|daripada)\b|比起?|跟|较|對比|对比|不像)\s*(?:(?:the|your|on|for|in)\s+)*+$", re.IGNORECASE)
# "For Food, you spent RM353.20": it opens the statement, so "you" does not end it.
_TOPIC = re.compile(r"(?:^|[,;:.，；：。]\s*)(?:(?:for|on|in|under|untuk|bagi|pada)\s+(?:your\s+|the\s+)?|(?:对于|在)\s*)$", re.IGNORECASE)
_OBJECT_YOU = re.compile(r"\b(?:cost|costs|costing|took|takes|set|sets|give|gives|gave|put|puts|push|pushes|pushed|leave|leaves|left|bring|brings|brought)\s+you\b",
                         re.IGNORECASE)
_EVERYTHING = re.compile(r"\b(?:you|we|your\s+(?:total|overall|whole|budget|income|spending)|overall|in\s+total|altogether|the\s+(?:total|rest|whole)|"
                         r"everything|total\s+spending|anda|jumlah|keseluruhan|semua)\b|你|您|总|總|全部|一共", re.IGNORECASE)
_GIVEN_TO = re.compile(
    r"^\s*(?:worth\s+of\s+|of\s+|(?:more|extra|additional|fewer|less)\s+|[笔筆次]\s*)?\ue002|"
    r"^\s*(?:of\s+(?:it|that|this|them)\s+)?(?:is|was|were)\s+(?:all\s+)?(?:spent\s+)?(?:(?:on|for)\s+)?\ue002(?!\s*['’])|"
    r"^\s*(?:(?!(?:than|compared|versus|vs|from|like|and|but|or|dan|tetapi|atau|which|that|while|could|can|should|may|might|would|boleh|mostly|mainly|"
    r"largely|partly|especially|including|due|thanks|because|since|if|so)\b)[\w'’-]+\s+|\ue003\s*){0,4}?"
    r"(?:on|for|in|to|into|under|towards?|untuk|bagi|pada|dalam|ke)\s+(?:(?:your|the|category|kategori|tabung|matlamat|goal)\s+)*+\ue002|"
    r"^\s*(?:是|都)?(?:用于|用於|用在|花在|在)\s*\ue002", re.IGNORECASE)
_TOTAL_BEFORE = re.compile(r"(?:\b(?:total|overall|entire|whole)\s+(?:recorded\s+)?(?:spending|expenses?|expenditure|month(?:\s+(?:has\s+)?costs?)?)|\beverything\s+you(?:['’]ve|\s+have)?\s+spent|"
                           r"\ball\s+(?:of\s+)?your\s+spending|\bjumlah\s+(?:perbelanjaan|belanja)|\b(?:perbelanjaan|belanja)\s+keseluruhan|总支出|总花费|总共花|一共花)"
                           rf"(?:\s*(?:{_IS}|\ue003|anda|for|in|{_FILL})(?![A-Za-z]))*+\s*$", re.IGNORECASE)
_TOTAL_AFTER = re.compile(r"^\s*(?:is|was|makes?\s+up)\s+(?:the\s+|your\s+)?(?:entire|whole|total|full|overall)\b", re.IGNORECASE)
_IN_TOTAL = re.compile(r"^\s*(?:in\s+total|altogether|in\s+all|kesemuanya|secara\s+keseluruhan)\b", re.IGNORECASE)
_PART_OF = re.compile(r"^\s*(?:out\s+of|of|daripada|dari)\s+(?:(?:a|the|your|its|that|target|sasaran|bajet|had|total|jumlah)\s+)*+\ue001", re.IGNORECASE)
# "28% of your spending" is a share, never how much something rose.
_SHARE_OF = re.compile(r"\ue001\s*(?:(?:is|was)\s+)?(?:of|daripada|dari)\b", re.IGNORECASE)
_AGAINST = re.compile(r"^\s*(?:against|versus|vs\.?|berbanding)\s+(?:(?:a|the|your|its|limit|budget|target|had|bajet|of)\s+)*+\ue001", re.IGNORECASE)
_FROM_TO = re.compile(r"(?:\bfrom|\bdaripada|\bdari|从|從)\s*(?P<from>\ue001)[^.;。；\ue001]{0,40}?(?:\bto|\bkepada|\bke|到|至)\s*(?:only\s+|just\s+|about\s+)?\ue001",
                      re.IGNORECASE)
_BASE = re.compile(r"(?:\bout\s+of(?:\s+(?:a|the|your|its))?|\b(?:remains?|left|rest|part)\s+of|\bof\s+(?:the|your|its|that|those)(?:\s+(?:total|extra|whole))?|\bdaripada|占)\s*$", re.IGNORECASE)
_IN_MONTH = re.compile(r"^\s*[(（]?\s*(?:(?:payments?|times|purchases|transactions|kali|笔|筆|次)\s*)?(?:(?:was|were|is|are|has|have|been|already|spent|gone|recorded|used|in\s+total|altogether)\s+)*+"
                       r"(?:(?:on|for|untuk)\s+\ue002\s*)?(?:(?:in|for|during|on|by|at|as\s+of|until|till|up\s+to|pada|dalam|untuk|hingga|sehingga|setakat|sepanjang)\s+)?"
                       r"(?:(?:the|all|whole|month|of|bulan|end|early|mid|late)\s+)*+\ue003", re.IGNORECASE)
_EARLIER = re.compile(r"\b(?:before|previous(?:ly)?|earlier|prior|last|then|used\s+to|from|against|versus|vs|compared|instead\s+of|sebelum(?:nya)?|dahulu|dulu|"
                      r"lepas|lalu|berbanding|daripada|dari)\b|之前|以前|原来|原來|当时|从|從|比", re.IGNORECASE)

_MONTH_NUMBERS = {name: number for number, names in enumerate((
    "january jan januari", "february feb februari", "march mar mac", "april apr", "may mei", "june jun", "july jul julai", "august aug ogos",
    "september sep sept", "october oct oktober okt", "november nov", "december dec disember dis"), 1) for name in names.split()}
# "may", "march" and "mac" are ordinary words unless they are written like a month.
_MONTH_WORD = (r"(?:january|januari|february|februari|april|june|july|julai|august|ogos|september|october|oktober|november|december|disember|"
               r"(?-i:March|Mac|May|Mei|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Okt|Nov|Dec|Dis))")
_DATE = (r"(?P<iso>20\d\d-\d\d-\d\d)|(?:(?P<zh_year>20\d\d)年)?(?P<zh_month>1[0-2]|0?[1-9])月(?P<zh_day>\d{1,2})(?!\d)[日号號]?|"
         rf"(?P<day>\d{{1,2}})(?:st|nd|rd|th)?\s+(?:of\s+)?(?P<day_month>{_MONTH_WORD})\b\.?(?:,?\s+(?P<day_year>20\d\d))?|"
         rf"\b(?P<month_day>{_MONTH_WORD})\s+(?P<the_day>\d{{1,2}})(?:st|nd|rd|th)?(?![\d,.]*\d)(?:,?\s+(?P<md_year>20\d\d))?|"
         r"(?P<slash_day>\d{1,2})/(?P<slash_month>\d{1,2})/(?P<slash_year>20\d\d)")
_THIS_MONTH = r"this\s+month|so\s+far|currently|right\s+now|now|today|bulan\s+ini?|bulan\s+ni|setakat\s+ini|kini|sekarang|这个月|這個月|本月|到?目前(?:为止)?|现在"
_LAST_MONTH = r"last\s+month|bulan\s+(?:lepas|lalu)|上个月|上個月|上月"
_MONTH_BEFORE = r"(?:the\s+)?(?:previous|prior|preceding)\s+month|the\s+month\s+before|a\s+month\s+earlier|bulan\s+sebelum(?:nya|\s+i(?:ni|tu))|前一个月"
_BUILT_IN_WORDS = {"Food": "makanan|makan|餐饮|餐飲|食物|饮食|飲食", "Transport": "pengangkutan|交通", "Rent": "sewa|房租|租金",
                   "Entertainment": "hiburan|娱乐|娛樂", "Education": "pendidikan|教育", "Others": "lain-lain|其他"}

# ---- Figures the AI types itself ----
_ABOUT = re.compile(r"(?:\b(?:about|around|roughly|approximately|nearly|almost|close\s+to|over|more\s+than|just\s+(?:over|under)|kira-kira|hampir|lebih\s+kurang|"
                    r"lebih|dalam)|大约|约|大概|差不多|将近|近|超过)\s*$", re.IGNORECASE)
_PER = r"(?:(?:a|per|each|every)\s+(?:day|week|month|fortnight)\b|/\s*(?:day|week|month)|sehari|seminggu|sebulan|setiap\s+(?:hari|minggu|bulan))"
_AND_MORE = r"(?:\s*(?:-|–|to|or|atau|hingga|到|至|或)\s*\d+)?"
_OFTEN = re.compile(rf"^{_AND_MORE}\s*(?:times?|days?|meals?|nights?|trips?|hours?|minutes?|items?|kali|hari|jam|次|天)\s*(?:{_PER})", re.IGNORECASE)
_PER_TIME = re.compile(rf"^\s*{_PER}", re.IGNORECASE)
# "13 payments", "6 more Food payments": a count of records, whatever they are called.
_RECORDS = re.compile(r"^\s*(?:(?P<more>more|extra|additional|fewer|less)\s+)?(?:(?!(?:categor|goal|month|day|week|of|in|and|or|to|for|on|at|is|are|was|were|had|have|has)\w*\b)"
                      r"[\w&'’-]+\s+){0,3}?(?:payments?|purchases?|transactions?|expenses|orders?|receipts?|times|pembayaran|bayaran|transaksi|pembelian|kali|笔|筆|次)",
                      re.IGNORECASE)
_A_FEW_THINGS = re.compile(r"\s*(?:[a-z-]+\s+){0,2}?[a-z]+s\b|\s*[个個次天顿頓餐种種件]|\s*(?:hari|kali|bahagian|cara|perkara)\b", re.IGNORECASE)
_PAST = re.compile(r"\b(?:spent|paid|bought|cost|recorded|was|were|made|had|telah|sudah|dah)\b|了", re.IGNORECASE)
# What a number may not count freely: "3 good reasons" is talk, "19 months" is a figure.
_UNIT = re.compile(r"^\s*(?:more\s+|full\s+|other\s+)?(?:payments?|purchases?|transactions?|times|categor\w+|goals?|months?|weeks?|days?|years?|percent|ringgit|sen|"
                   r"bulan|minggu|hari|tahun|kali|kategori)\b|^\s*(?:[个個]?月|[天周週年次笔筆%])|^\s*[个個]?(?:类|類)", re.IGNORECASE)
# "you made more Transport payments: 4 this month versus 2 before"
_BARE_COUNT = re.compile(r"^\s*(?:$|[,.;:!?)，。；）]|(?:this|last|in|before|then|now|so\s+far|versus|vs\.?|against|compared|instead|back|earlier|bulan|berbanding|kali)\b)", re.IGNORECASE)
_OF_PAYMENTS = re.compile(r"\b(?:payments?|purchases?|transactions?|times|pembayaran|bayaran|transaksi|kali)\b|付款|[笔筆次]", re.IGNORECASE)
_TIME = re.compile(rf"^{_AND_MORE}\s*-?\s*(?:days?|weeks?|hours?|minutes?|hari|minggu|jam|minit|天|周|小时|分钟)", re.IGNORECASE)
_KNOWN_RULE = re.compile(r"50\s*/\s*30\s*/\s*20")
_CLAIMS_RECORD = re.compile(r"\b(?:your|recorded|spent|paid|costs?|saved|earned|telah|sudah|dah|rekod)\b|花了|已经|记录|你的", re.IGNORECASE)
_SUGGESTS = re.compile(r"\b(?:could|can|might|may|should|try|consider|aim|boleh|cuba|elok|sebaiknya)\b|可以|试|建议|考虑|不妨|每|"
                       r"^\W*(?:set|keep|plan|pick|check|cook|use|make|put|review|pause|skip|limit|avoid|choose|start|track|spread|wait|look|move|give|add|cut|"
                       r"reduce|write|buy|bring|prepare|save|transfer|simpan|asingkan|ketepikan|tetapkan|semak|rancang|kurangkan|pilih|bawa|cari|masak)\b", re.IGNORECASE)

# ---- Claims that need no figure ----
_MAYBE = re.compile(r"\b(?:if|when|unless|once|until|before\s+it|could|would|might|may|should|try|avoid|stay|keep|to\s+(?:stay|keep|get|bring)|not|never|no|isn['’]t|"
                    r"didn['’]t|hasn['’]t|jika|kalau|apabila|supaya|boleh|cuba|tidak|tak|belum|bukan)\b|如果|要是|当|没|不|未|可以|试", re.IGNORECASE)
_WENT_UP = r"rose|risen|increased|(?:went|gone|gotten)\s+up|jumped|climbed|grew|grown|naik|meningkat|bertambah|增加|上升|上涨|涨|多了|更多|更高"
_WENT_DOWN = r"fell|fallen|dropped|decreased|declined|(?:went|gone|come|came)\s+down|shrank|turun|menurun|berkurang|减少|下降|少了|更少|更低|降"
_WAS_UP = r"higher|up|more(?:\s+expensive)?|bigger|larger|greater|lebih\s+(?:tinggi|banyak|mahal|besar)"
_WAS_DOWN = r"lower|down|less(?:\s+expensive)?|fewer|cheaper|smaller|lebih\s+(?:rendah|sedikit|murah|kecil)|kurang"
# "Your Food payments were smaller": each of them, not how many there were.
_OF_ONE = re.compile(r"\b(?:bigger|larger|smaller|cheaper|expensive|besar|kecil|mahal|murah)\b", re.IGNORECASE)
_THAN_MONTH = r"\s+(?:(?:\w+|\ue003)\s+){0,3}?(?:than|from|on|compared\s+(?:with|to)|versus|vs|since|berbanding|daripada)\s+(?:(?:in|for|all|the|whole|of|bulan)\s+)*+\ue003"
_WHAT = r"(?P<what>\s*(?:payments?|purchases?|transactions?|pembayaran|的?(?:笔数|次数)))?"
_MOVED = re.compile(
    rf"(?:(?P<name>\ue002)|(?P<all>\b(?:your|the|total|overall)\s+(?:(?:total|overall)\s+)?(?:spending|expenses)|\bperbelanjaan\s+anda|总?支出)){_WHAT}"
    r"\s*(?:(?:spending|costs?|has|have|had|is|was|are|were|also|already|actually|even|clearly|still|been|anda|juga|sudah|telah|dah|masih|pun|的?支出|也|就|都|已经?|"
    r"比\ue003|比较|明显)(?![A-Za-z])\s*)*+"
    rf"(?:(?P<up>{_WENT_UP})|(?P<down>{_WENT_DOWN})|(?P<was_up>{_WAS_UP}){_THAN_MONTH}|(?P<was_down>{_WAS_DOWN}){_THAN_MONTH})", re.IGNORECASE)
_YOU_SPENT = re.compile(
    r"\byou(?:['’](?:ve|re))?\s+(?:(?:have|are|also|already|actually)\s+)*+(?:spent|spending|paid|paying)\s+(?:(?P<more>more)|(?P<less>less))\s+(?:money\s+)?"
    r"(?:(?:on|for)\s+(?P<name>\ue002)\s+)?(?:than|compared\s+(?:with|to))\s+(?:(?:in|for|all|the|whole|of)\s+)*+\ue003|"
    r"\banda\s+(?:(?:telah|sudah|dah)\s+)?(?:ber)?belanja\s+(?:(?P<ms_more>lebih\s+(?:banyak|tinggi))|(?P<ms_less>kurang|lebih\s+(?:sedikit|rendah)))\s+(?:berbanding|daripada)\s+\ue003|"
    r"花(?:得|的)?比\ue003\s*(?:(?P<zh_more>多)|(?P<zh_less>少))", re.IGNORECASE)
_MONTHS_COMPARED = re.compile(
    rf"(?P<first>\ue003)\s+(?:(?:is|was|has\s+been|looks|came\s+in|costs?|you|already|also|even|much|slightly|a\s+(?:lot|bit|little)|\ue001|anda|ialah|sudah)\s+)*+"
    rf"(?:(?P<up>{_WAS_UP}|pricier|heavier)|(?P<down>{_WAS_DOWN}|lighter))\b[^.;,\ue001]{{0,16}}?\b(?:than|berbanding|daripada)\s+(?:(?:in|all|of|the|bulan)\s+)*+\ue003|"
    r"(?P<zh_first>\ue003)比\ue003\s*(?:(?P<zh_up>多|高|贵)|(?P<zh_down>少|低|便宜))|"
    r"(?P<ms_first>\ue003)\s+(?:lebih\s+(?:(?P<ms_up>tinggi|banyak|mahal)|(?P<ms_down>rendah|sedikit|murah)))\b", re.IGNORECASE)
_BIG = r"(?:biggest|largest|highest|top|number\s+one|terbesar|paling\s+(?:besar|tinggi|banyak)|最大|最高|最多)"
_COST = r"(?:cost|category|expense|spending(?:\s+category)?|spend|kos|kategori|perbelanjaan)"
_LARGEST = re.compile(
    rf"\ue002\s*(?:(?:is|was|are|remains?|still|also|by\s+far|clearly|ialah|adalah|merupakan|masih|juga|spending|是|仍然?是?|也)(?![A-Za-z])\s*)++(?:(?:your|the|anda|你的?)\s*)?"
    rf"(?:single\s+)?(?:{_BIG}\s*(?:recorded\s+|single\s+|的\s*)?(?:{_COST}\b|支出|开销|类别|類別|一项)|{_COST}\s+{_BIG})|"
    rf"(?:\b{_BIG}\s+(?:recorded\s+|single\s+)?{_COST}|\b{_COST}\s+{_BIG}|最大的?(?:支出|开销|类别|類別))\s*(?:(?:you\s+have|this\s+month|so\s+far|anda|\ue003|of\s+all)(?![A-Za-z])\s*)*+"
    r"(?:(?:is|was|ialah|adalah|:|：|是)\s*)++\ue002", re.IGNORECASE)
# "Nothing cost you more than Food": it is the largest.
_NOTHING_ABOVE = re.compile(r"\b(?:nothing|no\s+(?:other\s+)?(?:category|expense|cost)|tiada(?:\s+(?:kategori|apa-apa))?|tak\s+ada)\b[^.;,\ue002]{0,40}?\b(?:more|bigger|higher|larger|lebih)\b[^.;,\ue002]{0,24}?"
                            r"\b(?:than|daripada|dari)\s+(?:(?:your|on|for)\s+)*+\ue002|没有[^。；，\ue002]{0,8}?比\ue002[^。；，]{0,6}?[多高大贵貴]", re.IGNORECASE)
# "After Food, Rent is your biggest cost": the very largest is another one.
_NOT_THE_FIRST = re.compile(r"\b(?:one\s+of|among|second|next|after|besides|apart\s+from|other\s+than|except|excluding|outside|salah\s+satu|antara|kedua|selain|selepas)\b|之一|第二|其次|除了|除去|之外|以外", re.IGNORECASE)
_ONLY_ONE = re.compile(r"\ball\s+(?:of\s+)?(?:your|the)\s+(?:spending|money|expenses)\s+(?:\ue003\s+)?(?:was|is|went)\s+(?:on\s+|to\s+)?\ue002(?!\s*(?:,|and|dan)\s*\ue002)|"
                       r"\bonly\s+(?:one\s+)?(?:recorded\s+|spending\s+)?category\b|\bsatu-satunya\s+kategori\b|唯一的?(?:类别|類別|支出)", re.IGNORECASE)
_STATUS = re.compile(
    rf"(?:(?P<name>\ue002)|\b(?P<you>you)|\byour\s+(?:total\s+|overall\s+)?(?P<total>spending))(?:['’](?:re|ve|s))?\s*"
    r"(?:(?:spending|is|are|was|were|has|have|went|gone|already|still|also|now|well|just|comfortably|currently|been|\ue001|\ue003)\s+)*+"
    rf"(?:(?P<over>over|above|past|beyond|exceeded|exceeds?|passed|crossed|broke|broken)|(?P<under>within|under|below|inside))\s+(?P<whose>(?:your|its|the|their)\s+)?"
    r"(?:(?:own|overall|monthly|total|category|spending|\ue001|(?P<of>\ue002))\s+)*+(?:budget|limit)\b", re.IGNORECASE)

_TOPS = r"\b[^.;]{0,24}?\b(?:pass(?:ed|es)|exceed(?:s|ed)|cover(?:s|ed)|(?:is|was)\s+(?:above|higher\s+than|more\s+than))\s+(?:your\s+|the\s+)?"
_INCOME_FIRST = re.compile(rf"\bincome{_TOPS}(?:total\s+)?spending\b|\bearn\w*\s+(?:\w+\s+){{0,2}}?more\s+than\s+you(?:['’]ve)?\s+(?:have\s+)?spen[dt]\b", re.IGNORECASE)
_SPENDING_FIRST = re.compile(rf"\bspending{_TOPS}income\b|\bspen[dt]\s+(?:\w+\s+){{0,2}}?more\s+than\s+(?:you(?:['’]ve)?\s+(?:have\s+)?earn\w*|your\s+income)\b", re.IGNORECASE)

_STATUS_ELSEWHERE = re.compile(
    r"(?P<name>\ue002)\s*(?:(?:anda|juga|sudah|telah|dah|kini|masih|已经?|也|都|仍|还|還)\s*)*+(?:(?P<over>melebihi|melepasi|terlebih|超出|超过|超過)|"
    r"(?P<under>(?:di\s+)?(?:dalam|bawah)|低于|低於|(?:没有?|未)(?:超出|超过|超過)))\s*(?:了|的)?\s*(?:had|bajet|限额|限額|预算|預算|上限)", re.IGNORECASE)

# ---- Reasons the records cannot hold ----
_CAUSE = re.compile(r"\b(?:because(?:\s+of)?|due\s+to|as\s+a\s+result\s+of|caused\s+by|thanks\s+to|owing\s+to|sebab(?!\s+(?:utama|sebenar|itu)|nya)|kerana|disebabkan(?:\s+oleh)?|gara-gara)\b|因为|因為|由于|由於",
                    re.IGNORECASE)
_REASON_IS = re.compile(r"\b(?:the\s+)?(?:(?:main|real|biggest)\s+)?(?:reason|cause)\s+(?:is|was)\b|\bsebab(?:nya|\s+(?:utama|sebenar)(?:nya)?)\s+(?:ialah|adalah)\b|原因(?:是|在于)",
                        re.IGNORECASE)
# "The festive season is the reason Food is high."
_IS_THE_REASON = re.compile(r"(?P<what>[^.,;:]{2,80}?)\s+(?:is|was|are|were)\s+(?:the\s+|a\s+|one\s+)?(?:(?:main|real|big|biggest)\s+)?(?:reason|cause)s?\s+(?!is\b|was\b)", re.IGNORECASE)
_POINTS_BACK = re.compile(r"^\W*(?:(?:this|that|these|those|it|which|here|there|what|itu|ini|jumlah|baki)\b|[这這那它])", re.IGNORECASE)
_NOT_RECORDED = re.compile(r"\b(?:prices?|pricing|inflation|harga|inflasi)\b|物价|物價|涨价|漲價|价格|價格|通胀", re.IGNORECASE)
# "maybe because prices went up": a careful guess claims nothing.
_PERHAPS = re.compile(r"\b(?:may|might|could|maybe|perhaps|possibly|probably|likely|seems?|i\s+guess|looks?\s+like|mungkin|barangkali|boleh\s+jadi|agaknya|rasanya|kot)\b|可能|也许|也許|或许|或許|大概|说不定|說不定|看来|看來", re.IGNORECASE)
_ASKS_WHY = re.compile(r"\b(?:why|reasons?|causes?|sebab|punca|kenapa|mengapa)\b|\bwhat\b[^.;,]{0,40}\bfor\b|为什么|為什麼|原因|用途", re.IGNORECASE)
_A_WORD = re.compile(r"[^\W\d_]")
# Words that only name, count or compare a recorded amount. A sentence with any other word may say more than its figures do.
_ONLY_FIGURES = frozenset("""a about above across after all already also altogether an and another are as at been before below bigger biggest budget budgets but by came category categories compared cost costs daily day days down each
    entire every exceeded exceeds extra far fell for from full had has have higher in income is it its jumped largest last least leaves leaving left less limit limits lower made month monthly months more most now of on once only over overall
    overspent part passed past payment payments per percent recorded remain remaining remains rise rose saved set share single smaller smallest so spend spending spent still target than that the their there these this those
    times to took total under unspent up versus was were which while with within you your anda awak bagi bajet baki baru bayaran berbanding bulan bulanan daripada dari dalam dah dan had hanya ialah ini itu jadi jumlah kali
    kategori kau kurang lebih masih melebihi melepasi naik pada pembayaran pendapatan perbelanjaan belanja sasaran sebanyak semua setakat sudah tapi telah terbesar tinggal turun untuk yang""".split())
_ONLY_FIGURES_ZH = re.compile(r"(?:这个月|上个月|本月|总共|一共|总支出|支出|预算|限额|上限|收入|目标|花了|花费|花|用了|超出|超过|超支|超了|超|剩下|还剩|剩|还有|已经|已|存了|多了|少了|多|少|比|占|共|笔|次|付款|最大|第|你|的|了|是|在|和|有|还|也|到|月|个|其中)")
# Where the end of a sentence can be cut off, and what is no whole statement when it stands alone.
_JOINT = re.compile(r"[,，;；:：—–(（]|\s-\s|\b(?:so|because|since|which|as|and|but|sebab|kerana|jadi|dan|tetapi|tapi)\b|因为|因為|所以|而且|但是?|不过|不過", re.IGNORECASE)
_LOOSE_END = re.compile(r"(?:[\s,，:：;；(（—–-]|\b(?:and|but|so|mostly|mainly|partly|largely|probably|maybe|perhaps|just|only|simply|dan|tetapi|tapi|jadi|mungkin|hanya|terutamanya)\b|主要|可能|大概|也许|而且|并且|所以)+$", re.IGNORECASE)
_OPEN_END = re.compile(r"(?:\b(?:is|are|was|were|be|been|the|a|an|of|to|in|on|at|for|by|with|from|than|that|which|your|its|ialah|adalah|yang|untuk|di|ke|dari|daripada|oleh)|(?:it|that|you)['’](?:s|re)|"
                       r"[是的在把被比和与跟从向对为])$", re.IGNORECASE)
# Where a statement of its own can begin after wrong words: "...: RM100.00 went out", "... - and Food took RM50.00".
_TURN = re.compile(r"[:：;；—–]|\s-\s|[,，]\s*(?:(?:and|but|dan|tetapi|tapi)\b|而且|但是?|不过|不過)", re.IGNORECASE)
_LEAD_IN = re.compile(r"^\s*(?:(?:and|but|dan|tetapi|tapi)\b|而且|但是?|不过|不過)?\s*", re.IGNORECASE)
# What leans on the words before it, and a word that makes a statement of a few others.
_LEANS_BACK = re.compile(r"^(?:which|that|who|this|it|they|so|as|with|at|by|for|from|to|in|on|of|than|or|not|nor|yang|ia|itu|ini|jadi|dengan|所以|因此|[它这這那])", re.IGNORECASE)
_STATES = re.compile(r"\b(?:is|are|was|were|has|have|had|did|does|went|came|took|takes?|costs?|spent|saved|rose|fell|earned|kept|left|leaves?|remains?|passed|exceed(?:s|ed)|ialah|adalah|ada|sudah|dah|telah|"
                     r"naik|turun|melebihi|berjumlah)\b|['’](?:ve|re|s)\b|[是有比占花存剩超]", re.IGNORECASE)
_HALF = re.compile(r"^\W*(?:(?:if|when|whenever|since|because|although|though|while|whereas|even\s+(?:if|though)|after|before|until|unless|kalau|jika|apabila|bila|walaupun|sebab|kerana)\b|"
                   r"如果|要是|虽然|雖然|因为|因為|由于|由於|当|當|既然)", re.IGNORECASE)
_ABOUT_RECORDS = re.compile(r"[\ue001\ue002]|\byour\s+(?:\w+\s+)?spending\b|\b(?:per)?belanja(?:an)?\b|支出", re.IGNORECASE)
_RECORDED = re.compile(r"[\ue001\ue002\ue003]|\b(?:pay(?:s|ing|ments?)?|paid|spen[dt]\w*|purchases?|bought|buy\w*|transactions?|costs?|limits?|budget\w*|incomes?|allowance|"
                       r"sav(?:e|ed|ing|ings)|goals?|targets?|deadlines?|months?|weeks?|days?|records?|recorded|totals?|amounts?|categor\w+|often|times|money|"
                       r"(?:pem|di|mem)?bayar\w*|\w*belanja\w*|beli|pembelian|had|bajet|pendapatan|elaun|simpan\w*|sasaran|matlamat|bulan|minggu|hari|kali|"
                       r"jumlah|kategori|wang|duit|rekod\w*|transaksi)\b|支出|花|付|买|次|笔|预算|限额|收入|存|目标|月|天|金额|总|类别|钱|记录", re.IGNORECASE)

# ---- What a record fact says, in the words code itself wrote ----
_FACT_SAYS = tuple((re.compile(words), frozenset(kinds)) for words, kinds in (
    (r"is (?:already )?above", {UP}), (r"is (?:still )?below", {DOWN}), (r"over its (?:limit|budget)", {OVER}), (r"within its (?:limit|budget)", {LEFT}), (r"more spent than|nothing spent in", {UP}), (r"less spent than", {DOWN}),
    (r"[Mm]ore was spent than", {SHORT, OVER}), (r"[Ll]ess was spent than", {SPARE, LEFT}), (r"paid more often than", {"more often"}), (r"paid less often than", {"less often"})))
_LABEL = re.compile(r"\[[^\]]*\]")
# What the check by meaning says the disputed words call the money, and the recorded amounts that are just that.
_RECORDED_MONEY = {"income": frozenset({SPARE, INCOME}), "budget": frozenset({LEFT, LIMIT})}


def contradicts(said: str, truth: str) -> bool:
    """Whether what a sentence says about two amounts is wrong, both compared to the sen. "~" (close, about the same) is a
    way of speaking and never wrong; so is an answer that names no comparison."""
    return said in ("<", ">", "=") and said != truth


_OF_THAT_MONTH = re.compile(r"\s*(?:when|where|which|yang|masa|当时|當時|那时|那時)", re.IGNORECASE)

# ---- A place in the order of the categories ----
_ORDINALS = {word: number for number, words in enumerate((
    "first pertama 一", "second kedua 二", "third ketiga 三", "fourth keempat 四", "fifth kelima 五", "sixth keenam 六", "seventh ketujuh 七",
    "eighth kelapan 八", "ninth kesembilan 九", "tenth kesepuluh 十"), 1) for word in words.split()}
_ORDINAL = "|".join(word for word in _ORDINALS if word.isascii())
_CATEGORIES = r"(?=\s+(?:[a-z]+\s+)?(?:categor|kategori))"
_RANK = "|".join((
    # "number 4 of 6 categories", "ranked 4 of your 6 categories", "nombor 4 daripada 6 kategori"
    r"(?:\b(?:number|no\.|rank(?:s|ed)?(?:\s+(?:at|as|number|no\.))?|position|spot|nombor|kedudukan(?:nya)?(?:\s+nombor)?)\s*#?|#|\bke-)(?P<rank_a>\d{1,2})(?:st|nd|rd|th)?(?!\d|[.,]\d|%)"
    rf"(?:(?:\s+(?:spot|place|position))?\s+(?:of|out\s+of|among|daripada|dari)\s+(?:(?:your|the|all|anda)\s+)*(?P<of_a>\d{{1,2}}){_CATEGORIES})?",
    # "the 4th of 6 categories", "4th largest of your 6 categories", "4 of 6 categories" (not "4 of 6 categories went up")
    r"(?P<rank_b>\d{1,2})(?:st|nd|rd|th)(?=\s+(?:largest|biggest|highest|most|of|out\s+of|among|by|place|spot))"
    rf"(?:\s+(?:largest|biggest|highest|place|spot))?(?:\s+(?:of|out\s+of|among)\s+(?:(?:your|the|all)\s+)*(?P<of_b>\d{{1,2}}){_CATEGORIES})?",
    r"(?<![\w.,])(?P<rank_c>\d{1,2})\s+(?:of|out\s+of|daripada)\s+(?:(?:your|the|all)\s+)*(?P<of_c>\d{1,2})"
    r"(?=\s+(?:[a-z]+\s+)?(?:categor(?:y|ies)|kategori)(?!\s+(?:is|are|was|were|has|have|went|rose|fell|passed|over|with|that|which|yang|dah|sudah)\b))",
    rf"\b(?P<rank_d>{_ORDINAL})(?=[\s-]+(?:largest|biggest|highest|most|terbesar|tertinggi))",
    rf"(?:(?<=terbesar )|(?<=tertinggi ))(?P<rank_e>{_ORDINAL})(?!-)\b",
    r"(?:(?P<zh_of>\d{1,2})个(?:支出|消费|花费)?(?:类别|類別|分类|分類|项目)(?:里|中|裡|当中)?[^，。；]{0,4}?)?第(?P<zh_rank>\d{1,2}|[一二三四五六七八九十])(?!\d|[笔筆次天周週季步点點项項]|个月|個月)"))
_IN_A_LIST = re.compile(r"categor|\brank|largest|biggest|highest|\blist\b|\bspot\b|position|by\s+(?:amount|size|spending)|kategori|susunan|senarai|terbesar|kedudukan|排|类别|類別|分类|大", re.IGNORECASE)
_IS_SMALLEST = re.compile(r"\ue002\s*(?:(?:is|was|remains?|ialah|adalah|是)(?![A-Za-z])\s*)(?:(?:your|the|still|only|anda|你的?)(?![A-Za-z])\s*)*+(?:smallest|lowest|cheapest|least|yang\s+(?:paling\s+kecil|terkecil)|paling\s+kecil|最小|最少)", re.IGNORECASE)

# ---- One amount measured against another ----
_DIFFERENCES = {UP, DOWN, OVER, SHORT, LEFT, SPARE, TO_GO, GAP}


def _fits(fact: Fact, allowed: Iterable[str]) -> bool:
    """Whether words that allow these meanings can stand beside a figure. A gap goes with every word
    that only ever names a difference; what is left for one day is left, and a daily amount."""
    if fact.kind == PACE:
        return not {LEFT, SPARE, DAILY, LIMIT, SET_ASIDE}.isdisjoint(allowed)
    return fact.kind in allowed or fact.kind == GAP and set(allowed) <= _DIFFERENCES | {SET_ASIDE} and not _DIFFERENCES.isdisjoint(allowed)

_MEASURED = re.compile(
    r"(?<![A-Za-z])(?:(?P<less>(?:less|lower|smaller|fewer|cheaper)\s+than|below|under|beneath|short\s+of|within|inside|"
    r"(?:kurang|lebih\s+(?:rendah|kecil|sedikit|sikit|murah)|lagi\s+(?:sikit|sedikit|rendah))\s+(?:daripada|dari|berbanding)|(?:di\s+)?bawah)|"
    r"(?P<more>(?:more|higher|larger|bigger|greater)\s+than|above|over|beyond|exceed(?:s|ed|ing)?|"
    r"(?:lebih(?:\s+(?:tinggi|besar|banyak|mahal))?|lagi\s+(?:banyak|tinggi))\s+(?:daripada|dari|berbanding)|melebihi|melepasi)|"
    r"(?P<enough>covers?|covered|(?:enough|plenty|sufficient)\s+(?:for|to\s+(?:cover|reach|meet|pay))|cukup\s+(?:untuk|buat|bagi)|mencukupi\s+(?:untuk|bagi)))(?![A-Za-z])|"
    r"(?P<zh_less>低于|低於|少于|少於|不到|小于|小於)|(?P<zh_more>高于|高於|多于|多於|大于|大於|超过|超過|超出)|(?P<zh_enough>足?[够夠])", re.IGNORECASE)
_JOINS = r"(?:so|and|but|while|which|because|jadi|dan|tetapi|tapi|sebab|kerana)\b"
# What it is measured against: the next amount, or a category when no amount follows.
_MEASURED_AGAINST = re.compile(rf"(?:(?!{_JOINS})[^.;:,，。；：!?\ue001]){{0,60}}?\ue001|(?:(?!{_JOINS})[^.;:,，。；：!?\ue001\ue002]){{0,30}}?\ue002(?!\s*['’])", re.IGNORECASE)
# The amount or category right before it, with nothing but small words in between.
_SUBJECT_BEFORE = re.compile(
    r"[\ue001\ue002](?:\s|[,，()（）—–-]|(?:which|that|it|this|is|are|was|were|has|have|had|been|stay(?:ed|s)|still|already|now|well|far|just|only|slightly|"
    r"comfortably|clearly|also|even|you|spent|left|there|on|in|for|costs?|comes?|came|at|yang|ini|itu|ni|tu|masih|sudah|dah|telah|juga|anda|kamu|pun)(?![A-Za-z])|"
    r"[\ue002\ue003]|['’](?:s|ve|re)\b|是|还|還|已经?|也|都|的|只|就)*+$", re.IGNORECASE)
_ZH_MEASURED = re.compile(r"比[^。；，,\ue001]{0,18}?(?P<second>[\ue001\ue002])[^。；，,\ue001\ue002]{0,8}?(?:(?P<more>多|高|大|贵|貴)|(?P<less>少|低|小|便宜))(?:了|出|得多|很多)*\s*(?P<difference>\ue001)?")
_DENIED = re.compile(r"(?:\bnot|n['’]t|\bnever|\bno\s+longer|\bcannot|\btidak|\btak|\bbukan|\bbelum|不|没有?|沒有?|未)\s*(?:(?:quite|even|be|really|yet|pernah)\s+)*+$", re.IGNORECASE)
_SENTENCE_PART = re.compile(r"[.;:!?,。；！？，—–]|\b(?:but|while|whereas|although|tetapi|tapi|manakala)\b|但|而", re.IGNORECASE)
_HYPOTHETICAL = re.compile(r"\b(?:if|unless|when(?:ever)?|would|could|should|might|may|try|aim|keep(?:s|ing)?|stay|make\s+sure|until|before|once|want|kalau|jika|apabila|"
                           r"supaya|cuba|pastikan|elakkan)\b|如果|要是|尽量|盡量|试|試|控制|保持", re.IGNORECASE)

# ---- What is said to be missing ----
_NO_LIMIT = re.compile(
    r"(?:\bno|\b(?:haven|hasn|don|doesn)['’]?t\s+(?:yet\s+)?(?:set|have)\s+(?:a|any)|\bwithout\s+(?:a|any))\s+(?:\w+\s+){0,2}?(?:limit|(?P<budget>budget))\b|"
    r"\b(?:tiada|tak\s+ada|belum\s+(?:ada|set|tetapkan))\s+(?:apa-apa\s+)?(?:had|(?P<ms_budget>bajet|belanjawan))\b|"
    r"(?:没有?|沒有?|未)(?:设|設)?(?:定|置)?(?:单独的?|任何)?(?:限额|限額|上限|(?P<zh_budget>预算|預算))", re.IGNORECASE)
_NOT_SHOWN = re.compile(r"\b(?:records?|rekod)\b[^.;]{0,30}?(?:n['’]t|\b(?:not|never|tak|tidak)\b)|\bno\s+record|\b(?:no|nothing|tiada|tak\s+ada)\b[^.;,]{0,40}?\b(?:in|on|dalam)\s+(?:(?:your|the|my|these)\s+)?(?:records?|rekod)\b|(?:can['’]?t|\bcannot)\s+(?:see|say|tell)|\bnot\s+recorded\b|\btiada\s+rekod\b|"
                        r"记录(?!的)[^。；]{0,8}?(?:没|不)|没有[^。；]{0,8}?记录|看不[到出]|[无無]法判[断斷]", re.IGNORECASE)
_HELD_KINDS = ((re.compile(r"\b(?:incomes?|earn\w*|allowance|pendapatan|elaun)\b|收入", re.IGNORECASE), INCOME), (re.compile(r"\b(?:limits?|had)\b|限额|限額", re.IGNORECASE), LIMIT),
               (re.compile(r"categor|kategori|类别|類別|分类|分類|break\w*\s+(?:\w+\s+){0,2}?down|how\s+much\s+you\s+spent|went\s+on\b", re.IGNORECASE), SPENT))

# ---- Steps ----
_A_LIMIT = re.compile(r"\b(?:limits?|budgets?|cap|had|bajet|belanjawan)\b|限额|限額|预算|預算|上限", re.IGNORECASE)
_KEEP_WITHIN = re.compile(
    r"\b(?:keep(?:s|ing)?|stay(?:s|ing)?|remain|hold|make\s+sure|ensure|bring|don['’]?t|doesn['’]?t|pastikan|kekal(?:kan)?|jaga|jangan)\b[^.;]{0,70}?"
    r"\b(?:within|inside|under|below|exceed|(?:go|goes|going|slip|creep)\s+(?:over|past|above|beyond)|dalam|bawah|lepas|melebihi)\b|"
    r"(?:控制|保持|维持|維持|不要|别|別|确保|確保)[^。；]{0,30}?(?:以内|以內|以下|之内|超)", re.IGNORECASE)
# A step, not a report: "put RM50.00 aside", never "you have put RM50.00 aside".
_PUT_ASIDE = re.compile(r"(?<!have )(?<!has )(?<!had )(?<!already )(?<!['’]ve )(?<!sudah )(?<!dah )(?<!telah )\b(?:set(?:ting)?\s+aside|put(?:ting)?|save|saving|transfer|move|simpan|asingkan|ketepikan|masukkan)\b|存(?![了到下款够夠])|拿出|转入", re.IGNORECASE)
_FROM_THE_REST = re.compile(r"\b(?:from|out\s+of)\s+(?:[\w\ue000-\ue004'’]+\s+){0,4}?(?:left|leftover|balance|rest|income|allowance)\b|\bdaripada\s+(?:baki|pendapatan|elaun)\b|剩下|收入", re.IGNORECASE)
_LATER = re.compile(r"\b(?:next|following|coming|upcoming|later|from\s+now\s+on|depan|hadapan|akan\s+datang)\b|下个?月|下個月|下周|下週|以后|以後|之后|之後|明年", re.IGNORECASE)
# "You can't stay inside it any more", "if you had kept it": no step is recommended.
_GIVEN_UP = re.compile(r"(?:can|won)['’]?t\b|\b(?:cannot|no\s+longer|impossible|not\s+possible|any\s*more|if|would\s+have|too\s+late|needs?|needed|not\s+enough|falls?\s+short|too\s+little|"
                       r"(?:tak|tidak)\s+(?:boleh|dapat|cukup)|kalau|jika|perlu(?:kan)?|kena)\b|无法|無法|没办法|沒辦法|不能|不[够夠足]|如果|需要", re.IGNORECASE)


def _later_month(said: str, now: str) -> bool:
    if said[:4].isdigit():
        return said[:7] > now[:7]
    return 0 < (int(said[-2:]) - int(now[5:7])) % 12 <= 6


def _decimal(written: str) -> Decimal:
    try:
        return Decimal(written.replace(",", ""))
    except InvalidOperation:
        raise Wrong("unreadable") from None


def _overlap(first: frozenset[str], second: Iterable[str]) -> bool:
    return not first.isdisjoint(second)


def _whole_numbers(node: Any, key: str = "") -> Iterable[Decimal]:
    """The days, months and other plain counts written in the records."""
    if isinstance(node, dict):
        for name, item in node.items():
            yield from _whole_numbers(item, name)
    elif isinstance(node, (list, tuple)):
        for item in node:
            yield from _whole_numbers(item, key)
    elif type(node) is int and key != "id" and not key.endswith("_id") and key not in ("amount", "limit_amount"):
        yield Decimal(node)


def _same_month(said: str, recorded: str) -> bool:
    return recorded[:7].endswith(said)


class Topic(frozenset):
    """The names a text is about so far, and the last amounts it gave ("That is below ...")."""

    last: tuple[Fact, ...] = ()

    @classmethod
    def of(cls, names: Iterable[str], last: tuple[Fact, ...] = ()) -> Topic:
        topic = cls(names)
        topic.last = last
        return topic


class RecordCheck:
    """The records of one answer, ready to compare sentences with.

    ``aliases`` are other words this message uses for a category, as the question was understood
    ("makan" for Food). ``strict`` is for a reply that no check by meaning follows: there a doubt
    counts as a mistake.
    """

    def __init__(self, tool_records: Iterable[Any], fields: Iterable[Any] = (), *, today: date | None = None, about: str | None = None,
                 stated: Iterable[Decimal] = (), aliases: dict[str, str] | None = None, strict: bool = False):
        tool_records = tuple(tool_records or ())
        self.today = today or datetime.now(ZoneInfo("Asia/Kuala_Lumpur")).date()
        self.fields = {field.name: field for field in fields}
        self.facts = list(dict.fromkeys([*recorded_facts(tool_records), *(field.fact for field in self.fields.values() if field.fact)]))
        self.stated, self.strict = frozenset(stated), strict
        self.about = frozenset({about}) if about else frozenset()
        self.goals = frozenset(name for fact in self.facts if fact.kind in (SAVED, TARGET, TO_GO) for name in fact.names)
        # The allowance of the profile stands in for an income that is not recorded: "no income is recorded" is true then.
        self._estimated = INCOME if '"income_basis": "monthly_allowance"' in json.dumps(tool_records, default=str) else None
        self.names = frozenset(name for fact in self.facts for name in fact.names)
        self.aliases = {word: name for word, name in (aliases or {}).items() if name in self.names and word.casefold() != name.casefold()}
        # Sentences that stay although code was not sure, and why; and the same sentence without its reason.
        self.doubts: dict[str, str] = {}
        self.shorter: dict[str, str] = {}
        # Sentences that hold nothing but figures which code recognised by the words beside them.
        self.proven: set[str] = set()
        # Sentences in which code read itself which of two amounts is called the larger one, and found it right.
        self.weighed: set[str] = set()
        self._unsure: str | None = None
        self._named, self._seen, self._tokens = True, {}, {}
        months = sorted({fact.month for fact in self.facts if fact.month}, reverse=True)
        self.now, self.earlier = (months + [None, None])[:2]
        self._spent = {(names, month): max(fact.value for fact in self.facts if fact.kind == SPENT and fact.unit == MONEY
                                           and fact.names == names and fact.month == month)
                       for names, month in {(fact.names, fact.month) for fact in self.facts if fact.kind == SPENT and fact.unit == MONEY}}
        # What was spent on each category in the latest month, largest first: the only order there is.
        spent = {name: value for (owner, month), value in self._spent.items() if month == self.now and len(owner) == 1 for name in owner}
        self.ranked = sorted((name for name in spent if name not in self.goals and name != "other categories"), key=lambda name: -spent[name])
        self._amount_of = spent
        earned = next((fact.value for fact in self.facts if fact.kind == INCOME and not fact.names), None)
        self.used_up = earned is not None and self._spent.get((frozenset(), self.now), Decimal(0)) >= earned
        written = json.dumps([record.get("result") for record in tool_records if isinstance(record, dict)], default=str)
        written += " ".join(str(field.value) for field in self.fields.values())
        days = {date.fromisoformat(found) for found in re.findall(r"20\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d)", written)} | {self.today}
        days |= {day + timedelta(days=1) for day in days}
        self.dates = days | {date.fromisoformat(found) for found in re.findall(r"20\d\d-(?:0[13578]|1[02])-31|20\d\d-(?:0[13-9]|1[0-2])-30", written)}
        self.numbers = {Decimal(day.year) for day in self.dates} | {Decimal(len(self.names - self.goals)), Decimal(len(self.goals)), Decimal(len(self.ranked))}
        if self.now:
            first = date.fromisoformat(f"{self.now[:7]}-01")
            end = (first.replace(day=28) + timedelta(days=4)).replace(day=1) - timedelta(days=1)
            self.dates |= {first, end, end + timedelta(days=1)}
            self.numbers |= {Decimal(end.day), Decimal(max(0, (end - self.today).days))}
        self.numbers |= {field.fact.value for field in self.fields.values() if field.fact and field.fact.unit not in (MONEY, PERCENT)}
        self.numbers |= set(_whole_numbers(tool_records))
        self._scan = self._scanner()

    # ---- Reading a sentence ----

    def _scanner(self) -> re.Pattern[str]:
        # The app's own category names in the words the AI may use for them, and the user's own words this time.
        self._word_of = {word: name for name, words in _BUILT_IN_WORDS.items() if name in self.names for word in words.split("|")}
        self._word_of |= {word.casefold(): name for word, name in self.aliases.items()}
        self._exact = {name for name in self.names if len(name) < 4 or name == "Others"}
        ordinary = {name for name in self.names if name.casefold() in _MONTH_NUMBERS or re.fullmatch(
            r"(?:budget|spending|savings?|income|limit|goal|target|total|money|payments?|expenses?)", name, re.IGNORECASE)}
        spelled = [rf"(?<![A-Za-z0-9]){re.escape(name)}(?![A-Za-z0-9])" for name in sorted(self.names - ordinary, key=len, reverse=True)]
        spelled += [rf"(?<![A-Za-z]){re.escape(word)}(?![A-Za-z])" if word.isascii() else rf"{word}(?=\s*(?:RM|{FIELD}))" if word == "其他" else re.escape(word)
                    for word in sorted(self._word_of, key=len, reverse=True)]
        return re.compile("|".join((
            rf"(?P<field>{FIELD})(?:\s?(?:%|percent\b|peratus\b))?", rf"(?P<name>{'|'.join(spelled) or '(?!)'})", _DATE, _RANK,
            r"(?P<minus>(?<![\w)%.])[-\u2212\u2013])?(?:RM|\$)\s?(?P<sign>[-+\u2212]?)(?P<money>\d[\d,]*(?:\.\d{1,2})?)",
            r"(?<![\d.,])(?P<percent>\d+(?:\.\d+)?)%",
            rf"(?P<month_key>20\d\d-\d\d)(?!\d)|(?:(?P<zh_y>20\d\d)年)?(?P<zh_m>1[0-2]|[1-9])月(?!\d)|\b(?P<month>{_MONTH_WORD})\b(?:\s+(?P<year>20\d\d))?",
            rf"(?P<this_month>(?<![A-Za-z])(?:{_THIS_MONTH})(?![A-Za-z]))", rf"(?P<last_month>(?<![A-Za-z])(?:{_LAST_MONTH})(?![A-Za-z]))",
            rf"(?P<month_before>(?<![A-Za-z])(?:{_MONTH_BEFORE})(?![A-Za-z]))",
            r"(?<![\w.,])(?P<number>\d+(?:[.,]\d+)*+)")), re.IGNORECASE)

    def _read(self, sentence: str, suggested: bool = False) -> tuple[str, dict[int, Any]]:
        """The sentence with one character for every figure, name and month, and what each stands for."""
        found: list[Any] = []

        def field(match: re.Match[str]) -> str:
            known = self.fields.get(match.group(1)) or self.fields.get(match.group(1).lower())
            if known is None:
                raise Wrong("unknown_field")
            found.append(known)
            return FIELD
        text = _PLACEHOLDER.sub(field, sentence.replace("**", ""))
        if "{" in text or "}" in text:
            raise Wrong("broken_field")
        text = " ".join(_plain_figures(_KNOWN_RULE.sub("", plain_figures_text(text))).split())
        written, tokens, last = "", {}, 0
        self._original: dict[int, Any] = {}  # what stood there: a field, or the words themselves
        for match in self._scan.finditer(text):
            if match.start() < last:
                continue
            stood = found[0] if match.group("field") else match.group(0)
            what = self._token(match, text, found, suggested)
            written += text[last:match.start()]
            last = match.end()
            if what is None:
                written += match.group(0)
                continue
            mark, payload = what
            tokens[len(written)], self._original[len(written)] = payload, stood
            written += mark
        return written + text[last:], tokens

    def _called_in(self, text: str) -> frozenset[str]:
        """The categories and goals a text names, in any of the words known for them."""
        text = text.casefold()
        return frozenset([name for name in self.names if re.search(rf"(?<![a-z0-9]){re.escape(name.casefold())}(?![a-z0-9])", text)]
                         + [name for word, name in self._word_of.items() if word in text])

    def _token(self, match: re.Match[str], text: str, fields: list[Any], suggested: bool) -> tuple[str, Any] | None:
        got = match.groupdict()
        if got["field"]:
            field = fields.pop(0)
            if field.fact is None:
                return (NAME, field.names) if getattr(field, "names", None) else (FIELD, field)
            return FIGURE, _Figure(self._alike(field.fact))
        if got["name"]:
            name = next((name for name in self.names if name.casefold() == got["name"].casefold()), None)
            if name in self._exact and got["name"] != name:
                return None
            if name is None and text[:match.start()].rstrip().casefold().endswith(tuple(own.casefold() for own in self.names)):
                return None  # "Rent makan RM350.00": here "makan" is what Rent does
            return NAME, frozenset({name or self._word_of[got["name"].casefold()]})
        place = next((got[key] for key in ("rank_a", "rank_b", "rank_c", "rank_d", "rank_e", "zh_rank") if got[key]), None)
        if place:
            of = next((int(got[key]) for key in ("of_a", "of_b", "of_c", "zh_of") if got[key]), None)
            return RANK, (int(place) if place.isdigit() else _ORDINALS[place.casefold()], of)
        if got["money"]:
            negative = bool(got["minus"] or got["sign"] in ("-", "\u2212"))
            return FIGURE, _Figure(self._typed(_decimal(got["money"]), MONEY, text, match, negative), negative)
        if got["percent"]:
            return FIGURE, _Figure(self._typed(_decimal(got["percent"]), PERCENT, text, match))
        if got["number"]:
            return self._number(match, text, suggested)
        if got["this_month"]:
            return MONTH, f"{self.today:%Y-%m}"
        if got["last_month"]:
            return MONTH, f"{self.today.replace(day=1) - timedelta(days=1):%Y-%m}"
        if got["month_before"]:
            return MONTH, (self.earlier or "")[:7] or f"{self.today.replace(day=1) - timedelta(days=1):%Y-%m}"
        return self._date(got, suggested, text)

    def _date(self, got: dict[str, str | None], suggested: bool, text: str) -> tuple[str, Any]:
        """A month, or a day that has to be one of the records' own dates."""
        if got["month_key"]:
            return MONTH, got["month_key"]
        if got["month"] or got["zh_m"]:
            number = _MONTH_NUMBERS[got["month"].casefold()] if got["month"] else int(got["zh_m"])
            return MONTH, f"{got['year'] or got['zh_y'] or ''}-{number:02d}"
        if got["iso"]:
            year, month, day = got["iso"].split("-")
        else:
            year = got["day_year"] or got["md_year"] or got["zh_year"] or got["slash_year"]
            month = got["day_month"] or got["month_day"] or got["zh_month"] or got["slash_month"]
            day = got["day"] or got["the_day"] or got["zh_day"] or got["slash_day"]
        number = int(month) if month.isdigit() else _MONTH_NUMBERS[month.casefold()]
        known = [known for known in self.dates if (known.month, known.day) == (number, int(day)) and (not year or known.year == int(year))]
        if not known:
            ahead = (number - self.today.month) % 12 or 12 * (int(day) <= self.today.day)
            if suggested or (int(year) > self.today.year if year and int(year) != self.today.year else ahead <= 6) and not _PAST.search(text):
                return MONTH, f"{year or ''}-{number:02d}"
            raise Wrong("unknown_date")
        return MONTH, f"{max(known):%Y-%m}"

    def _alike(self, fact: Fact) -> tuple[Fact, ...]:
        """A field, and what else it is by nature: Rent's one payment is also all that Rent cost."""
        spent = (SPENT, PAYMENT)
        return (fact, *(other for other in self.facts if other != fact and fact.kind in spent and other.kind in spent
                        and (other.value, other.names, other.unit) == (fact.value, fact.names, fact.unit)))

    def _typed(self, value: Decimal, unit: str, text: str, match: re.Match[str], negative: bool = False) -> tuple[Fact, ...]:
        """The recorded figures a typed one can stand for: the same, or properly rounded."""
        if unit == MONEY and value in self.stated:
            return (Fact(OTHER, value),)
        said, before = -value if negative else value, text[:match.start()]
        if _EXAMPLE_CUE.search(before[-60:]) and not _CLAIMS_RECORD.search(text):
            return (Fact(OTHER, value, unit=unit),)
        about, whole = bool(_ABOUT.search(before)), value == value.to_integral_value() and "." not in match.group(0)

        def fits(fact: Fact) -> bool:
            if fact.unit != unit:
                return False
            apart = abs(fact.value - said)
            if unit == PERCENT:  # recorded shares are cut to whole numbers, so 28.6% may be said as 28% or 29%
                return apart <= Decimal("2.5") if about else 0 <= said - fact.value <= 1
            if apart == 0 or (whole and apart < 1):
                return True
            # "about RM350" for RM353.20: rounded to the last figure that is not a zero.
            zeros = len(str(int(value))) - len(str(int(value)).rstrip("0")) if value else 0
            return bool(about and whole and zeros and apart * 20 <= abs(fact.value) and apart < Decimal(10) ** zeros)
        facts = tuple(fact for fact in self.facts if fits(fact))
        if facts:
            exact = tuple(fact for fact in facts if fact.value == said)
            return facts if about else exact or facts
        raise Wrong("unknown_amount" if unit == MONEY else "unknown_percent")

    def _number(self, match: re.Match[str], text: str, suggested: bool) -> tuple[str, Any] | None:
        """A bare number means what the word beside it counts: payments, categories, days, money."""
        value, before, after = _decimal(match.group("number")), text[:match.start()], text[match.end():]
        if re.match(r"(?:st|nd|rd|th)\b", after, re.IGNORECASE) or _OFTEN.match(after):
            return None
        if _PER_TIME.match(after):  # "save 300 a month" is money
            return FIGURE, _Figure(self._typed(value, MONEY, text, match))
        of_records = _RECORDS.match(after)
        if not of_records and _BARE_COUNT.match(after) and _OF_PAYMENTS.search(before) and not re.search(r"[\d.,]\s*$", before):
            same = tuple(fact for fact in self.facts if fact.unit == COUNT and fact.value == value and _overlap(fact.names, self._called_in(text) or fact.names))
            if same:
                return FIGURE, _Figure(same)
        if _TIME.match(after) and (suggested or _SUGGESTS.search(text)) or not of_records and value in self.numbers:
            return None
        counts = [fact for fact in self.facts if fact.unit == COUNT]
        if not of_records:
            if _A_FEW_THINGS.match(after) and (suggested and value <= 31 or value <= 10 and not _UNIT.match(after)):
                return None  # "split it into 4 parts", "there are 3 things to know"
            raise Wrong("unknown_number")
        if of_records.group("more"):
            # "6 more Food payments than in November": the difference between the two periods.
            way = UP if of_records.group("more").casefold() in ("more", "extra", "additional") else DOWN
            same = tuple(Fact(way, value, now.names, None, COUNT) for now in counts for then in counts
                         if (now.names, now.month, then.month) == (then.names, self.now, self.earlier) and self.earlier
                         and now.value - then.value == (value if way == UP else -value))
        else:
            same = tuple(fact for fact in counts if fact.value == value)
        if same:
            return FIGURE, _Figure(same)
        if suggested:  # "keep it to 2 payments a week"
            return None
        raise Wrong("unknown_count")

    # ---- Deciding ----

    def problem(self, sentence: str, topic: frozenset[str] = frozenset(), *, advice: bool = False) -> str | None:
        """What is wrong with a sentence, or None. ``topic`` holds the names the text is about so
        far; ``advice`` marks a recommended step, which states no reason of its own."""
        return self.examine(sentence, topic, advice)[0]

    def examine(self, sentence: str, topic: frozenset[str], advice: bool) -> tuple[str | None, frozenset[str], str | None]:
        """What is wrong, what the text is about from here on, and the sentence without its reason
        when only the reason is unsupported and no check by meaning follows."""
        topic = topic if isinstance(topic, Topic) else Topic.of(topic)
        about, self._unsure, self._named, self._read_which, shorter = Topic.of(topic or self.about, topic.last), None, True, False, None
        try:
            if len(sentence) > _LONGEST:
                raise Wrong("unreadable")
            text, tokens = self._read(sentence, advice)
            self._tokens, names = tokens, self._names(text, tokens)
            for index, figure in tokens.items():
                if text[index] == FIGURE:
                    self._figure(text, tokens, names, index, figure, about)
            self._order(text, tokens)
            self._comparisons(text, tokens, names, about)
            self._claims(text, tokens, names, about)
            self._steps(text, tokens, names, about, advice)
            shown = _PLACEHOLDER.sub("RM1", sentence)
            if (claims_a_deed(shown) or is_unverified_action_claim(shown, has_action_ui=False, about_records=True)
                    or ground_disabled_action_offer(shown) != shown):
                raise Wrong("action_claim")
        except Wrong as wrong:
            return str(wrong), topic, None
        unsure, named = self._unsure, self._named and FIGURE in text
        self._seen[sentence] = (topic, advice)
        if self._read_which:
            self.weighed.add(sentence)
        reason = None if advice else self._reason_is_not_recorded(text)
        if reason:
            unsure = unsure or "unsupported_reason"
            shorter = self._without_reason(sentence, topic, advice)
        if unsure:
            if self.strict or reason == "never recorded":
                return unsure, topic, shorter
            self.doubts[sentence] = unsure
            if shorter:
                self.shorter[sentence] = shorter
        elif (named and self._only_figures(text) and all(FIGURE in part or RANK in part or not _A_WORD.search(part) for part in _BREAK.split(text))
              and all(any(self._plainly(fact, text, index) for fact in figure.facts) for index, figure in tokens.items() if text[index] == FIGURE and figure.facts)):
            self.proven.add(sentence)
        amounts = [tokens[index].facts for index in sorted(tokens) if text[index] == FIGURE and tokens[index].facts and tokens[index].facts[0].unit == MONEY]
        return None, Topic.of(topic.union(*names.values()), amounts[-1] if amounts else ()), None

    @staticmethod
    def _only_figures(text: str) -> bool:
        """Whether a sentence holds no word that could claim more than its recognised figures."""
        latin = re.findall(r"(?<!['’])[A-Za-z\u00c0-\u024f]+(?:['’][A-Za-z]+)?", text)
        return all(re.sub(r"['’].*", "", word).casefold() in _ONLY_FIGURES for word in latin) and not re.search(r"[\u3400-\u9fff]", _ONLY_FIGURES_ZH.sub("", text))

    def _doubt(self, why: str) -> None:
        self._unsure = self._unsure or why

    @staticmethod
    def _plain(text: str, index: int) -> bool:
        """Whether a figure stands in a short statement of its own, which code cannot misread."""
        start = max((found.end() for found in _BREAK.finditer(text, 0, index)), default=0)
        end = next((found.start() for found in _BREAK.finditer(text, index + 1)), len(text))
        part = text[start:end]
        return part.count(FIGURE) == 1 and part.count(NAME) < 2 and part.count(MONTH) < 2 and len(part) <= 90

    def _against(self, why: str, facts: Iterable[Fact], *, plain: bool, kinds: frozenset[str] | None = None, names: frozenset[str] | None = None,
                 month: str | None = None) -> None:
        """Words that do not fit a figure are a mistake only in a plain statement, and only when the records
        hold another value for exactly what the words say. Otherwise code may have misread them: a doubt."""
        for fact in facts:
            if kinds and len(kinds) <= 8 and _OPPOSITE.get(fact.kind) in kinds:
                raise Wrong(why)  # over called left, a rise called a fall: the worst mix-up, never passed on
        if plain and (kinds is None or len(kinds) <= 8):  # words that allow nearly everything say nothing
            for fact in facts:
                owner = fact.names if names is None else names
                for other in self.facts:
                    if (other.unit == fact.unit and other.value != fact.value and other.kind in (kinds or (fact.kind,))
                            and (_overlap(other.names, owner) if owner else not other.names)
                            and (other.month is None or not (month or fact.month) or _same_month((month or fact.month)[:7], other.month))):
                        raise Wrong(why)
        self._doubt(why)

    def _names(self, text: str, tokens: dict[int, Any]) -> dict[int, frozenset[str]]:
        """The names of a sentence; "Food and Rent" share what is said about them."""
        places = [index for index in tokens if text[index] == NAME]
        names = {index: tokens[index] for index in places}
        for first, second in zip(places, places[1:]):
            if _LISTED.fullmatch(text[first + 1:second]):
                together = names[first] | names[second]
                for index in places:
                    if index <= second and (index in (first, second) or names[index] == names[first]):
                        names[index] = together
        return names

    # ---- 2. What an amount is called, whose it is and from when ----

    def _figure(self, text: str, tokens: dict[int, Any], names: dict[int, frozenset[str]], index: int, figure: _Figure, topic: Topic) -> None:
        facts = [fact for fact in figure.facts if fact.kind != OTHER]
        if len(facts) < len(figure.facts):
            return  # an example, the user's own amount, or a figure without a meaning
        before, after, plain, own = text[:index], text[index + 1:], self._plain(text, index), self._own_words(text, tokens, index)
        whole = _PART_OF.match(after)
        base = bool(_BASE.search(before) or (whole is None and own and re.match(r"\s*(?:out\s+of|of|daripada|dari)\s+(?:\w+\s+){0,3}$", text[own:index], re.IGNORECASE)))
        against = whole or _AGAINST.match(after)
        if against and all(fact.kind in (LIMIT, TARGET) for fact in facts):  # "RM2,500.00 out of RM600.00": the whole called a part
            other = tokens[index + against.end()]
            if other.facts and all(fact.kind in (SPENT, SAVED) for fact in other.facts):
                raise Wrong("wrong_meaning")
        to = _FROM_TO.search(text, max(0, index - 40))
        if to and to.start("from") == index:
            later = tokens[to.end() - 1]
            if self.now and later.facts and all(fact.month == self.now for fact in facts) and all(
                    fact.month and fact.month < self.now for fact in later.facts):
                raise Wrong("wrong_month")
        if facts[0].unit != COUNT and not figure.negative:
            facts = self._meaning(facts, text, index, whole, base, own, plain)
        facts = self._owner(facts, text, names, index, base, topic, plain)
        self._month(facts, text, tokens, index, base, plain)

    @staticmethod
    def _own_words(text: str, tokens: dict[int, Any], index: int) -> int:
        """Where the words begin that can belong to a figure: in "RM450.00 saved of RM3,000.00" the word
        "saved" belongs to RM450.00, so it says nothing about RM3,000.00."""
        last = text.rfind(FIGURE, 0, index)
        if last < 0:
            return 0
        rest = text[last + 1:index]
        return last + 1 + max((found.end() for words, allowed, _ in _AFTER if (found := words.search(rest)) and any(_fits(fact, allowed) for fact in tokens[last].facts)), default=0)

    def _meaning(self, facts: list[Fact], text: str, index: int, whole: re.Match[str] | None, base: bool, own: int, plain: bool) -> list[Fact]:
        """The facts that the words touching the figure allow."""
        before, after = text[:index], text[index + 1:]
        if all(fact.kind in _TOO_MUCH for fact in facts) and self._others_paid(before[own:], after):
            self._named = False
            if _STILL_THERE.search(_THE_REST.sub("", before) + "\n" + after) and not _TOO_FAR.search(text):
                self._doubt("wrong_meaning")  # money that is left is spoken of as well
            return facts
        read = {fact: said for fact in facts if fact.kind in _SIDES and fact.unit == MONEY and (said := self._says(fact, text, index))}
        if read and not base and not whole:
            if any(fits for fits, _ in read.values()):
                self._read_which = True
                return [fact for fact, (fits, _) in read.items() if fits]
            if len(read) == len(facts):  # the two sides are turned around
                opposite = frozenset(_OPPOSITE[fact.kind] for fact in facts if fact.kind in _OPPOSITE)
                if opposite and all(own for _, own in read.values()):
                    self._against("wrong_meaning", facts, plain=plain, kinds=opposite)
                self._doubt("wrong_meaning")
                return facts
        rest = after[whole.end():] if whole else after
        follows = next(((allowed, use) for words, allowed, use in _AFTER
                        if (use == "noun" if base else use != "noun" if whole else True) and words.search(rest)), None)
        if follows and follows[1] == "difference" and not any(_fits(fact, follows[0]) for fact in facts):
            if _MAY_BE_MEASURED.match(rest):
                follows = None  # ``_comparisons`` looks at it
            elif follows[0] != _OF_A_MONTH and _HYPOTHETICAL.search(before):
                follows = None  # "try to bring RM353.20 below RM300.00": a wish is no statement
        leads = None if base or _STATEMENT_AND_COLON.search(before, own) else next(((allowed, use) for words, allowed, use in _BEFORE if words.search(before, own)), None)
        if leads and leads[1] == "noun" and facts[0].unit == PERCENT:
            leads = None  # "目标的24%" is a part of the target, not the target
        if whole and leads and leads[1] == "noun":
            leads = None  # "Laptop goal: RM600.00 of RM2,500.00"
        if follows and follows[1] == "weak" and self.used_up and all(fact.kind == INCOME for fact in facts):
            follows = None  # "all RM856.12 of your income is gone": it is
        if follows and leads and follows[1] == leads[1] == "noun" and not follows[0] & leads[0]:
            follows = None  # "on a budget of RM1,500.00 you spent RM1,652.00": these words belong to the next figure
        if follows and leads and follows[0] == _OF_A_MONTH and follows[0] & leads[0]:
            said = [follows[0] & leads[0]]  # "you need RM316.67 a month"
        elif follows and follows[1] in ("difference", "noun"):
            said = [follows[0]]
        elif leads and leads[1] == "noun" and not before.rstrip().endswith((":", "：")) and not (follows and not follows[1]):
            said = [leads[0]]
        else:
            said = [found[0] for found in (follows, leads) if found]
        if follows and UP in follows[0] and _KEEPS.search(before, own):
            said = [allowed - {UP} | {DOWN} for allowed in said]
        if all(fact.kind == TARGET for fact in facts) and _ALL_OF.search(before) and any(fact.kind == TO_GO and fact.names == facts[0].names and fact.value > 0 for fact in self.facts) and not (_MAYBE.search(before) or _SUGGESTS.search(before)):
            self._doubt("wrong_meaning")
        share = facts[0].unit == PERCENT and bool(_SHARE_OF.match(text, index) or before.rstrip().endswith("占"))
        if share:
            said = [allowed - _MORE - {DOWN} for allowed in said or [_ALL]]
        if not base and _EVERY_MONTH.search(before):
            said = [allowed & _OF_A_MONTH for allowed in said] or [_OF_A_MONTH]
        words = before + after
        if _ONE_PAYMENT.search(words):
            said = [allowed | {PAYMENT} if SPENT in allowed else allowed for allowed in said]
        elif all(fact.kind == PAYMENT for fact in facts):
            self._doubt("wrong_meaning")  # one payment, and nothing says so
            return facts
        if (all(fact.kind in (DAILY, PACE) for fact in facts) and not _A_DAY.search(words)
                or all(fact.kind in _TOO_MUCH for fact in facts) and not _TOO_FAR.search(text)):
            self._doubt("wrong_meaning")  # an amount for one day, or one that is over or missing, and nothing says so
        kinds = {fact.kind for fact in facts}
        if (kinds <= _TOO_MUCH and _STILL_THERE.search(text) and not _TOO_FAR.search(text)
                or kinds <= {LEFT, SPARE} and _WENT_TOO_FAR.search(text) and not _STILL_THERE.search(text)):
            self._against("wrong_meaning", facts, plain=plain, kinds=frozenset({LEFT, SPARE} if kinds <= _TOO_MUCH else _TOO_MUCH))
            return facts
        kept = [fact for fact in facts if any(_fits(fact, allowed) for allowed in said)] if said else facts
        if follows and follows[1] == "difference":
            other = _TOO_MUCH | {LEFT, SPARE} if _THAN_A_MONTH.match(rest) else {UP, DOWN} if _THAN_A_LIMIT.match(rest) else ()
            if kept and all(fact.kind in other for fact in kept):
                raise Wrong("wrong_meaning")
        if not kept:
            self._against("wrong_meaning", facts, plain=plain, kinds=frozenset({SHARE, SPENT}) if share else frozenset().union(*said))
        self._named &= bool(said or base and FIGURE in before)  # "all of the RM2,500.00" says more than whose it is
        return kept or facts

    def _says(self, fact: Fact, text: str, index: int) -> tuple[bool, bool] | None:
        """Whether the statement around a difference calls its larger side the larger one, or None when it does not weigh
        exactly these two; and whether the figure stands in that very statement, not right after it (", by RM50.00")."""
        larger, smaller = _SIDES[fact.kind]
        starts = [0, *(found.end() for found in _BREAK.finditer(text, 0, index))]
        end = next((found.start() for found in _BREAK.finditer(text, index)), len(text))
        for start in reversed(starts[-2:]):
            if _HYPOTHETICAL.search(text, start, end) or _NOT_SO.search(text, start, end):
                return None
            order = ""
            for found in _COMPARES.finditer(text, start, end):
                word = found.lastgroup
                sides = self._stands_for(found.start(), fact) if word == "token" else {word}
                if word in _SIGNS:
                    order += _SIGNS[word]
                elif larger in sides or smaller in sides:
                    order += "a" if larger in sides else "b"
                elif word == "name" or text[found.start()] == MONTH:
                    order += "x"
                elif word != "token" and not (word == "spending" and larger in ("now", "before")):
                    return None  # something else is weighed here
            said = _LARGER.search(order)
            if said:
                return ((said.group("way") or said.group("zh_way")) == "+") == ((said.group("than") or said.group("zh_than")) == "b"), start == starts[-1]
            if "+" in order or "-" in order:
                return None
        return None

    def _plainly(self, fact: Fact, text: str, index: int) -> bool:
        """Whether the words around a figure leave no doubt about the direction of a difference; what is no difference has none."""
        if fact.kind not in _PLAINLY or fact.unit != MONEY:
            return True
        said = self._says(fact, text, index)
        if said:
            return all(said)
        start = max((found.end() for found in _BREAK.finditer(text, 0, index)), default=0)
        end = next((found.start() for found in _BREAK.finditer(text, index)), len(text))
        weighed = {found.lastgroup for found in _COMPARES.finditer(text, start, end)}
        if "than" in weighed and weighed & set(_SIDES[fact.kind]):
            return False  # one of the two is compared, and code cannot tell with what
        if fact.kind in (UP, DOWN) and any(self._stands_for(place, fact) == {"before"} and not _COMPARED.search(text[:place]) for place in range(start, end) if text[place] == MONTH):
            return False  # "last month was RM50.00 more": of the other month
        if fact.kind in (LEFT, SPARE) and _STILL_THERE.search(text, start, end):
            return not _TOO_FAR.search(text, start, end)
        touching = (next((allowed for words, allowed, _ in rows if words.search(part)), frozenset()) for rows, part in ((_BEFORE, text[start:index]), (_AFTER, text[index + 1:end])))
        return any(fact.kind in allowed and allowed <= _PLAINLY[fact.kind] for allowed in touching)

    def _stands_for(self, place: int, fact: Fact) -> set[str]:
        """The sides that a month or another amount stands for: "RM50.00 less than the RM900.00 that came in"."""
        token = self._tokens[place]
        if isinstance(token, str):
            return {"now"} if self.now and _same_month(token, self.now) else {"before"} if self.earlier and _same_month(token, self.earlier) else set()
        own = [one for one in token.facts if one.unit == MONEY and (one.names == fact.names or one.kind == INCOME)]
        return {_STANDS_FOR[one.kind] for one in own if one.kind in _STANDS_FOR} | {side for one in own if one.kind == SPENT for side in (("spending", "now") if one.month == self.now else ("before",))}

    @staticmethod
    def _others_paid(before: str, after: str) -> bool:
        """Whether the words touching what is over or missing say that other money pays for it, or that the income does not."""
        covers, covered, said = _COVERS.search(before), _IS_COVERED.match(after), []
        if covers:
            said.append(_SENTENCE_PART.split(before[:covers.start()])[-1] + covers.group(0))
        if covered and not _STILL_THERE.search(covered.group("between")):  # not "the RM215.81 left over came from spending less"
            said.append(covered.group(0))
        return any(not _AN_INCOME.search(words) or bool(_BUT_NOT.search(words)) for words in said)

    def _given_to(self, text: str, names: dict[int, frozenset[str]], index: int) -> tuple[frozenset[str] | None, bool, bool]:
        """The names the words around a figure give it to, whether they come after it, and whether they
        are only what something is compared with ("than Rent")."""
        after = _GIVEN_TO.match(text[index + 1:])
        if after:
            return names[index + after.end()], True, False
        for place in sorted((place for place in names if place < index), reverse=True):
            between = text[place + 1:index]
            if not _TOUCHING.fullmatch(between):
                breaks = list(_BREAK.finditer(between))
                if breaks and not _CARRIED.match(between[breaks[-1].start():]) and not _TOPIC.search(text[:place]):
                    return None, False, False
                if _EVERYTHING.search(_OBJECT_YOU.sub("", between)) and not _TOPIC.search(text[:place]):
                    return None, False, False
            return names[place], False, bool(_COMPARED_NAME.search(text[:place]))
        return None, False, False

    def _owner(self, facts: list[Fact], text: str, names: dict[int, frozenset[str]], index: int, base: bool, topic: Topic, plain: bool) -> list[Fact]:
        """The facts of the category or goal the figure is given to."""
        said, comes_after, compared = (None, False, False) if base else self._given_to(text, names, index)
        after = text[index + 1:]
        if said:
            free = not said - self.goals or comes_after
            kept = [fact for fact in facts if _overlap(fact.names, said) or (not fact.names and free and (
                not comes_after or not said - self.goals or fact.kind in (LEFT, SPARE, INCOME, SET_ASIDE)))]
            if not kept and compared and any(_overlap(fact.names, name) for fact in facts for name in names.values()):
                # "Food costs more than Rent does: RM353.20 versus RM350.00": first name, first amount.
                owners = [figure.facts[0].names for place, figure in sorted(self._tokens.items()) if text[place] == FIGURE and figure.facts[0].names]
                said_in_order = [self._tokens[place] for place in sorted(names)]
                if len(owners) != len(said_in_order) or not all(map(_overlap, owners, said_in_order)):
                    self._doubt("wrong_category")
            elif not kept:
                self._against("wrong_category", facts, plain=plain, names=said)
            self._named &= any(_overlap(fact.names, said) for fact in kept)
            if comes_after and said <= self.goals and kept and all(not fact.names and fact.kind in (SPENT, INCOME, LIMIT, OVER, SHORT, UP, DOWN) for fact in kept) and not (_SUGGESTS.search(text) or _MAYBE.search(text)):
                self._doubt("wrong_category")  # "your income sits in the Laptop goal"
            return kept or facts
        if _TOTAL_BEFORE.search(text[:index]) or _TOTAL_AFTER.match(after) or not names and not topic and _IN_TOTAL.match(after):
            kept = [fact for fact in facts if not fact.names]
            if not kept:
                self._against("wrong_category", facts, plain=plain, names=frozenset())
            return kept or facts
        # Nobody is named beside it: it belongs to what the sentence or the text is about, or code cannot tell.
        near = frozenset(topic).union(*names.values())
        kept = [fact for fact in facts if not fact.names or _overlap(fact.names, near) or fact.names <= self.goals]
        if not kept and len({fact.names for fact in self.facts if fact.names}) > 1:  # with one name there is nothing to mix up
            self._doubt("wrong_category")
        return kept or facts

    def _order(self, text: str, tokens: dict[int, Any]) -> None:
        """"Food and Rent took RM353.20 and RM350.00": the first amount is Food's."""
        for match in _IN_ORDER.finditer(text):
            pairs = zip((place for place in range(match.start(), match.end()) if text[place] == NAME),
                        (place for place in range(match.start(), match.end()) if text[place] == FIGURE))
            for name, figure in pairs:
                owned = [fact for fact in tokens[figure].facts if fact.names]
                if owned and not any(_overlap(fact.names, tokens[name]) for fact in owned):
                    self._against("wrong_category", owned, plain=False, names=tokens[name])

    def _month(self, facts: list[Fact], text: str, tokens: dict[int, Any], index: int, base: bool, plain: bool) -> None:
        """Whether the month the figure is put in is its own."""
        after = _IN_MONTH.match(text[index + 1:])
        said = tokens[index + after.end()] if after else None
        if said is None:
            for place in sorted((place for place in tokens if place < index and text[place] in (MONTH, FIGURE)), reverse=True):
                if text[place] == FIGURE:
                    break
                # "more often than in November: 13 times against 7": the colon leaves the month behind.
                touching = _TOUCHING.fullmatch(text[place + 1:index]) and not re.search(r"[:：]", text[place + 1:index])
                taken = any(text[other] == FIGURE and (own := _IN_MONTH.match(text[other + 1:])) and other + own.end() == place
                            for other in tokens if other < place)
                if not touching and (base or taken or _COMPARED.search(text[:place])):
                    continue
                said = tokens[place]
                break
        dated = [fact for fact in facts if fact.month]
        if len(dated) < len(facts):
            return
        if said is None:
            if self.now and all(fact.month != self.now for fact in facts) and not (_EARLIER.search(text) or any(text[place] == MONTH for place in tokens)):
                self._doubt("wrong_month")
        elif not any(_same_month(said, fact.month) for fact in facts):
            self._against("wrong_month", facts, plain=plain, month=said)

    # ---- 3. More, less, enough ----

    def _comparisons(self, text: str, tokens: dict[int, Any], names: dict[int, frozenset[str]], topic: Topic) -> None:
        """"RM259.80 is below the RM231.82 you need": both amounts are known, so this can be worked out."""
        def value(index: int) -> tuple[Decimal, str] | None:
            values = {(fact.value, fact.unit) for fact in tokens[index].facts}
            return values.pop() if len(values) == 1 else None

        def of_name(index: int) -> tuple[Decimal, str] | None:
            amounts = {self._amount_of.get(name) for name in names[index]}
            return (amounts.pop(), MONEY) if len(amounts) == 1 and None not in amounts else None

        def settle(first: tuple | None, second: tuple | None, way: str, denied: bool) -> None:
            if not first or not second or first[1] != second[1]:
                return
            found = operator_of(first[0], second[0])
            right = {"less": found == LESS, "more": found == GREATER, "enough": found != LESS}[way]
            if right == denied and (found != EQUAL or way == "enough"):
                raise Wrong("wrong_comparison")
            self._read_which = self._read_which or found != EQUAL
        for match in _MEASURED.finditer(text):
            before, after = text[:match.start()], text[match.end():]
            if _HYPOTHETICAL.search(before[max((found.end() for found in _SENTENCE_PART.finditer(before)), default=0):]):
                continue
            way = next(key for key in ("less", "more", "enough") if match.group(key) or match.group("zh_" + key))
            denied = bool(_DENIED.search(before))
            target = _MEASURED_AGAINST.match(after)
            if not target:
                continue
            place = match.end() + target.end() - 1
            if text[place] == FIGURE and {fact.kind for fact in tokens[place].facts} <= {UP, DOWN, OVER, SHORT}:
                continue  # "over by RM53.20", "超出RM53.20": how much, not what it is measured against
            second = value(place) if text[place] == FIGURE else of_name(place)
            asked = _DENIED.sub("", before).rstrip()
            if way != "enough" and asked.endswith(FIGURE) and {fact.kind for fact in tokens[len(asked) - 1].facts} <= _DIFFERENCES:
                continue  # "RM20.00 over your RM100.00 limit": the first amount is the difference itself
            subject = _SUBJECT_BEFORE.search(asked)
            if subject:
                first = value(subject.start()) if text[subject.start()] == FIGURE else of_name(subject.start())
            else:  # "That leftover is below ...", "RM150.00, and that is below ...": the amount the text gave last
                part = _LEAD_IN.sub("", asked[max((found.end() for found in _SENTENCE_PART.finditer(asked)), default=0):])
                earlier = [place for place in tokens if place < len(asked) and text[place] == FIGURE and tokens[place].facts and tokens[place].facts[0].unit == MONEY]
                said = {(fact.value, fact.unit) for fact in (tokens[max(earlier)].facts if earlier else topic.last)}
                first = said.pop() if len(said) == 1 and _POINTS_BACK.match(part) and FIGURE not in part and NAME not in part else None
            settle(first, second, way, denied)
        for match in _ZH_MEASURED.finditer(text):
            if _HYPOTHETICAL.search(text[:match.start()]) or match.group("difference"):
                continue
            first = next((value(place) for place in range(match.start(), max(-1, match.start() - 14), -1) if text[place] == FIGURE and tokens[place].facts
                          and tokens[place].facts[0].unit != COUNT), None)
            place = match.start("second")
            settle(first, value(place) if text[place] == FIGURE else of_name(place), "more" if match.group("more") else "less", False)

    # ---- 4. Rank, rise and fall, over and within ----

    def _claims(self, text: str, tokens: dict[int, Any], names: dict[int, frozenset[str]], topic: Topic) -> None:
        """Rank, up or down, over or within: each has one true answer in the records."""
        sure = not _MAYBE.search(text)
        elsewhere = any(text[place] == MONTH and tokens[place] != self.now and not _COMPARED.search(text[:place])
                        and not (self.now and _same_month(tokens[place], self.now)) for place in tokens)
        self._ranks(text, tokens, names, topic, elsewhere)
        if sure and not elsewhere:
            for match in _MOVED.finditer(text):
                how_much = re.compile(r"[\s了]*(?:(?:by|sebanyak)\s+)?\ue001").match(text, match.end())
                if how_much and not {UP, DOWN} & {fact.kind for fact in tokens[how_much.end() - 1].facts}:
                    continue  # "支出多了RM215.81": more than the income, not more than before
                name = names.get(match.start("name")) if match.group("name") else frozenset()
                if name is None or len(name) > 1:
                    continue
                up = bool(match.group("up") or match.group("was_up"))
                spent, often = self._both(name), self._both(name, count=True)
                each = tuple(amount / count if amount is not None and count else None for amount, count in zip(spent, often))
                # "Food payments went up" can be how many or how much, "were bigger" each of them: wrong when no reading fits.
                readings = [spent] if not match.group("what") else [each, spent] if _OF_ONE.search(match.group(0)) else [often, spent]
                against = [now <= before if up else now >= before for now, before in readings if now is not None and before is not None]
                if against and all(against):
                    raise Wrong("wrong_direction")
                if against and against[0]:
                    self._doubt("wrong_direction")
            for match in _YOU_SPENT.finditer(text):
                got = match.groupdict()
                now, before = self._both(names[match.start("name")] if got["name"] else frozenset())
                more = bool(got["more"] or got["ms_more"] or got["zh_more"])
                if now is not None and before is not None and (now <= before if more else now >= before):
                    raise Wrong("wrong_direction")
        for match in _MONTHS_COMPARED.finditer(text) if sure else ():
            got = match.groupdict()
            first = tokens[next(match.start(part) for part in ("first", "zh_first", "ms_first") if got[part])]
            total_now, total_before = self._both(frozenset())
            if total_now is None or total_before is None or not (_same_month(first, self.now) or _same_month(first, self.earlier)):
                continue
            up = bool(got["up"] or got["zh_up"] or got["ms_up"])
            if (total_now > total_before) != (up == _same_month(first, self.now)):
                raise Wrong("wrong_direction")
        if len(self.ranked) > 1 and _ONLY_ONE.search(text) and not re.search(r"\bnot\b|bukan|不是", text):
            raise Wrong("wrong_rank")
        earned = next((fact.value for fact in self.facts if fact.kind == INCOME and not fact.names), None)
        paid = self._spent.get((frozenset(), self.now)) or next((fact.value for fact in self.facts if fact.kind == SPENT and not fact.names and fact.unit == MONEY), None)
        for words, first_is_more in ((_INCOME_FIRST, True), (_SPENDING_FIRST, False)) if sure and earned is not None and paid is not None else ():
            if words.search(text) and (earned > paid) != first_is_more:
                raise Wrong("wrong_status")
        self._limits(text, names, topic, sure)

    def _places(self, name: str) -> range:
        """The places a category can be given: two that cost the same share theirs."""
        amounts, own = [self._amount_of[other] for other in self.ranked], self._amount_of[name]
        return range(sum(amount > own for amount in amounts) + 1, sum(amount >= own for amount in amounts) + 1)

    def _ranks(self, text: str, tokens: dict[int, Any], names: dict[int, frozenset[str]], topic: Topic, elsewhere: bool) -> None:
        """"Food is number 1 of 6 categories", "Rent is your biggest cost"."""
        if elsewhere or len(self.ranked) < 2:
            return
        for index in (index for index in tokens if text[index] == RANK):
            place, of = tokens[index]
            if of is not None and of != len(self.ranked):
                self._doubt("wrong_rank")  # it may count something else
                continue
            near = [names[at] for at in sorted(names, key=lambda at: (at > index, abs(at - index)))]
            owner = near[0] if near else frozenset(topic)
            if len(owner) == 1 and (of is not None or _IN_A_LIST.search(text)) and owner <= set(self.ranked):
                if place not in self._places(next(iter(owner))):
                    raise Wrong("wrong_rank")
        for match in _LARGEST.finditer(text):
            place = text.index(NAME, match.start(), match.end())
            if len(names[place]) == 1 and not _NOT_THE_FIRST.search(text) and RANK not in text and names[place] <= set(self.ranked) and 1 not in self._places(next(iter(names[place]))):
                raise Wrong("wrong_rank")
        for match in _NOTHING_ABOVE.finditer(text):
            owner = names[text.index(NAME, match.start())]
            if len(owner) == 1 and owner <= set(self.ranked) and 1 not in self._places(next(iter(owner))):
                self._doubt("wrong_rank")
        for match in _IS_SMALLEST.finditer(text):
            owner = names[match.start()]
            if len(owner) == 1 and owner <= set(self.ranked) and len(self.ranked) not in self._places(next(iter(owner))) and not _NOT_THE_FIRST.search(text) and RANK not in text:
                raise Wrong("wrong_rank")

    def _limits(self, text: str, names: dict[int, frozenset[str]], topic: Topic, sure: bool) -> None:
        """A limit or budget that is said to be passed, kept or missing."""
        def has(kind: str, owner: frozenset[str]) -> bool:
            return any(fact.kind == kind and fact.names == owner for fact in self.facts)
        for match in _STATUS_ELSEWHERE.finditer(text):
            owner = names[match.start("name")]
            if has(LIMIT, owner) and bool(match.group("over")) != has(OVER, owner):
                raise Wrong("wrong_status")
        for match in _STATUS.finditer(text) if sure else ():
            named = next((names[match.start(part)] for part in ("of", "name") if match.group(part)), None)
            # "You crossed the limit" may be about the whole budget or about the category in question.
            owners = [named] if named else [frozenset(), *(frozenset({name}) for name in topic)]
            if match.group("name") and not match.group("of") and str(match.group("whose")).strip().casefold() == "your":
                owners.append(frozenset())  # "Food is over your budget"
            status = {has(OVER, owner) for owner in owners if has(LIMIT, owner)}
            if status and bool(match.group("over")) not in status:
                raise Wrong("wrong_status")
        missing = _NO_LIMIT.search(text)
        if missing:
            owner = next((names[place] for place in sorted(names, key=lambda place: abs(place - missing.start()))), frozenset(topic))
            overall = not owner and any(missing.group(word) for word in ("budget", "ms_budget", "zh_budget"))
            if (overall or len(owner) == 1) and has(LIMIT, owner):
                raise Wrong("wrong_status")
        denied = _NOT_SHOWN.search(text)
        if denied:  # only what the same part of the sentence speaks of can be meant
            start = max((found.end() for found in _SENTENCE_PART.finditer(text, 0, denied.start())), default=0)
            part = text[start:next((found.start() for found in _SENTENCE_PART.finditer(text, denied.end())), len(text))]
            if not _ASKS_WHY.search(part) and any(words.search(part) and kind != self._estimated and any(fact.kind == kind for fact in self.facts) for words, kind in _HELD_KINDS):
                self._doubt("said_to_be_missing")

    # ---- 5. Steps that can no longer be taken ----

    def _steps(self, text: str, tokens: dict[int, Any], names: dict[int, frozenset[str]], topic: Topic, advice: bool) -> None:
        """Money already spent cannot be brought back, and more than is left cannot be put aside this month."""
        if _LATER.search(text) or _GIVEN_UP.search(text) or any(text[place] == MONTH and self.now and _later_month(tokens[place], self.now) for place in tokens):
            return
        if _KEEP_WITHIN.search(text):
            limits = [fact for index in tokens if text[index] == FIGURE for fact in tokens[index].facts if fact.kind == LIMIT]
            owners = [fact.names for fact in limits] or ([names[place] for place in names] or [frozenset(topic)] if _A_LIMIT.search(text) else [])
            passed = [any(fact.kind == OVER and fact.names == owner for fact in self.facts) for owner in owners]
            if passed and all(passed):
                if limits or MONTH in text:
                    raise Wrong("no_longer_possible")
                self._doubt("no_longer_possible")  # it may be meant for another month
        # What is left of the income is money that is there; what is left of a budget is only room in a plan.
        money = [fact for fact in self.facts if fact.kind == SPARE and fact.month and not fact.names] or [
            fact for fact in self.facts if fact.kind == LEFT and not fact.names and any(other.kind == INCOME for other in self.facts)]
        left = max(money[0].value, Decimal(0)) if money and self.goals else None
        if left is not None and (advice or _SUGGESTS.search(text)) and _PUT_ASIDE.search(text) and _FROM_THE_REST.search(text):
            wanted = [fact.value for index in tokens if text[index] == FIGURE for fact in tokens[index].facts if fact.unit == MONEY and fact.kind in (SET_ASIDE, TO_GO, TARGET)]
            if wanted and min(wanted) > left:
                raise Wrong("no_longer_possible")

    def _both(self, name: frozenset[str], *, count: bool = False) -> tuple[Decimal | None, Decimal | None]:
        """What was spent (or how often) now and in the period before."""
        if not self.earlier:
            return None, None
        if count:
            found = {fact.month: fact.value for fact in self.facts if fact.unit == COUNT and fact.names == name}
            return found.get(self.now), found.get(self.earlier)
        now, before = self._spent.get((name, self.now)), self._spent.get((name, self.earlier))
        if (frozenset(), self.earlier) in self._spent and before is None and now is not None:
            before = Decimal(0) if any(month == self.earlier and owner for owner, month in self._spent) else None
        return now, before

    # ---- A stated reason: only the check by meaning can judge it ----

    @staticmethod
    def _reason_is_not_recorded(text: str) -> str | None:
        """Prices are in no record, so they are never a reason; whether anything else is one, only its meaning tells."""
        cause, named, told = _CAUSE.search(text), _REASON_IS.search(text), _IS_THE_REASON.search(text)
        if cause and _NOT_SHOWN.search(text[:cause.start()]) or _PERHAPS.search(text):
            return None  # "the records can't tell whether it is because of ...", "maybe because ...": no reason is claimed
        reasons = [text[found.end():] for found in (cause, named) if found] + ([told.group("what")] if told else [])
        if any(_NOT_RECORDED.search(reason) for reason in reasons):
            return "never recorded"
        if _NOT_RECORDED.search(text) and not (_NOT_SHOWN.search(text) or _SUGGESTS.search(text) or _MAYBE.search(text)):
            return "unclear"  # "Food got more expensive at the shops": said, but in no record
        if cause and not _RECORDED.search(text, cause.end()) or told and not _RECORDED.search(told.group("what")) and not _POINTS_BACK.match(told.group("what")):
            return "unclear"
        return None

    def _without_reason(self, sentence: str, topic: Topic, advice: bool) -> str | None:
        """"Food rose by RM148.20" from "Food rose by RM148.20 because prices went up"."""
        cause = _CAUSE.search(sentence)
        return self._front(sentence, cause.start(), topic, advice) if cause else None

    def without_words(self, sentence: str, *words: str) -> str | None:
        """What stays of a sentence without the part that holds these words: the whole statement before it, the
        whole statement after it, or both. None when neither is whole and right."""
        spans = [quoted_span(_LABEL.sub("…", one), sentence) for one in words]
        if not spans or None in spans:
            return None
        span = min(start for start, _ in spans), max(end for _, end in spans)
        topic, advice = self._seen.get(sentence, (Topic(), False))
        joints = [found.start() for found in _JOINT.finditer(sentence) if found.start() <= span[0]]
        before = next(filter(None, (self._front(sentence, joint, topic, advice) for joint in reversed(joints))), None)
        after = next(filter(None, (self._rest(sentence, joint.end(), topic, advice) for joint in _TURN.finditer(sentence, span[1]))), None)
        return ("" if re.search(r"[\u4e00-\u9fff]", sentence) else " ").join(filter(None, (before, after))) or None

    def _front(self, sentence: str, end: int, topic: Topic, advice: bool) -> str | None:
        """What stays of a sentence without its end: a whole statement that is right and in no doubt, or nothing."""
        start = _LOOSE_END.sub("", sentence[:end])
        # "This happened", "The rise is" and "If you look at Food" say nothing without their end.
        if _OPEN_END.search(start) or not self._is_whole(start, topic, advice):
            return None
        return start + ("。" if re.search(r"[\u4e00-\u9fff]", start) else ".")

    def _rest(self, sentence: str, start: int, topic: Topic, advice: bool) -> str | None:
        """What stays of a sentence without its beginning, by the same measure: a statement of its own with a recorded figure."""
        rest = _LEAD_IN.sub("", sentence[start:]).strip()
        if _LEANS_BACK.match(rest) or not _STATES.search(rest) or not self._is_whole(rest, topic, advice) or FIGURE not in self._read(rest)[0]:
            return None
        return rest[:1].upper() + rest[1:]

    def _is_whole(self, part: str, topic: Topic, advice: bool) -> bool:
        words = len(re.findall(r"[^\W\d_]{2,}|\{\{", part)) > 1 or len(re.findall(r"[\u4e00-\u9fff]", part)) > 1
        if not words or _HALF.search(part) or any(part.count(one) != part.count(other) for one, other in ("()", "（）", "“”", "「」", "[]")) or part.count('"') % 2 or part.count("**") % 2:
            return False
        known = part in self.doubts
        # It must not be wrong itself, or need the check as well.
        return self.examine(part, topic, advice)[0] is None and bool(_ABOUT_RECORDS.search(self._read(part)[0])) and (known or not self.doubts.pop(part, None))

    # ---- What the check by meaning holds against a sentence ----

    def objection(self, sentence: str, why: str, words: str, fact: str = "", says: str = "", money: str = "") -> str | None:
        """Why a complaint about these words does not hold, or None when code cannot show that. The record
        fact it names may say the very same as the figure beside the words; a careful guess claims nothing;
        and where every figure is recognised and nothing else is said, there is nothing to contradict."""
        told, text, starts = self._told(sentence)
        plain = _LABEL.sub(lambda label: "[" + FIELD * (len(label.group(0)) - 2) + "]", told)
        span = quoted_span(_LABEL.sub("…", words), plain) or quoted_span(words, told)
        if why in ("opposite", "impossible") and sentence in self.proven:
            return "recognised"
        if why == "balance" and span and self.doubts.get(sentence) not in AMOUNT_DOUBTS and self._is_recorded_money(plain, text, starts, span, money):
            return "a recorded amount"
        if why in ("invented", "balance") and span:
            parts = [(found.start(), found.end()) for found in _SENTENCE_PART.finditer(plain)]
            start, end = max((after for _, after in parts if after <= span[0]), default=0), next((before for before, _ in parts if before >= span[1]), len(plain))
            opening = plain[max((after for before, after in parts if after < start), default=0):start]
            if _PERHAPS.search(plain[start:end]) or _PERHAPS.search(opening) and len(re.findall(r"\w+", opening)) < 3:
                return "a careful guess"
        if why == "opposite" and fact and span and self.doubts.get(sentence) not in AMOUNT_DOUBTS:
            subject, _, _ = fact.partition(":")
            names = self._called_in(subject) if ":" in fact else frozenset()
            quoted = quoted_span(says, fact) if says else None
            states = frozenset().union(*(kinds for pattern, kinds in _FACT_SAYS for found in pattern.finditer(fact) if quoted is None or found.start() < quoted[1] and found.end() > quoted[0]))
            # The figures of the disputed statement: in the words themselves or, when the fact is quoted, beside them.
            near = []
            for index in (place for place, letter in enumerate(text) if letter == FIGURE):
                start, end = starts[index:index + 2]
                gap = plain[end:span[0]] if end <= span[0] else plain[span[1]:start] if start >= span[1] else None
                if gap is None or quoted and (not _BREAK.search(gap) or re.fullmatch(r"[\s:：(（]*", gap)):
                    near += [(one, index) for one in self._tokens[index].facts if one.names == names]
            now, before = self._both(names, count=True) if names else (None, None)
            often = "more often" if now and before and now > before else "less often" if now and before and now < before else None
            signs = {_SIGNS[found.lastgroup][0] for found in _COMPARES.finditer(plain, *span) if found.lastgroup in _SIGNS}
            often = often if signs - {"="} == {"+" if often == "more often" else "-"} else None
            agree = any(one.kind in states and self._plainly(one, text, index) or one.unit == COUNT and often in states for one, index in near)
            words = text[max(place for place, start in enumerate(starts) if start <= span[0]):next(place for place, start in enumerate(starts) if start >= span[1])]
            if agree and self._one_statement(words) and not any(_OPPOSITE.get(one.kind) in states for one, _ in near):
                return "the fact says the same"
        return None

    def _is_recorded_money(self, plain: str, text: str, starts: list[int], span: tuple[int, int], money: str) -> bool:
        """Whether disputed words only name what is left of the recorded income or the budget. The check says itself that they
        do, and the amount in them is just that; or the statement around the amount holds no other word: "leaving only
        RM50.00 unspent". An amount alone vouches for nothing: "RM50.00 in your bank account" says more."""
        for index in (place for place, letter in enumerate(text) if letter == FIGURE):
            if plain[span[1]:starts[index]].strip() or plain[starts[index + 1]:span[0]].strip():
                continue  # neither in the disputed words nor touching them
            kinds = {fact.kind for fact in self._tokens[index].facts}
            if kinds and kinds <= _RECORDED_MONEY.get(money, frozenset()):
                return True
            start = max((found.end() for found in _BREAK.finditer(text, 0, index)), default=0)
            end = next((found.start() for found in _BREAK.finditer(text, index)), len(text))
            named = {found.lastgroup for found in _COMPARES.finditer(text, start, end)}
            # Room in a budget is no money unless the budget is named; what is left of the income is.
            if (kinds == {SPARE} and "limit" not in named or kinds == {LEFT} and "limit" in named) and self._only_figures(text[start:end]) and all(self._plainly(fact, text, index) for fact in self._tokens[index].facts):
                return True
        return False

    @staticmethod
    def _one_statement(words: str) -> bool:
        """Whether disputed words make no second statement beside the one about their figure, as in "you earned enough, RM50.00
        over". What is said about the month it is compared with belongs to it."""
        others = [part for part in _BREAK.split(words) if _A_WORD.search(part) and FIGURE not in part]
        strange = [part for part in others if not (MONTH in part or _OF_THAT_MONTH.match(part)) or any(found.lastgroup != "token" for found in _COMPARES.finditer(part))]
        return len(strange) <= (FIGURE not in words)

    # ---- Two amounts in one sentence, whatever words stand between them ----

    def two_amounts(self, sentence: str, meanings: dict[str, str] | None = None, *, before: str = "") -> list[tuple[str, str, str]]:
        """The pairs of amounts in a sentence that the records weigh against each other, such as the same spending in two
        months, when code did not read itself which one is called larger: what each amount is, and which one it is in
        truth (">" for the first). The check by meaning says what the sentence claims; code knows whether that is so.
        With the sentence ``before`` it: the pairs of one amount in each, as in "November was RM50.00. December has passed it"."""
        if sentence in self.weighed:
            return []
        try:
            border = len(self._read(before, True)[0]) if before else 0
        except Wrong:
            return []
        _, text, _ = self._told(f"{before} {sentence}" if before else sentence, meanings)
        amounts, found = [(place, self._tokens[place].facts) for place, letter in enumerate(text) if letter == FIGURE and self._tokens[place].facts and self._tokens[place].facts[0].unit == MONEY], []
        for number, (place, facts) in enumerate(amounts):
            for other, others in amounts[number + 1:]:
                values = {fact.value for fact in facts}, {fact.value for fact in others}
                if before and not place < border <= other or not any(self._are_two_sides(one, two) for one in facts for two in others) or max(map(len, values)) > 1:
                    continue
                whole = _PART_OF.match(text[place + 1:]) or _AGAINST.match(text[place + 1:])
                if not (whole and place + whole.end() == other):  # "RM600.00 of RM2,500.00" calls neither the larger one
                    first, second = values[0].pop(), values[1].pop()
                    found.append((*(self._label(self._original.get(at), self._tokens[at], meanings or {}) for at in (place, other)), ">" if first > second else "<" if first < second else "="))
        return found

    def _are_two_sides(self, one: Fact, two: Fact) -> bool:
        """Whether two amounts are the two sides of a difference: income and spending, a limit and what was spent, two months."""
        if one.kind == two.kind == SPENT:
            return one.names == two.names and {one.month, two.month} == {self.now, self.earlier} and None not in (one.month, two.month)
        if one.month and two.month and one.month != two.month:
            return False
        kinds = {one.kind, two.kind}
        return kinds == {INCOME, SPENT} and not one.names | two.names or kinds in ({LIMIT, SPENT}, {TARGET, SAVED}) and one.names == two.names

    # ---- The same reading for the check by meaning ----

    def labelled(self, sentence: str, meanings: dict[str, str] | None = None) -> str:
        """The sentence as the check by meaning gets it: what every amount, count, share and place is, never
        the figure itself. A figure that stands in no record is only called an amount or a number there."""
        return self._told(sentence, meanings)[0]

    def _told(self, sentence: str, meanings: dict[str, str] | None = None) -> tuple[str, str, list[int]]:
        """The same, with the text as code read it and the place where each of its characters begins in the told sentence."""
        try:
            text, tokens = self._read(sentence, True)
        except Wrong:
            return _TYPED_MONEY.sub("RM[number]", _PLACEHOLDER.sub("[an amount]", sentence)), "", [0]
        self._tokens, told, starts = tokens, "", []
        for index, letter in enumerate(text):
            starts.append(len(told))
            stood, piece = self._original.get(index), letter
            if index in tokens and letter == FIGURE:
                piece = f"[{self._label(stood, tokens[index], meanings or {})}]"
            elif index in tokens and letter == NAME:
                piece = stood if isinstance(stood, str) else " and ".join(sorted(tokens[index]))
            elif index in tokens and letter == MONTH:  # a date is no amount, and says more than "[number]"
                piece = f"[{stood}]" if re.search(r"\d", stood) else stood
            elif index in tokens:
                piece = "[its place in the order]" if letter == RANK else f"[{getattr(stood, 'meaning', 'a fact')}]"
            told += piece
        return told, text, [*starts, len(told)]

    def _label(self, stood: Any, figure: _Figure, meanings: dict[str, str]) -> str:
        if not isinstance(stood, str):
            return meanings.get(stood.name) or getattr(stood, "meaning", None) or (called(stood.fact) if stood.fact else "an amount")
        if all(fact.kind == OTHER for fact in figure.facts):
            return "an amount the user wrote" if any(fact.value in self.stated for fact in figure.facts) else "an example"
        found = list(dict.fromkeys(called(fact) for fact in figure.facts if fact.kind != OTHER))
        return " or ".join(found) if len(found) < 4 else "a figure in the records"


def amounts_match_records(content: str, tool_records: Iterable[Any], *, today: date | None = None, about: str | None = None) -> bool:
    """Whether no sentence of a text contradicts the records. No check by meaning follows here."""
    return not KeptText.read(content).checked(RecordCheck(tool_records, today=today, about=about, strict=True).examine).removed
