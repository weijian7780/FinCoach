"""PaddleOCR adapter and deterministic Malaysian receipt parser.

The OCR model is imported lazily so FastAPI can start and unit tests can run
without loading several hundred megabytes of model files.
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import unicodedata
from difflib import get_close_matches
from statistics import median
from dataclasses import dataclass
from datetime import date, datetime
from functools import lru_cache
from time import perf_counter
from typing import Any, NamedTuple
from zoneinfo import ZoneInfo

from app.receipt_category import BUILTIN_NAMES, classify_category

LOGGER = logging.getLogger("uvicorn.error")
_OCR_INFERENCE_LOCK = threading.Lock()


@dataclass(frozen=True)
class OCRLine:
    text: str
    confidence: float | None
    boxes: tuple[tuple[int, int, int, int], ...] = ()


class OCRLines(list[OCRLine]):
    """Rows plus the upright image used by Paddle, without another OCR pass."""

    verification_image: bytes | None = None
    orientation: int | None = None


# One whole printed amount: "1,234.50", "1234.50" or "12,50". A number whose commas
# or dots do not fit is refused whole, never read from its last digits.
_NUMBER = r"(?:\d{1,3}(?:,\d{3})+\.\d{2}|\d{1,6}[.,]\d{2})"
_AMOUNT = re.compile(r"(?<!\d)(?<!\d[.,])(?<!\d,\s)(?:RM\s*)?((?:-(?=RM))?(?:(?<=-)RM\s*)?[+-]?\s*"
                     + _NUMBER + r")(?!\d)(?![.,]\d)", re.IGNORECASE)
# Currencies other than ringgit: every ISO code, every currency symbol and the usual words.
# A bare "$" counts too, as it does for the image reader.
_ISO_CODES = (
    "AED AFN ANG AOA ARS AUD AWG AZN BBD BDT BGN BIF BMD BND BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY CRC CVE CZK DJF DKK DOP "
    "DZD EGP ERN ETB EUR FJD FKP GBP GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS "
    "KHR KMF KPW KRW KWD KYD KZT LBP LKR LRD LSL LYD MDL MGA MKD MMK MNT MRU MUR MVR MWK MXN MZN NAD NGN NIO NOK NPR NTD "
    "NZD OMR PAB PGK PHP PKR PLN PYG QAR RMB RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SRD SSP STN SYP SZL THB TJS TMT TND TRY TTD "
    "TWD TZS UAH UGX USD UYU UZS VES VND VUV WST XAF XCD XOF XPF YER ZAR ZMW ZWL").split()
# These are also words or product names ("PEN 5.00", "RON 95", "SDN BHD"), so they mean
# money only right beside the amount of a total or payment row.
_WORD_CODES = "AMD BAM BOB COP CUP GEL LAK MAD MOP PEN RON SOS TOP".split()
_SYMBOLS = "".join(chr(point) for point in range(0xA2, 0x20D0) if unicodedata.category(chr(point)) == "Sc")
# "(?<![A-Za-z])" instead of a word boundary, so that "12.30SGD" counts as well.
_SURE_CURRENCY = (r"(?:(?<![A-Za-z])(?:" + "|".join(_ISO_CODES) + r")(?![A-Za-z])|(?<![A-Za-z])R[ps](?![A-Za-z])\.?"
                  r"|(?:(?<![A-Za-z])(?!RM\$)[A-Z]{1,3})?\$|人民[币幣]|[新美港欧歐日韩韓台][币幣元]|美金|泰[铢銖]|[" + _SYMBOLS + r"])")
_CURRENCY_NAMES = (r"(?:(?:us|singapore|australian|canadian|hong\skong)\s)?dollars?|euros?|baht|rupiah|rupees?|yen|yuan|won|pounds?|"
                   r"pesos?|dong|riyals?|dirhams?|francs?")
_WORD_CURRENCY = r"(?<![A-Za-z])(?:" + "|".join(_WORD_CODES) + r")(?![A-Za-z])"
_RINGGIT_LABEL = r"(?:(?:RM|MYR|Ringgit(?:\sMalaysia)?)(?![A-Za-z])|令吉|零吉|[马馬][币幣])"
_FOREIGN = re.compile(_SURE_CURRENCY, re.IGNORECASE)
_RINGGIT = re.compile(r"(?<![A-Za-z])" + _RINGGIT_LABEL, re.IGNORECASE)
_TOTAL_LABEL = re.compile(r"(?P<ringgit>(?<![A-Za-z])" + _RINGGIT_LABEL + r")|" + _SURE_CURRENCY + "|" + _WORD_CURRENCY +
                          r"|(?<![A-Za-z])(?:(?<!SDN )(?<!SDN\. )BHD|kr|" + _CURRENCY_NAMES + r")(?![A-Za-z])", re.IGNORECASE)
_ITEM_LABEL = re.compile(r"(?P<ringgit>(?<![A-Za-z])" + _RINGGIT_LABEL + r")|" + _SURE_CURRENCY + r"|(?P<word>" + _WORD_CURRENCY + ")", re.IGNORECASE)
# An amount together with the label that belongs to it, to leave only the product name.
_LABELLED_AMOUNT = re.compile(r"(?:(?:\bMYR(?![A-Za-z])|" + _SURE_CURRENCY + r")\s*\(?)?" + _AMOUNT.pattern + r"(?:\s?\)?\s?(?:" + _RINGGIT_LABEL + "|" + _SURE_CURRENCY + r"))?", re.IGNORECASE)
# A row that names the receipt's currency without a price: "Currency: SGD", "Price (USD)".
_NAMED_CURRENCY = re.compile(_SURE_CURRENCY + r"|(?<![A-Za-z])(?:" + _CURRENCY_NAMES + r")(?![A-Za-z])", re.IGNORECASE)
_NOTICE_WORD = re.compile(r"\b(?:currency|mata\s?wang|prices?|amounts?|total|harga|jumlah)\b", re.IGNORECASE)
_NOT_A_NOTICE = re.compile(r"\b(?:accept\w*|exchang\w*|changer|rates?|welcome|kadar|tukar\w*|terima|buy|sell|we)\b", re.IGNORECASE)
# An explicit field may name any code, also one that is a word elsewhere: "Currency: BHD", "Price (PEN)".
_ANY_CODE = r"(" + "|".join([*_ISO_CODES, *_WORD_CODES, "BHD"]) + r")(?![A-Za-z])"
_CURRENCY_FIELD = re.compile(r"\b(?:currency(?:\s+code)?|mata\s?wang)\b\W*" + _ANY_CODE + r"|(?:\(\s*|\bin\s+)" + _ANY_CODE, re.IGNORECASE)
_MINUS_SIGNS = str.maketrans("\u2212\ufe63\uff0d", "---")
_BRACKETS = str.maketrans("[]{}", "()()")
_LONG_DASHES = str.maketrans("\u2010\u2011\u2012\u2013\u2014", "-----")
# Parts of a bill that are printed beside the total but are not the total.
_COMPONENT = re.compile(
    r"\b(?:tax|gst|sst|vat|cukai|levy|service|servis|perkhidmatan|svc|chg|caj|surcharge|disc(?:ounts?)?|diskaun|sav(?:e|ed|ings?)|"
    r"jimat|rounding|pembundaran|rebates?|vouchers?|points?|mata|rewards?|ganjaran|deposit|tips?|delivery|penghantaran|fees?|"
    r"packag\w*|commission|penalty|donation)\b", re.IGNORECASE)
_TENDER = re.compile(r"\b(?:cash|tunai|change|baki|tender(?:ed)?|visa|mastercard|amex|card|debit|duitnow|ewallet|e-wallet)\b", re.IGNORECASE)
# "TOTAL SERVICE CHARGE 1.23" is a total of something else; "TOTAL INCL. SERVICE CHARGE 13.53" is the bill.
_AFTER = re.compile(r"\b(?:after|less|selepas|nett?|incl\w*|termasuk|with|plus|dengan)\b", re.IGNORECASE)
_TOTAL_NAME = re.compile(r"(?<!sub)(?<!sub )(?<!sub-)\b(?:total|jumlah(?!\s+kecil)|amount|amaun|(?:balance|amount)\s+due)\b", re.IGNORECASE)
# Every word that may stand in the name of the payable total. "TOTAL WEIGHT 3.50" has another one.
_BILL_WORDS = frozenset(
    "a after all amaun amount amt an and applicable at away balance bayar bayaran before bersih besar bil bill billing by caj charge "
    "charged charges collected dibayar dine dining due eat final for genap grand gross harga hingga if in incl included includes including "
    "inclusive invois invoice is item items jualan jumlah kena keseluruhan less meal myr nett net nett no nos now of off online order orders "
    "our out outstanding owed owing paid pay payable payment payments pcs perlu plus price product products purchase purchases qty quantity "
    "receipt ringgit rm rounded sale sales selepas semua take takeaway the this to today total transaction txn unit units value with your "
    "fare tambang parking cost kos transfer transferred you have successful successfully completed grandtotal nettotal totalamount untuk "
    "dengan termasuk akhir barang gst sst tax vat rn rh rw".split())  # the last three are misread "RM"
# A row that starts like a card payment, and the words that may stand in it: "VISA PAYWAVE XXXX1234".
_PAYMENT = re.compile(r"\W*(?:visa|master\s?card|amex|american\s+express|card\s+payment|paid\s+amount|amount\s+(?:paid|charged))\b", re.IGNORECASE)
_PAYMENT_WORDS = _BILL_WORDS | frozenset(
    "visa master mastercard amex american express card kad credit kredit debit paywave paypass wave pass contactless chip pin tap tapped "
    "insert inserted swipe swiped ending approved approval auth authorised authorized code ref reference trace terminal tid mid batch via "
    "account acct number last digits".split())
# What a number counts when it is not money: "4.00 KG", "120.00 POINTS", "14.80 / KG".
_MEASURE = r"(?:kgs?|gms?|grams?|mg|litres?|liters?|ltrs?|ml|km|hours?|hrs?|jam)"
_COUNT = r"(?:pcs?|pieces?|units?|items?|points?|pts|mata|pax|barang|biji|bungkus|packs?|bags?|qty|products?|nights?|tickets?|[gl])"
_MEASURED = re.compile(r"\s?" + _MEASURE + r"\b", re.IGNORECASE)
_COUNTED = re.compile(r"\s?" + _COUNT + r"\b(?!\W*\d)", re.IGNORECASE)
_PER_UNIT = re.compile(r"\s?(?:/|per\b)\s?(?:" + _MEASURE + "|" + _COUNT + r")\b", re.IGNORECASE)
_QUANTITY = re.compile(_NUMBER + r"\s?(?:(?:/|per\b)\s?)?(?:" + _MEASURE + "|" + _COUNT + r")\b", re.IGNORECASE)
_REFUND = re.compile(
    r"\b(?:refund(?:s|ed)?|credit\s+note|nota\s+kredit|bayaran\s+balik|pemulangan|reversal|reversed|"
    r"(?:sales?|goods|merchandise|purchase)\s+return(?:s|ed)?|return(?:ed)?\s+(?:sales?|receipt|slip|transaction|items?|goods))\b", re.IGNORECASE)
# A cancellation of the whole sale, or of one product on a bill that is still payable: "VOID TEA 3.00".
_CANCEL_WORD = r"(?:void(?:ed)?|cancel(?:l?ed|lation)?|(?:di)?batal(?:kan)?|pembatalan)"
_SALE_WORD = r"(?:transaction|txn|trx|transaksi|sales?|jualan|receipt|resit|bill|bil|order|pesanan|invoice|invois|payment|bayaran|all|semua)"
_CANCEL = re.compile(r"\b" + _CANCEL_WORD + r"\b", re.IGNORECASE)
_CANCELLED_SALE = re.compile(r"\b" + _SALE_WORD + r"\s+(?:(?:has|have|had|is|was|been|telah)\s+)*" + _CANCEL_WORD + r"\b|"
                             r"\b" + _CANCEL_WORD + r"\s+(?:the\s+|this\s+|entire\s+|whole\s+)*" + _SALE_WORD + r"\b", re.IGNORECASE)
# The same meanings in Chinese, and total names in a few other scripts used on receipts.
_HAN = "\u3400-\u9fff\uf900-\ufaff"
_OTHER_LETTERS = re.compile(r"[^\W\d_A-Za-z\u00aa\u00ba\u00c0-\u024f]")
_SCRIPT_NEUTRAL = re.compile(r"[(（]?[税稅][込后後][)）]?|折扣[后後]|折[后後]|[优優]惠[后後]|[含包连連][税稅]|[含包](?:服[务務][费費]|消[费費][税稅])|[元圆圓]|整$")
_SCRIPT_PART = re.compile(
    "小[计計]|找[零赎贖回补補]|折[扣让讓]|[优優]惠|[减減]免|[节節]省|手?[续續]?服?[务務]?[费費]|[税稅]|[单單][价價]|[数數]量|件[数數]|重量|[现現]金|"
    "[积積]分|[余餘][额額]|押金|[订訂]金|抹零|舍入|四[舍捨]五入|[会會][员員]|代金券|[红紅]包")
_SCRIPT_TOTAL = re.compile(
    "[总總]?(?:[应應][付收]|[实實]付|已付|付款|支付|消[费費]|合[计計]|[总總])(?:[总總][额額]|金[额額])|合[计計]|[总總総][计計]|[总總][额額共]|共[计計]|[应應][付收]|[实實]付|已付|金[额額]|"
    "お?会計|"
    "மொத்தம்|(?:ال)?(?:مجموع|إجمالي)|ยอดรวม|รวมทั้งสิ้น|합계|총액|총계")
_SCRIPT_PAYMENT = re.compile("信用卡|刷卡|[银銀]行卡|借[记記]卡|微信支付|支付[宝寶]")
_SCRIPT_REFUND = re.compile("退[款货貨还還回钱錢]")
_SCRIPT_CANCEL = re.compile("取消|作[废廢]|撤[销銷]|[冲沖]正")
_SCRIPT_SALE = re.compile("交易|[订訂][单單]|整[单單]|全[单單]|[销銷]售|[单單][据據]|收[据據]")
_SCRIPT_DONE = re.compile("[已此本]|成功|完成")
_SCRIPT_POLICY = re.compile("[不非恕概勿须須需凭憑请請若可]|[无無]法|[条條]款|政策|[天日][内內]")
_REFUND_TYPE = re.compile(r"(?<!card )(?<!kad )\b(?:type|jenis)\b\W*(?:\w+\W+){0,2}(?:returns?|void(?:ed)?|reversal)\W*$", re.IGNORECASE)
_RETURN_HEADING = re.compile(r"\W*returns?\W*", re.IGNORECASE)  # "RETURN 7.70" can be the change
# "NO REFUND", but not the number in "REFUND NO: 8812".
_NEGATED = re.compile(r"\b(?:no(?!\W*[:#\d])|non|not|never|tiada|tidak|tak|without)\b", re.IGNORECASE)
_CONDITION = re.compile(r"\b(?:if|only|must|may|can|cannot|unless|boleh)\b", re.IGNORECASE)
_REFUND_DONE = re.compile(
    r"\brefund\s+(?:approved|successful|success|completed|processed|issued|to\s+(?:card|visa|master\w*|amex|account|bank|customer))\b|"
    r"\brefund\b.*\bwill\s+be\s+(?:credited|returned|paid|processed)\b|\b(?:has|have|was|is|been|order|sale|transaction|payment|amount)\s+refunded\b",
    re.IGNORECASE)
# Words of a shop's rules, such as "Refund within 7 days" or "For refund, bring this receipt".
_POLICY = re.compile(
    r"\bfor\s+(?:any\s+|a\s+)?(?:refund|return|exchange)|"
    r"\b(?:within|days?|hari|polic(?:y|ies)|polisi|exchang\w*|will|please|terms|conditions?|keep|bring|subject|accepted|allowed|entitled|"
    r"tukar|see|valid|request)\b", re.IGNORECASE)
# One separator throughout prevents an adjacent order code, e.g. 33-03/10/2026,
# from being consumed as the bogus date 33-03/10. Calendar checks follow below.
_DATE = re.compile(r"(?<!\d)(\d{4}|\d{1,2})([/.\-])(\d{1,2})\2(\d{4}|\d{1,2})(?!\d)")
# Named dates occur in both orders. Match their shape separately from calendar
# validation so an invalid date can never turn its year/time into a money value.
_MONTH = (r"(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|"
          r"Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)")
_DAY_FIRST_DATE = re.compile(r"\b(\d{1,2})[\s/-]+(" + _MONTH + r")[\s,/-]+(\d{2,4})(?!\d)", re.I)
_MONTH_FIRST_DATE = re.compile(r"\b(" + _MONTH + r")[\s/-]+(\d{1,2})[\s,/-]+(\d{2,4})(?!\d)", re.I)
_TIME = re.compile(r"\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?\b", re.I)
# Grand/payable total words (English + Malay). Used to read the total value.
_TOTAL_WORDS = (
    "grand total", "nett total", "net total", "total amount", "amount due",
    "amount payable", "balance due", "total due", "total payable", "total",
    "transaction amount", "bill amount", "final amount", "nett amount", "net amount", "nett amt", "purchase amount",
    "transfer amount", "sale amount", "sales amount", "payment amount", "order amount", "invoice amount", "amount to pay",
    "jumlah besar", "jumlah keseluruhan", "jumlah perlu dibayar", "jumlah bayar",
    "jumlah bersih", "jumlah", "amaun",
)
# The totals-block boundary: the first line matching one of these ends the
# itemised section — everything from there down is summary/payment, never an item.
# Includes subtotal terms so items stop before the subtotal (English + Malay).
_TOTALS_BOUNDARY = ("subtotal", "sub total", "sub-total", "jumlah kecil") + _TOTAL_WORDS
# Payment/tender/summary tokens that are never products (English + Malay + common
# e-wallets). Drops tender lines that print inside the item area (e.g. a card line
# above the subtotal). Word-boundary matched, so they don't hit inside real names.
_NON_ITEM_WORDS = (
    "subtotal", "total", "jumlah", "amaun", "tax", "gst", "sst", "cukai",
    "service charge", "svc charge", "caj perkhidmatan", "rounding", "pembundaran",
    "cash", "tunai", "change", "baki", "card", "kad", "credit", "debit",
    "visa", "mastercard", "amex", "tender", "bayaran", "balance", "points",
    "reward", "ganjaran", "member", "ahli", "tng", "touch n go", "touchngo",
    "grabpay", "boost", "shopeepay", "duitnow", "ewallet", "e-wallet", "wallet",
)


def _wordset(words: tuple[str, ...]) -> "re.Pattern[str]":
    """Compile a case-insensitive whole-word/phrase matcher for a token set."""
    return re.compile(r"\b(?:" + "|".join(re.escape(word) for word in words) + r")\b", re.I)


_TOTAL_RE = _wordset(_TOTAL_WORDS)
_BOUNDARY_RE = _wordset(_TOTALS_BOUNDARY)
_NON_ITEM_RE = _wordset(_NON_ITEM_WORDS)


def _table_header(text: str) -> bool:
    return not _money_values(_DATE.sub("", text)) and bool(
        # TOTAL QTY is a summary. QTY TOTAL is a valid split column heading.
        (re.search(r"\b(item|product|description|unit price)\b", text, re.I)
         or re.search(r"\b(qty|quantity)\b.*\b(total|amount|price)\b", text, re.I))
        and re.search(r"\b(total|amount|price)\b", text, re.I)
    )


def _summary_boundary(text: str) -> bool:
    # "TOTAL FOOD SDN BHD" is a shop, not the start of the totals.
    shop = _total_kind(text) == "unknown" and not _money_values(text)
    if _script_kind(text) == "bill" or re.search("小[计計]", _plain(text)):
        return True
    return (bool(_BOUNDARY_RE.search(text)) and not _table_header(text) and not shop) or bool(
        re.fullmatch(r"\s*amount\s*:?\s*(?:RM\s*)?[+-]?\s*" + _NUMBER + r"\s*", text, re.I))


def _qr_payment_row(text: str) -> bool:
    # QR is a payment label here; it can also occur in a genuine product name
    # such as "QR Sticker", which must remain eligible as a purchased item.
    return bool(re.fullmatch(r"\s*qr\s*:?\s*(?:(?:RM\s*)?" + _NUMBER + r")?\s*", text, re.I))


def _address_line(text: str) -> bool:
    """Address structure outranks a business word embedded in an address."""
    return bool(re.search(r"(?<![#\d])\b\d{5}\s+[A-Za-z]", text) or re.match(
        r"^(?:\d+(?:st|nd|rd|th|at)?\s+floor\b|(?:level|block|lot|unit|no[. :]*)\s*\d|"
        r"jalan\b|lorong\b|street\b|tel(?:ephone)?\b|phone\b)", text, re.I))


def _is_other_total(label: str) -> bool:
    """These words name a part of the bill or a payment, not the bill itself."""
    return bool(re.search(r"\b(sub[ -]?total|jumlah kecil|cash|tunai|change|baki|tender|excluding|exclusive|before tax)\b", label, re.I)
                or _REFUND.search(label) or (_COMPONENT.search(label) and not _AFTER.search(label)))


def _script_kind(text: str) -> str | None:
    """The same question for words that are not in Latin letters, or None without such words.

    Only names whose meaning is known count as the bill or as a part of it. "payment" is a
    card or wallet name.
    """
    text = _SCRIPT_NEUTRAL.sub(" ", _TOTAL_LABEL.sub(" ", _plain(text)))
    if not _OTHER_LETTERS.search(text):
        return None
    if _SCRIPT_PART.search(text) or _SCRIPT_REFUND.search(text) or _SCRIPT_CANCEL.search(text):
        return "other"
    rest = _SCRIPT_PAYMENT.sub(" ", text)
    if _OTHER_LETTERS.search(_SCRIPT_TOTAL.sub(" ", rest)):
        return "unknown"
    return "bill" if _SCRIPT_TOTAL.search(rest) else "payment"


# A quoted line proves a total only with one of these names, not with "PRICE", "ITEM" or "ORDER".
_BILL_NAME = re.compile(r"\b(?:total|grandtotal|nettotal|totalamount|jumlah|amaun|amount|amt|nett|payable|due|paid|pay|bayar|dibayar|bayaran|payments?|bil|bill|fare|tambang)\b", re.IGNORECASE)
_NOT_THE_BILL = re.compile(r"\bunit\s+(?:price|amount|cost|total|value)\b|\b(?:item|product)\s+(?:price|amount|total)\b|\b(?:later|unpaid|received|each|seunit)\b", re.IGNORECASE)


def _name_kind(label: str, tail: str = "", *, ringgit: bool = False, words: "frozenset[str]" = _BILL_WORDS, proof: bool = False) -> str:
    """Whether the words around an amount name the bill: "bill", "other" or "unknown".

    "unknown" is a name with a word that no bill total uses; it may be kilograms or points.
    ``proof`` is for a quoted line, where words that do not name a total prove nothing.
    """
    label = _QUANTITY.sub(" ", label)
    if not re.search(r"\w", _TOTAL_LABEL.sub(" ", label)):
        label, tail = _QUANTITY.sub(" ", tail), ""  # "1.23 TOTAL SERVICE CHARGE" has its name after the amount
    script = _script_kind(label)
    if (_is_other_total(label) or _CANCEL.search(label)) and words is _BILL_WORDS or script == "other":
        return "other"
    if script == "unknown" or _NOT_THE_BILL.search(label) or (script == "payment" and not (proof or words is _PAYMENT_WORDS)):
        return "unknown"
    counted = re.search(r"\b(?:(qty|quantity)|items?|pcs|units?|products?|barang)\W*$", _TOTAL_LABEL.sub(" ", label), re.I)
    if counted and not re.search(r"\d", label) and (counted.group(1) or not ringgit):
        return "other"  # "TOTAL ITEMS 3.00" counts items
    known = lambda word: word in words or set(word) == {"x"} or (
        # OCR can misread a letter or two of a long word: "AMQUNT".
        len(word) > 5 and bool(get_close_matches(word, words, 1, .8)))
    rest = _TOTAL_LABEL.sub(" ", _COMPONENT.sub(" ", _AFTER.sub(" ", label)))
    latin = re.findall(r"[A-Za-z\u00C0-\u024F]{2,}", rest.lower())
    if not all(known(word) for word in latin) or (proof and latin and script is None and not _BILL_NAME.search(label)):
        return "unknown"
    # "TOTAL 4.00 DISCOUNT", or an amount without RM that is followed by a word like a unit.
    described = re.match(r"\s*([A-Za-z\u00C0-\u024F]+)", tail)
    if described and (_COMPONENT.match(described.group(1)) or not (
            ringgit or known(described.group(1).lower()) or _TENDER.match(described.group(1)) or _TOTAL_LABEL.match(described.group(1)))):
        return "unknown"
    return "bill"


def _total_kind(text: str) -> str:
    """What a row totals: "bill", "other", "unknown", or "" when it is no total at all."""
    text = _plain(text, payable=True)
    if not _TOTAL_RE.search(text) and _script_kind(text) not in ("bill", "other"):
        return ""
    if re.search(r"\b(sub[ -]?total|jumlah kecil|cash|tunai|change|baki|tender|quantity|qty|excluding|exclusive|before tax)\b", text, re.I):
        return "other"
    numbers = _numbers(text, True)
    if not numbers:
        return "other" if _QUANTITY.search(text) else _name_kind(text)
    return _name_kind(text[:numbers[0].start], text[numbers[-1].end:], ringgit=bool(_RINGGIT.search(text)))


def _is_payment(text: str) -> bool:
    """A card or paid row that states the charge, not a fee, discount or balance beside it."""
    text = _plain(text, payable=True)
    if not (_PAYMENT.match(text) or _SCRIPT_PAYMENT.match(text)):
        return False
    numbers = _numbers(text, True)
    label = text[:numbers[0].start] if numbers else text
    if _COMPONENT.search(label) or re.search(r"\b(balance|change|refund|cashback|cash back)\b", text, re.I):
        return False
    return _name_kind(label, text[numbers[-1].end:] if numbers else "", ringgit=bool(_RINGGIT.search(text)), words=_PAYMENT_WORDS) == "bill"


def _payable_line(text: str) -> bool:
    """Tax-inclusive payable totals are valid; tax-only and tender rows are not."""
    return _total_kind(text) == "bill"


def _merchant_text(text: str) -> str:
    # Registration numbers identify a legal entity, but are not its display name.
    return re.sub(r"\s*\([\d][\d\sA-Za-z/-]*\)\s*$", "", text.strip())[:120]


def _positive_int_env(name: str, default: int) -> int:
    try:
        value = int(os.environ.get(name, str(default)))
    except ValueError:
        return default
    return value if value > 0 else default


def _float_env(name: str, default: float) -> float:
    try:
        value = float(os.environ.get(name, str(default)))
    except ValueError:
        return default
    return value if 0 <= value <= 1 else default


def _prepare_ocr_image(
    image_bytes: bytes,
    *,
    max_side: int | None = None,
) -> tuple[Any, tuple[int, int]]:
    """Decode an image once and shrink oversized phone photos before OCR."""
    import cv2
    import numpy as np

    from io import BytesIO
    from PIL import Image

    # OpenCV otherwise applies EXIF implicitly. Decode raw pixels and explicitly
    # normalize all EXIF transforms once, retaining encoded dimensions for logs.
    with Image.open(BytesIO(image_bytes)) as header:
        orientation = header.getexif().get(274, 1)
    image = cv2.imdecode(np.frombuffer(image_bytes, dtype=np.uint8),
                         cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION)
    if image is None or image.ndim != 3:
        raise ValueError("Receipt image is invalid or unsupported.")

    height, width = image.shape[:2]
    original_size = (width, height)
    if orientation in (2, 4):
        image = cv2.flip(image, 1 if orientation == 2 else 0)
    elif orientation in (3, 6, 8):
        image = cv2.rotate(image, {3: cv2.ROTATE_180, 6: cv2.ROTATE_90_CLOCKWISE,
                                  8: cv2.ROTATE_90_COUNTERCLOCKWISE}[orientation])
    elif orientation in (5, 7):
        image = cv2.transpose(image)
        if orientation == 7:
            image = cv2.flip(image, -1)
    height, width = image.shape[:2]
    limit = max_side or _positive_int_env("PADDLE_OCR_MAX_SIDE", 1600)
    longest_side = max(width, height)
    if longest_side <= limit:
        return image, original_size

    scale = limit / longest_side
    resized_width = max(1, round(width * scale))
    resized_height = max(1, round(height * scale))
    resized = cv2.resize(
        image,
        (resized_width, resized_height),
        interpolation=cv2.INTER_AREA,
    )
    return resized, original_size


class _Amount(NamedTuple):
    value: float
    currency: str  # "RM", another label, or "" when none is printed
    lead: str  # the words between the previous amount and this one
    bracketed: bool
    enclosed: bool  # nothing else inside its brackets: "(50.00)"


def _plain(text: str, *, payable: bool = False) -> str:
    """One kind of space, digit, bracket and minus sign, so OCR variations cannot hide any of them."""
    text = unicodedata.normalize("NFKC", text).translate(_MINUS_SIGNS).translate(_BRACKETS)
    # "合 计" is one word, and "TOTAL合计" and "合计RM" are two.
    text = re.sub(rf"(?<=[{_HAN}])\s+(?=[{_HAN}])", "", text)
    text = re.sub(rf"(?<=[A-Za-z0-9])(?=[{_HAN}])|(?<=[{_HAN}])(?=[A-Za-z0-9])", " ", text)
    text = " ".join(text.split())
    return text.translate(_LONG_DASHES) if payable else text


class _Number(NamedTuple):
    start: int  # of the sign or first digit
    end: int
    value: float


def _numbers(text: str, payable: bool) -> list[_Number]:
    """The amounts in a plain row. A piece of a broken number is refused whole."""
    counted = re.search(r"\b(?:products?|items?|pcs|units?|qty|quantity|barang)\b", text, re.I)
    temporal_spans = [match.span() for pattern in (_DATE, _DAY_FIRST_DATE, _MONTH_FIRST_DATE, _TIME)
                      for match in pattern.finditer(text)]
    found: list[_Number] = []
    for match in _AMOUNT.finditer(text):
        # A comma between year and time is punctuation, not a decimal separator.
        if any(match.start() < end and match.end() > begin for begin, end in temporal_spans):
            continue
        if re.match(r"\s?%", text[match.end():match.end() + 2]):
            continue
        # Only the text right beside the amount matters, however long the row is.
        begin = match.end() - len(match.group(0).lstrip())
        before = text[max(0, begin - 40):begin]
        number = re.sub(r"\s+|RM", "", match.group(1), flags=re.IGNORECASE)
        # The end of a broken number: "1 ,234.50", "RM 1 234.50", or "TOTAL 1 234.50".
        spaced = re.search(r"\b(?:RM|MYR)\s?\d{1,3}(?:,\d{3})* $", before, re.I) or (
            payable and not counted and re.match(r"\d{3}\D", number) and re.search(r"(?:^|[^\d.,])\d{1,3} $", before))
        if spaced or re.search(r"\d ?, ?$|\d\. ?$" if payable else r"\d ?, ?$", before):
            continue
        behind = text[match.end():match.end() + 16]
        if payable and _PER_UNIT.match(behind):
            continue  # "14.80 / KG" is a price for one unit
        if not (re.search(r"RM", match.group(0), re.I) or re.search(r"(?:RM|MYR|Ringgit)\W*$", before, re.I)) and (
                _MEASURED.match(behind) or (payable and _COUNTED.match(behind))):
            continue  # a weight or a count, not money
        digits = re.search(_NUMBER + r"$", match.group(0)).start() + match.start()
        signed = re.search(r"[+-]\s?$", text[match.start():digits])
        # With a decimal point present, commas only separate thousands.
        value = float(number.replace(",", "" if "." in number else "."))
        found.append(_Number(match.start() + signed.start() if signed else digits, match.end(), value))
    return found


def _labels(text: str, numbers: list[_Number], payable: bool) -> "list[tuple[re.Match[str] | None, re.Match[str] | None]]":
    """The currency label before and after each number. Every label belongs to one number only."""
    labels = list((_TOTAL_LABEL if payable else _ITEM_LABEL).finditer(text))
    before: "list[re.Match[str] | None]" = [None] * len(numbers)
    after: "list[re.Match[str] | None]" = [None] * len(numbers)

    def leads(label: "re.Match[str]", index: int) -> bool:
        if index >= len(numbers) or not re.fullmatch(r"[\s:()]*-?[\s(]*", text[label.end():numbers[index].start]):
            return False
        # On a product row "PEN 5.00" is a pen, while "PEN5.00" and "(PEN 5.00)" are Peruvian soles.
        return payable or not label.group("word") or label.end() == numbers[index].start or text[:label.start()].endswith("(")

    def trails(label: "re.Match[str]", index: int) -> bool:
        return index >= 0 and re.fullmatch(r"[\s()]*", text[numbers[index].end:label.start()]) is not None

    position = 0
    for index in range(len(numbers) + 1):
        # The labels between this number and the one before it.
        limit = numbers[index].start if index < len(numbers) else len(text)
        gap = []
        while position < len(labels) and labels[position].end() <= limit:
            gap.append(labels[position])
            position += 1
        if not gap:
            continue
        left = gap[0] if trails(gap[0], index - 1) and not before[index - 1] else None
        right = gap[-1] if leads(gap[-1], index) else None
        if left is not None and left is right:
            # One label between two amounts: "33.00 RM (10.00 SGD)" or "TOTAL 5.00 RM 33.00".
            following = labels[position] if position < len(labels) else None
            next_start = numbers[index + 1].start if index + 1 < len(numbers) else len(text) + 1
            own_label_follows = following is not None and following.end() <= next_start and trails(following, index)
            opens_after = "(" in text[left.end():numbers[index].start]
            opens_before = "(" in text[numbers[index - 1].end:left.start()]
            if opens_after or (own_label_follows and not opens_before):
                right = None
            else:
                left = None
        if left is not None:
            after[index - 1] = left
        if right is not None:
            before[index] = right
    return list(zip(before, after))


def _amounts(text: str, *, payable: bool = False) -> list[_Amount]:
    """Every printed amount with the currency label that belongs to it.

    ``payable`` is for total and payment rows, where a dash beside the amount can mean a
    refund; beside a product the same dash usually just separates the name from its price.
    """
    text = _plain(text, payable=payable)
    numbers = _numbers(text, payable)
    found: list[_Amount] = []
    previous_end = depth = 0
    for (start, end, value), (label_before, label_after) in zip(numbers, _labels(text, numbers, payable)):
        depth += text.count("(", previous_end, start) - text.count(")", previous_end, start)
        label = label_before or label_after
        currency = "" if not label else "RM" if label.group("ringgit") else label.group(0).upper()
        if not currency and not payable and found:
            # "RM 5.00 10.00" is a unit price and its line total in one currency.
            currency = found[-1].currency
        ahead = text[max(0, start - 40):start].rstrip()
        behind = text[(label_after.end() if label_after else end):end + 40].lstrip()
        outside = text[max(0, label_before.start() - 40):label_before.start()].rstrip() if label_before else ahead
        if payable and value > 0 and (re.search(r"(?<!:)-$", outside) or re.search(r"(?<!:)-$", ahead)
                                      or re.match(r"-(?!\s?\d)", text[end:end + 3].lstrip()) or re.match(r"CR\b", behind, re.I)):
            value = -value
        enclosed = (ahead.endswith("(") or outside.endswith("(")) and (behind.startswith(")") or text[end:end + 2].lstrip().startswith(")"))
        found.append(_Amount(value, currency, text[previous_end:start], depth > 0, enclosed))
        previous_end = end
    return found


def _money_values(text: str) -> list[float]:
    return [amount.value for amount in _amounts(text)]


def _read_total(text: str) -> tuple[str, list[float], str]:
    """What a total or payment row says, with the words that name its amount.

    ("amount", [value]) only when the row leaves one possible answer. Otherwise the reason:
    "none", "zero", "refund", "foreign", or "unclear" with the possible values. Nothing is guessed.
    """
    amounts, plain = _amounts(text, payable=True), _plain(text, payable=True)
    if not amounts:
        # "TOTAL -", or a minus in front of a number that could not be read.
        minus = re.search(r"(?<!:)-\s?$|(?<![:\w])-\s?(?:" + _RINGGIT_LABEL + r"\s?)?\d[\d ,]*[.,]\s?\d", plain, re.I)
        return ("refund" if minus else "none"), [], plain
    if all(amount.enclosed and amount.currency in ("", "RM") for amount in amounts):
        return "refund", [], plain  # "(50.00)" is how accounts print money going back
    currencies = {amount.currency for amount in amounts}
    if currencies - {"", "RM"}:
        # "1 SGD = RM 3.30" is an exchange rate, not a ringgit total.
        if "RM" not in currencies or re.search(r"=|@|\b(?:rate|kadar|exchange)\b", plain, re.I):
            return "foreign", [], plain
        amounts = [amount for amount in amounts if amount.currency in ("", "RM")]
    outside = [amount for amount in amounts if not amount.bracketed]
    if not outside and _COMPONENT.search(amounts[0].lead):
        return "none", [], plain  # "TOTAL (INCL SST 3.00)": the total itself is printed elsewhere
    candidates = outside or amounts
    # "Subtotal 10.00 Total 14.80": start at the amount that is called the total.
    named = next((index for index, amount in enumerate(candidates) if _TOTAL_NAME.search(amount.lead) or _script_kind(amount.lead) == "bill"), 0)
    label = "".join(amount.lead for amount in amounts[:amounts.index(candidates[named]) + 1]) if named == 0 else candidates[named].lead
    first, *rest = candidates[named:]
    rest = [amount for amount in rest if not (_COMPONENT.search(amount.lead) or _TENDER.search(amount.lead) or _script_kind(amount.lead) == "other")]
    if len(candidates[named:]) > 1 and _COMPONENT.search(first.lead):
        return "unclear", [amount.value for amount in candidates[named:]], label
    values = {first.value, *(amount.value for amount in rest)}
    if min(values) < 0:
        return "refund", [], label
    if len(values) > 1:
        return "unclear", sorted(values), label
    return ("amount", [first.value], label) if first.value else ("zero", [0.0], label)


def _payable_value(text: str) -> tuple[str, list[float]]:
    kind, values, _ = _read_total(text)
    return kind, values


def check_quoted_total(text: str) -> tuple[str, float | None, str]:
    """Whether the line that an image reader quotes for its total proves it.

    ("amount", value, "") is proof: one amount, named as the bill or the card charge, or
    printed alone or in another script. ("foreign", None, currency), "refund", "unclear"
    and "other" speak against it. "unknown" is no proof: an unreadable or missing amount, or
    a name that no bill total uses.
    """
    if _refund_row(text) or _cancelled(_plain(text, payable=True)) == "amount":
        return "refund", None, ""
    kind, values, label = _read_total(text)
    if kind == "foreign":
        return kind, None, _foreign_currency([text], [])
    if kind in ("refund", "unclear"):
        return kind, None, ""
    if kind == "zero":
        return "other", None, ""
    if kind == "none":
        return "unknown", None, ""
    if _is_payment(text):
        return kind, values[0], ""
    plain = _plain(text, payable=True)
    named = _name_kind(label, plain[_numbers(plain, True)[-1].end:], ringgit=bool(_RINGGIT.search(plain)), proof=True)
    return (kind, values[0], "") if named == "bill" else (named, None, "")


def _cancelled(text: str) -> str:
    """What a cancellation row cancels: "sale", "amount" when only a number is given, "item", or ""."""
    if not (_CANCEL.search(text) or _SCRIPT_CANCEL.search(text)):
        return ""
    if _CANCELLED_SALE.search(text) or (_SCRIPT_CANCEL.search(text) and _SCRIPT_SALE.search(text)):
        return "sale"
    rest = _SCRIPT_DONE.sub(" ", _SCRIPT_CANCEL.sub(" ", _CANCEL.sub(" ", _TOTAL_LABEL.sub(" ", text))))
    if re.search(r"[^\W\d_]{2,}", rest) or _OTHER_LETTERS.search(rest):
        return "item"
    return "amount" if _numbers(text, True) else "sale"


def _refund_row(text: str) -> bool:
    """Wording that the whole sale was refunded or cancelled, but not a shop's rule such as "NO REFUND"."""
    text = _plain(text, payable=True)
    words = _TOTAL_LABEL.sub(" ", _AMOUNT.sub(" ", text))
    refund = _REFUND.search(text) or _REFUND_TYPE.search(words) or _RETURN_HEADING.fullmatch(text) or _SCRIPT_REFUND.search(text)
    if not refund and _cancelled(text) != "sale":
        return False
    if _NEGATED.search(text) or _CONDITION.search(text) or _SCRIPT_POLICY.search(text):
        return False
    if _POLICY.search(text) and not _REFUND_DONE.search(text):
        return False
    amounts = _amounts(text)
    return not (amounts and all(amount.value == 0 for amount in amounts))  # "REFUND 0.00"


def _item_price(text: str) -> tuple[float | None, str]:
    """An item's line total in ringgit, or None with the other currency it is printed in."""
    amounts = _amounts(text)
    other = next((amount.currency for amount in amounts if amount.currency not in ("", "RM")), "")
    amounts = [amount for amount in amounts if amount.currency in (("RM",) if other else ("", "RM"))]
    if not amounts:
        return None, other
    amounts = [amount for amount in amounts if not _COMPONENT.search(amount.lead)] or amounts
    return amounts[-1].value, amounts[-1].currency


def _printed_currency(rows: list[str]) -> str:
    """The other currency that price rows or a notice such as "Currency: SGD" name, or ""."""
    for row in rows:
        if re.search(r"=|\b(?:exchange|rate|kadar|tukaran)\b", row, re.I):
            continue  # an exchange rate names a currency without using it
        amounts = _amounts(row)
        if amounts:
            labels = [amount.currency for amount in amounts if amount.currency]
            if labels and "RM" not in labels:
                return labels[0]
            continue
        field = _CURRENCY_FIELD.search(row)
        if field and _NOTICE_WORD.search(row) and not _RINGGIT.search(row) and not _NOT_A_NOTICE.search(row):
            return (field.group(1) or field.group(2)).upper()
        named = _NAMED_CURRENCY.search(row)
        if named and not _RINGGIT.search(row) and not _NOT_A_NOTICE.search(row) and (
                _NOTICE_WORD.search(row) or not re.search(r"\w", row.replace(named.group(0), ""))):
            return named.group(0).upper()
    return ""


def _foreign_currency(evidence: list[str], rows: list[str]) -> str:
    """The other currency this receipt's total is in, or "" for ringgit.

    The label beside the total decides. A total without a label follows the rest of
    the receipt, so "Currency: SGD" above a plain "TOTAL 19.35" is not ringgit.
    """
    text = " ".join(evidence)
    beside = next((amount.currency for amount in _amounts(text, payable=True) if amount.currency not in ("", "RM")), "")
    named = beside or next((match.group(0).upper() for match in _FOREIGN.finditer(text)), "")
    if _RINGGIT.search(text):
        return named if named and re.search(r"=|@|\b(?:rate|kadar|exchange)\b", text, re.I) else ""
    return named or _printed_currency(rows)


def _parse_date(text: str) -> str:
    candidates: list[tuple[bool, bool, int, str]] = []
    for match in _DATE.finditer(text):
        first, _separator, second, third = match.groups()
        year, month, day = ((int(first), int(second), int(third)) if len(first) == 4
                            else (int(third), int(second), int(first)))
        if year < 100:
            year += 2000
        try:
            value = datetime(year, month, day).date().isoformat()
        except ValueError:
            continue
        labelled = bool(re.search(r"\b(date|tarikh)(?:\s*&\s*time)?\s*[:\-]?\s*$",
                                  text[:match.start()], re.I))
        candidates.append((labelled, len(first) == 4 or len(third) == 4,
                           -match.start(), value))
    for pattern in (_DAY_FIRST_DATE, _MONTH_FIRST_DATE):
        for match in pattern.finditer(text):
            first, second, year = match.groups()
            day, month = (first, second) if pattern is _DAY_FIRST_DATE else (second, first)
            for fmt in ("%d %b %Y", "%d %B %Y", "%d %b %y", "%d %B %y"):
                try:
                    value = datetime.strptime(f"{day} {month} {year}", fmt).date().isoformat()
                    labelled = bool(re.search(r"\b(date|tarikh)\s*[:\-]?\s*$", text[:match.start()], re.I))
                    candidates.append((labelled, len(year) == 4, -match.start(), value))
                    break
                except ValueError:
                    pass
    return max(candidates)[3] if candidates else ""


def _merchant(lines: list[OCRLine]) -> tuple[str, float]:
    ignored = ("receipt", "tax invoice", "invoice", "welcome", "thank you", "cashier",
               "customer", "address", "tel:", "date:", "your order", "order number")
    header: list[OCRLine] = []
    for line in lines[:40]:
        if _table_header(line.text) or re.search(r"\b(tax invoice|invoice\s*[#:]|orderkey)\b", line.text, re.I) or _money_values(line.text) or _parse_date(line.text):
            break
        header.append(line)
    aliases = [match.group(1).strip() for line in header
               if (match := re.match(r"(?:licensee of|trading as|t/a|franchise of)\s+(.+)", line.text, re.I))]
    candidates = []
    for index, line in enumerate(header):
        text = line.text.strip()
        lowered = text.lower()
        if (3 <= len(text) <= 120 and not any(word in lowered for word in ignored)
                and not _address_line(text)
                and not re.match(r"^(?:number|bill number|order time)\b", lowered)
                and not re.match(r"^(?:\(|\d+$|level\b|no[. :]\s*\d|jalan\b|street\b|tel(?:ephone)?\b|phone\b|licensee of\b|trading as\b|t/a\b|franchise of\b)", lowered)
                and lowered not in ("paid", "ait", "cash", "original", "copy")):
            business = bool(re.search(r"\b(sdn|bhd|trading|mart|restaurant|restoran|kedai|cafe|gift|store|shop|delights|international|ayam|kopitiam)\b", lowered))
            trade_name = any(alias.casefold() in lowered for alias in aliases)
            candidates.append((3 if trade_name else 2 if business else 1,
                               -index, _merchant_text(text), line.confidence))
    selected = max(candidates, key=lambda candidate: candidate[:2]) if candidates else None
    return (selected[2], selected[3]) if selected else ("", 0.0)


def _bbox(raw_box: Any) -> tuple[int, int, int, int] | None:
    """Normalise a rec_box [x1,y1,x2,y2] or a 4-point rec_poly to (x1,y1,x2,y2)."""
    try:
        values = list(raw_box)
    except TypeError:
        return None
    if not values:
        return None
    first = values[0]
    if hasattr(first, "__len__") or (
        hasattr(first, "__iter__") and not isinstance(first, (int, float))
    ):
        xs: list[float] = []
        ys: list[float] = []
        for point in values:
            try:
                xs.append(float(point[0]))
                ys.append(float(point[1]))
            except (TypeError, IndexError, ValueError):
                return None
        return int(min(xs)), int(min(ys)), int(max(xs)), int(max(ys))
    try:
        x1, y1, x2, y2 = (float(value) for value in values[:4])
    except (TypeError, ValueError):
        return None
    return int(min(x1, x2)), int(min(y1, y2)), int(max(x1, x2)), int(max(y1, y2))


def _reconstruct_rows(
    raw: list[tuple[str, float, tuple[int, int, int, int] | None]],
    *, row_slope: float = 0.0,
) -> list[OCRLine]:
    """Merge PaddleOCR text boxes back into logical rows.

    PaddleOCR returns each detected text box separately, so a two-column receipt
    line ("Vt Pep Mocha" | "4.95") arrives as two boxes. We group boxes whose
    vertical centres are close, order each group left->right, and join the text so
    the parser sees "Vt Pep Mocha 4.95" on one line. Falls back to one line per box
    (original order) when boxes are unavailable (e.g. unit-test fixtures).
    """
    if not raw:
        return []
    if any(box is None for _text, _score, box in raw):
        return [OCRLine(text, score) for text, score, _box in raw]

    heights = sorted(box[3] - box[1] for _t, _s, box in raw if box[3] > box[1])
    median_height = heights[len(heights) // 2] if heights else 0
    # Adjacent receipt lines can be closer than a tall detector box. A tighter
    # centre tolerance avoids merging the date row with the column heading.
    tolerance = max(3.0, 0.35 * median_height)

    def projected_centre(box):
        # Compare columns in the receipt coordinate frame without modifying the
        # image or boxes used by Gemini. A skewed baseline is y = slope*x + b.
        return (box[1] + box[3]) / 2 - row_slope * (box[0] + box[2]) / 2

    ordered = sorted(raw, key=lambda item: (projected_centre(item[2]), item[2][0]))
    rows: list[list[tuple[str, float, tuple[int, int, int, int]]]] = []
    centres: list[float] = []
    for text, score, box in ordered:
        centre = projected_centre(box)
        placed = False
        for index, row_centre in enumerate(centres):
            if abs(centre - row_centre) <= tolerance:
                rows[index].append((text, score, box))
                count = len(rows[index])
                centres[index] = (row_centre * (count - 1) + centre) / count
                placed = True
                break
        if not placed:
            rows.append([(text, score, box)])
            centres.append(centre)

    merged: list[tuple[int, OCRLine]] = []
    for row in rows:
        row.sort(key=lambda item: item[2][0])
        text = " ".join(part[0].strip() for part in row if part[0].strip())
        if not text:
            continue
        confidence = round(float(min(part[1] for part in row)), 4)
        top = min(projected_centre(part[2]) for part in row)
        merged.append((top, OCRLine(text, confidence, tuple(part[2] for part in row))))
    merged.sort(key=lambda item: item[0])
    return [line for _top, line in merged]


def _rounding_matches(delta: int, entries: list[tuple[int, OCRLine]]) -> bool:
    signed = 0
    unsigned = []
    for cents, row in entries:
        match = list(_AMOUNT.finditer(row.text))[-1]
        if match.group(1).lstrip().startswith(("-", "+")):
            signed += cents
        else:
            unsigned.append(abs(cents))
    # A printed sign is authoritative. For one missing sign, the independently
    # printed charge may corroborate either direction; multiple unknown signs
    # remain ambiguous and require review.
    return delta == signed if not unsigned else len(unsigned) == 1 and abs(delta - signed) == unsigned[0]


def _receipt_total(lines: list[OCRLine]) -> tuple[float | None, float | None, list[str], list[str]]:
    """Select printed payable evidence, reconciling payment and rounding in cents.

    Product prices, cash tender and change are never fallback totals. Conflicting
    printed charges are exposed for review rather than resolved by magnitude.
    """
    from decimal import Decimal

    totals: list[tuple[int, int, OCRLine]] = []
    payments: list[tuple[int, OCRLine]] = []
    rounding: list[tuple[int, OCRLine]] = []
    returned: set[int] = set()
    foreign: list[str] = []
    unclear: list[set[int]] = []
    unknown = zero = False
    refund = False
    supporting_rows: dict[str, list[OCRLine]] = {}
    to_cents = lambda value: int(Decimal(str(value)) * 100)
    terminal = any(re.search(r"\b(cashless|approved|type\s*:?\s*sale|card name)\b", line.text, re.I)
                   for line in lines)
    for index, line in enumerate(lines):
        sources = [line]
        payable_text = line.text
        if _refund_row(line.text):
            refund = True
            continue
        if re.search(r"\breturn(?:ed)?(?:\s+(?:amount|cash|money))?\W*(?:RM\W*)?$", line.text[:(_AMOUNT.search(line.text) or re.search("$", line.text)).start()], re.I):
            # Often just the change. It is a refund when it is as much as the whole bill.
            returned.update(to_cents(value) for value in _money_values(line.text))
        if _cancelled(_plain(line.text, payable=True)):
            # "VOID TEA 3.00" leaves the bill payable, unless it takes off all of it.
            returned.update(to_cents(abs(value)) for value in _money_values(line.text))
            continue
        total_kind = _total_kind(line.text)
        if total_kind != "bill" and re.match(r"[^\d]*\b(rounding|pembundaran)\b", line.text, re.I):
            values = _money_values(line.text)
            if values:
                rounding.append((to_cents(values[-1]), line))
            continue
        quantity_summary = any(re.search(r"\b(?:total|jumlah)\s+(?:qty|quantity)\b", r.text, re.I)
                               for r in lines[:index])
        table_before = any(_table_header(r.text) for r in lines[:index])
        payment_after = any(re.match(r"^\s*(?:qr|cash|tunai|visa|mastercard|duitnow|card)\b", r.text, re.I)
                            for r in lines[index + 1:index + 4])
        amount_label = bool(re.fullmatch(r"\s*amount\s*:?\s*(?:(?:RM\s*)?" + _NUMBER + r")?\s*", payable_text, re.I))
        contextual_amount = amount_label and (quantity_summary or (table_before and payment_after))
        # A bare AMOUNT is accepted only in a card-terminal context. A payment
        # row must start with its label, excluding card balance and product names.
        payment_label = _PAYMENT.match(line.text) or _SCRIPT_PAYMENT.match(_plain(line.text))
        terminal_amount = terminal and re.match(r"^\s*amount\s*(?:RM|\d)", line.text, re.I)
        payable = total_kind == "bill" or contextual_amount
        if not (payable or total_kind == "unknown" or payment_label or terminal_amount or re.match(r"^\s*amount\b", line.text, re.I)) or _table_header(line.text):
            continue
        kind, values = _payable_value(line.text)
        # An unreadable amount must not be replaced by the next row's number.
        unreadable = not _amounts(line.text, payable=True) and re.search(r"\d\s?[.,]\s?\d{2}(?!\d|\s?%)", line.text)
        if kind == "none" and payable and not unreadable:
            # OCR may place a total's amount on the next printed row. Only a
            # standalone amount or a closing parenthetical qualifier can finish
            # this label; never borrow a product price or another summary's value.
            for following in lines[index + 1:index + 4]:
                remainder = _TOTAL_LABEL.sub("", _AMOUNT.sub("", _plain(following.text, payable=True))).strip(" .:-\t$")
                open_qualifier = payable_text.count("(") > payable_text.count(")")
                closing_qualifier = (open_qualifier and ")" in remainder and
                    bool(re.match(r"^(?:if applicable|incl(?:uding|usive)?\.?|of\b|\d+\s*%\s*(?:SST|GST|tax)\b)", remainder, re.I)))
                # A quantity can share the following summary amount row when
                # fonts/columns are split by OCR. Keep that evidence explicitly.
                summary_quantity = contextual_amount and quantity_summary and bool(re.fullmatch(r"\d+", remainder))
                if remainder.strip("() ") and not closing_qualifier and not summary_quantity:
                    break
                sources.append(following)
                payable_text += " " + following.text
                kind, values = _payable_value(following.text)
                if kind != "none":
                    break
        if kind == "refund":
            refund = True
            continue
        payable = _payable_line(payable_text) or contextual_amount
        paid = _is_payment(line.text) or (terminal_amount and total_kind in ("", "bill")
                                          and not re.search(r"\b(balance|change|refund|cashback|cash back)\b", line.text, re.I))
        if kind == "zero" and payable and not re.search(r"\b(?:due|balance|outstanding|owing|owed)\b", line.text, re.I):
            zero = True  # nothing is left to pay after a payment, but a bill of 0.00 contradicts one
        if total_kind == "unknown" and not payable and kind in ("amount", "unclear"):
            # A total of something this parser cannot name may only be confirmed by a payment.
            unknown = True
        if kind == "foreign" and payable:
            foreign.append(payable_text)
        if kind == "unclear" and payable:
            unclear.append({to_cents(value) for value in values})
        if kind != "amount":
            continue
        cents = to_cents(values[0])
        # Some restaurant receipts label the payable total only AMOUNT. Accept
        # that exact label in a summary area, never arbitrary product wording.
        if payable:
            rank = 2 if re.search(r"\b(grand total|nett? total|total amount|amount (due|payable)|total (due|payable)|jumlah besar|jumlah bersih)\b", payable_text, re.I) else 1
            totals.append((rank, cents, line))
            supporting_rows[line.text] = sources
        if paid:
            payments.append((cents, line))

    conflict = (None, 0.0, ["Printed payable amounts conflict; please confirm the total."], [])
    if refund or returned & {cents for _, cents, _ in totals} or returned & {cents for cents, _ in payments}:
        # Money going back must never be filled in as an expense, whatever the card line says.
        return conflict
    if foreign and not (totals and all(_RINGGIT.search(" ".join(row.text for row in supporting_rows[line.text])) for _, _, line in totals)):
        return None, 0.0, [], foreign
    if unclear and not totals and not (payments and all(cents in values for cents, _ in payments for values in unclear)):
        return conflict
    if (unknown and not totals and not payments) or (zero and not totals and payments):
        return conflict

    best_rank = max((rank for rank, _, _ in totals), default=0)
    best = [(cents, line) for rank, cents, line in totals if rank == best_rank]
    total_values = {cents for cents, _ in best}
    payment_values = {cents for cents, _ in payments}
    if len(total_values) == 2 and rounding:
        # Some receipts print TOTAL both before and after rounding. Select the
        # later printed total only when the difference matches a rounding row
        # situated between them, and any printed charge agrees with that total.
        later_value, later_line = best[-1]
        earlier_value, earlier_line = best[0]
        between = [(cents, row) for cents, row in rounding
                   if lines.index(earlier_line) < lines.index(row) < lines.index(later_line)]
        if (between and _rounding_matches(later_value - earlier_value, between)
                and (not payment_values or payment_values == {later_value})):
            best = [(cents, row) for cents, row in best if cents == later_value]
            total_values = {later_value}
    if len(total_values) > 1 or len(payment_values) > 1:
        return conflict
    selected = payments or best
    if not selected:
        return None, 0.0, [], []
    if total_values and payment_values and total_values != payment_values:
        delta = next(iter(payment_values)) - next(iter(total_values))
        # A missing OCR minus sign does not authorize inventing text. The final
        # charge is itself printed; rounding magnitude only corroborates it.
        if not rounding or not _rounding_matches(delta, rounding):
            return None, 0.0, ["Payment differs from the receipt total; please confirm it."], []
    cents, line = selected[-1]
    evidence = [source.text for _, record in selected
                for source in supporting_rows.get(record.text, [record])]
    if total_values and payment_values:
        evidence.extend(source.text for _, record in best
                        for source in supporting_rows.get(record.text, [record]))
        if total_values != payment_values:
            evidence.extend(record.text for _, record in rounding)
    scores = [source.confidence for source in supporting_rows.get(line.text, [line])]
    confidence = min(scores) if all(score is not None for score in scores) else None
    return cents / 100, confidence, [], list(dict.fromkeys(evidence))


def parse_receipt(lines: list[OCRLine], *, today: date | None = None) -> dict[str, Any]:
    """Convert OCR lines into editable transaction draft fields."""
    # Vision may correct a collapsed source row into several visible rows. Keep
    # its original score/provenance while parsing each logical row separately.
    cleaned = [OCRLine(unicodedata.normalize("NFKC", text).strip(), round(float(line.confidence), 4) if line.confidence is not None else None, line.boxes)
               for line in lines for text in line.text.splitlines() if text.strip()]
    merchant, merchant_confidence = _merchant(cleaned)

    transaction_date = ""
    date_confidence = 0.0
    local_today = today or datetime.now(ZoneInfo("Asia/Kuala_Lumpur")).date()
    date_candidates = []
    terminal_section = False
    for index, line in enumerate(cleaned):
        if re.search(r"\b(cashless transaction|card number|type\s*:?\s*sale)\b", line.text, re.I):
            terminal_section = True
        if re.search(r"\b(exp(?:iry)?\s*date|valid (until|thru)|date of birth)\b", line.text, re.I):
            continue
        candidate = _parse_date(line.text)
        if candidate and candidate <= local_today.isoformat():
            labelled = bool(re.search(r"\b(date|tarikh)\b", line.text, re.I))
            # The purchase date outranks a repeated card-terminal timestamp.
            rank = (3 if labelled else 2) if not terminal_section else 1
            date_candidates.append((rank, -index, candidate, line))
    date_evidence = []
    if date_candidates:
        selected_date = max(date_candidates, key=lambda candidate: candidate[:2])
        transaction_date, date_line = selected_date[2:]
        date_confidence = date_line.confidence
        date_evidence = [date_line.text]
    total, total_confidence, parser_warnings, total_evidence = _receipt_total(cleaned)
    if date_candidates:
        best_date_rank = max(candidate[0] for candidate in date_candidates)
        if len({candidate[2] for candidate in date_candidates if candidate[0] == best_date_rank}) > 1:
            transaction_date, date_confidence, date_evidence = "", 0.0, []
            parser_warnings.append("Printed purchase dates conflict; please confirm the receipt date.")

    # Items are priced rows ABOVE the totals block. Locating that boundary by
    # position (not a growing word blocklist) generalises across receipts: every
    # summary/payment row (subtotal, total, tax, change, loyalty balance) sits at
    # or below it. A small payment/tender set still drops tender lines that print
    # inside the item area (e.g. a card line above the subtotal).
    boundary = len(cleaned)
    for index, line in enumerate(cleaned):
        if _summary_boundary(line.text):
            boundary = index
            break

    items: list[dict[str, Any]] = []
    in_ringgit: list[bool] = []
    unpriced = False
    in_table = False
    pending_description: list[OCRLine] = []
    for line in cleaned[:boundary]:
        lowered = line.text.lower()
        if _table_header(line.text):
            in_table = True
            pending_description = []
            continue
        if in_table and re.fullmatch(r"\s*(?:product|item|description|qty|quantity|price)\s*", line.text, re.I):
            continue
        values = _money_values(line.text)
        if not values:
            # Explicit unpriced modifier/quantity rows belong to the last priced
            # product; they never become additional paid items or guessed prices.
            if items and re.match(r"^(?:\d+\s+|no\s+|without\s+|add[- ]?on\b)", lowered):
                modifier = re.sub(r"^\d+\s+", "", line.text).strip()
                items[-1].setdefault("modifiers", []).append(modifier)
            elif (items and not in_table and not _NON_ITEM_RE.search(lowered)
                  and not _parse_date(line.text) and re.match(r"^[A-Za-z]", line.text)
                  and not re.search(r"\b(invoice|order|cashier|server|receipt|thank you|tel|phone|date|tarikh)\b", lowered)
                  and not _TIME.search(line.text)):
                # Modifier rows can wrap without a quantity or an explicit table
                # heading. Preserve their wording without inventing extra prices.
                items[-1].setdefault("modifiers", []).append(line.text)
            elif in_table and not _NON_ITEM_RE.search(lowered) and not _parse_date(line.text) and re.search(r"[A-Za-z]", line.text):
                pending_description.append(line)
            continue
        if _script_kind(_AMOUNT.sub(" ", _plain(line.text))) in ("bill", "other", "payment") or _cancelled(_plain(line.text)) or _refund_row(line.text):
            pending_description = []
            continue  # a discount, change, payment, refund or cancelled product
        price, currency = _item_price(line.text)
        if re.match(r"\W*(?:less\b|disc(?:ounts?)?\b|diskaun\b|vouchers?\b|baucar\b|rebates?\b|savings?\b|you saved\b|amount\b)", lowered):
            pending_description = []
            continue  # taken off the bill, or a summary of it; not something bought
        if re.search(r"=|\b(?:rate|kadar)\b", lowered) and _FOREIGN.search(line.text):
            pending_description = []
            continue  # "EXCHANGE RATE 1 SGD = RM 3.30"
        if price is None and not _NON_ITEM_RE.search(lowered):
            unpriced = True  # printed in another currency, so it has no ringgit price
        if price is None or price <= 0 or _NON_ITEM_RE.search(lowered) or _qr_payment_row(line.text) or _parse_date(line.text):
            pending_description = []
            continue
        description = re.sub(r"\(\s*\)", "", _LABELLED_AMOUNT.sub("", line.text)).strip(" .:-\t$")
        if pending_description:
            prefix = " ".join(row.text for row in pending_description)
            description = prefix if not description or description.isdigit() else f"{prefix} {description}"
        if description and not description.isdigit():
            source_scores = [row.confidence for row in [*pending_description, line]]
            items.append({
                "description": description[:160],
                "amount": round(price, 2),
                "confidence": round(min(source_scores), 4) if all(score is not None for score in source_scores) else None,
            })
            in_ringgit.append(currency == "RM")
        pending_description = []
    if _printed_currency([line.text for line in cleaned]):
        # Among prices in another currency, only an item marked RM is certainly ringgit.
        unpriced = unpriced or not all(in_ringgit)
        items = [item for item, ringgit in zip(items, in_ringgit) if ringgit]

    # One watermark with no transaction evidence must remain an empty draft.
    if not transaction_date and total is None and not items:
        merchant, merchant_confidence = "", 0.0
    foreign = _foreign_currency(total_evidence, [line.text for line in cleaned])
    if foreign:
        # Same rule as the image reader: another currency is never shown as ringgit.
        total, total_confidence, total_evidence, items = None, 0.0, [], []
        parser_warnings.append(f"Receipt uses {foreign}; enter the equivalent amount in RM manually before saving.")
    elif unpriced:
        parser_warnings.append("Some purchased items have a missing or unreadable price; check the image and add them manually if needed.")
    return {
        "merchant": merchant,
        "transactionDate": transaction_date,
        "totalAmount": f"{total:.2f}" if total is not None else "",
        "suggestedCategory": "",
        "items": items,
        "confidence": {
            "merchant": round(merchant_confidence, 4) if merchant_confidence is not None else None,
            "transactionDate": round(date_confidence, 4) if date_confidence is not None else None,
            "totalAmount": round(total_confidence, 4) if total_confidence is not None else None,
            "category": 0.0,
        },
        "rawLines": [line.text for line in cleaned],
        "parserWarnings": parser_warnings,
        "fieldEvidence": {
            "merchant": [line.text for line in cleaned if _merchant_text(line.text) == merchant],
            "transactionDate": date_evidence,
            "totalAmount": total_evidence,
        },
    }


@lru_cache(maxsize=1)
def get_ocr_engine() -> Any:
    """Create one reusable English/Latin PaddleOCR v3 pipeline."""
    try:
        from paddleocr import PaddleOCR
    except ImportError as exc:
        raise RuntimeError("PaddleOCR is not installed. Install the backend OCR requirements first.") from exc
    return PaddleOCR(
        # Mobile detection is much smaller and faster on a student laptop CPU,
        # paired with the English mobile recognizer for Malaysian receipts.
        text_detection_model_name=os.environ.get("PADDLE_OCR_DETECTION_MODEL", "PP-OCRv5_mobile_det"),
        text_recognition_model_name=os.environ.get("PADDLE_OCR_RECOGNITION_MODEL", "en_PP-OCRv5_mobile_rec"),
        # Phone cameras commonly produce 12 MP images. A bounded detector input
        # avoids spending ARM CPU time on pixels that do not improve receipt OCR.
        text_det_limit_side_len=_positive_int_env("PADDLE_OCR_MAX_SIDE", 1600),
        text_det_limit_type="max",
        cpu_threads=_positive_int_env("PADDLE_OCR_CPU_THREADS", min(4, os.cpu_count() or 1)),
        # Without oneDNN, recognition dominates CPU time. One crop per batch avoids
        # padding short receipt rows to the longest line (~22% faster than default).
        text_recognition_batch_size=_positive_int_env("PADDLE_OCR_REC_BATCH_SIZE", 1),
        # Oracle Ampere uses Paddle's dynamic runner because the prebuilt ARM64
        # wheel can segfault while creating the static AnalysisPredictor.
        engine=os.environ.get("PADDLE_OCR_ENGINE") or None,
        # PaddlePaddle 3.3.x CPU (Windows and the Linux container) crashes in the
        # oneDNN PIR converter for OCR. Standard CPU kernels are slower but stable.
        enable_mkldnn=False,
        # Quarter-turn correction must precede grouping boxes into receipt rows.
        use_doc_orientation_classify=os.environ.get("PADDLE_OCR_DOC_ORIENTATION", "true").lower() not in ("0", "false", "no"),
        use_doc_unwarping=False,
        use_textline_orientation=False,
    )


def _result_payload(result: Any) -> dict[str, Any]:
    payload = getattr(result, "json", result)
    if callable(payload):
        payload = payload()
    if isinstance(payload, dict) and isinstance(payload.get("res"), dict):
        return payload["res"]
    return payload if isinstance(payload, dict) else {}


def run_paddle_ocr(image_bytes: bytes, engine: Any | None = None) -> list[OCRLine]:
    """Run PaddleOCR v3 against bytes and normalize its result shape."""
    if not image_bytes:
        raise ValueError("Receipt image is empty.")

    started = perf_counter()
    image, original_size = _prepare_ocr_image(image_bytes)
    prepared_ms = round((perf_counter() - started) * 1000, 2)
    inference_started = perf_counter()
    with _OCR_INFERENCE_LOCK:
        results = (engine or get_ocr_engine()).predict(image)
        raw: list[tuple[str, float, tuple[int, int, int, int] | None]] = []
        slopes: list[float] = []
        upright_image = None
        orientation = None
        for result in results:
            payload = _result_payload(result)
            # Keep the actual document-preprocessor image. Its coordinates match
            # the recognised boxes, so vision can inspect the same upright rows.
            preprocessing = (result.get("doc_preprocessor_res") if hasattr(result, "get")
                             else payload.get("doc_preprocessor_res")) or {}
            if hasattr(preprocessing, "get"):
                candidate_image = preprocessing.get("output_img")
                if getattr(candidate_image, "ndim", None) == 3:
                    upright_image = candidate_image
                angle = preprocessing.get("angle")
                if angle in (0, 90, 180, 270):
                    orientation = int(angle)
            texts = payload.get("rec_texts", [])
            scores = payload.get("rec_scores", [])
            polygons = payload.get("rec_polys")
            if polygons is not None:
                for polygon in polygons:
                    try:
                        left, right = polygon[0], polygon[1]
                        dx, dy = float(right[0] - left[0]), float(right[1] - left[1])
                        box = _bbox(polygon)
                        if box and dx > 2 * (box[3] - box[1]) and abs(dy / dx) <= .35:
                            slopes.append(dy / dx)
                    except (TypeError, IndexError, ValueError):
                        continue
            boxes = payload.get("rec_boxes", None)
            if boxes is None:
                boxes = payload.get("rec_polys", None)
            has_boxes = boxes is not None and len(boxes) >= len(texts)
            for index, text in enumerate(texts):
                if not str(text).strip():
                    continue
                score = float(scores[index]) if index < len(scores) else 0.0
                box = _bbox(boxes[index]) if has_boxes else None
                raw.append((str(text), score, box))
        # Require several lines to avoid estimating receipt skew from a logo.
        row_slope = median(slopes) if len(slopes) >= 3 else 0.0
        lines = OCRLines(_reconstruct_rows(raw, row_slope=row_slope))
        if upright_image is not None:
            import cv2
            encoded, buffer = cv2.imencode(".jpg", upright_image,
                                           [cv2.IMWRITE_JPEG_QUALITY, 95])
            if encoded:
                lines.verification_image = buffer.tobytes()
        lines.orientation = orientation

    event = {
        "event": "receipt_ocr",
        "input_bytes": len(image_bytes),
        "original_width": original_size[0],
        "original_height": original_size[1],
        "processed_width": int(image.shape[1]),
        "processed_height": int(image.shape[0]),
        "prepare_ms": prepared_ms,
        "inference_ms": round((perf_counter() - inference_started) * 1000, 2),
        "line_count": len(lines),
        "document_orientation": orientation,
    }
    LOGGER.info(json.dumps(event, separators=(",", ":")))
    return lines


def _add_review_status(result: dict[str, Any]) -> dict[str, Any]:
    """Flag fields that need a retake or explicit manual correction."""
    warnings: list[str] = list(result.get("parserWarnings", []))
    # Correcting every source ID is not proof that a collapsed document contains
    # every readable row. Report this independently of provider coverage status.
    if len(result.get("rawLines", [])) <= 5 and any(len(text) > 200 for text in result.get("rawLines", [])):
        warnings.append("Initial OCR merged receipt rows; check the recovered fields or rotate/crop and rescan.")
    records = [{**record, "finalText": text.strip()}
               for record in result.get("ocrVerification", {}).get("lines", [])
               for text in record["finalText"].splitlines() if text.strip()]
    verification = result.get("ocrVerification", {})
    if verification.get("unapplied"):
        warnings.append("Some image-verification decisions were rejected; check the receipt fields and products.")
    if result.get("verificationStatus") == "partial":
        warnings.append("Image verification is partial; some receipt rows remain unresolved.")
    if not result.get("items") and any(_table_header(r["finalText"]) for r in records):
        warnings.append("Product descriptions were not recovered; check the itemised receipt before saving.")
    critical_fields = (
        ("merchant", "Merchant"),
        ("transactionDate", "Receipt date"),
        ("totalAmount", "Total amount"),
    )
    for field, label in critical_fields:
        if not result.get(field):
            warnings.append(f"{label} was not detected.")
            continue
        if field == "merchant":
            sources = [r for r in records if _merchant_text(r["finalText"]) == result[field]]
        elif field == "transactionDate":
            sources = [r for r in records if _parse_date(r["finalText"]) == result[field]]
        else:
            evidence = result.get("fieldEvidence", {}).get(field, [])
            sources = [r for r in records if r["finalText"] in evidence]
        if not sources or any(r["status"] in ("uncertain", "unverified") for r in sources):
            warnings.append(f"{label} has not been visually verified.")
        if field in result.get("changedFields", []):
            warnings.append(f"{label} changed after image verification; please confirm it.")
        if field == "totalAmount" and not sources:
            warnings.append("Payable total is ambiguous; please check it.")
    headings = [r for r in records[:40] if re.search(r"\b(sdn|bhd|trading|mart|restaurant|cafe|gift|store|shop|delights|international)\b", r["finalText"], re.I) and not _money_values(r["finalText"]) and not _parse_date(r["finalText"])]
    if len(headings) > 1:
        warnings.append("Multiple business headings detected; please confirm the merchant.")
    if result.get("verificationStatus") in ("failed", "not_configured"):
        warnings.append("Image verification is unavailable; please check the receipt fields.")
    result["reviewRequired"] = bool(warnings)
    result["reviewWarnings"] = warnings
    return result


def extract_receipt(image_bytes: bytes, engine: Any | None = None, *,
                    allowed_categories: tuple[str, ...] = BUILTIN_NAMES) -> dict[str, Any]:
    """Interpret the image with Gemini; use the parser only on provider failure."""
    from app.receipt_extraction import extract_with_gemini

    started = perf_counter()
    ocr_failed = False
    try:
        lines = run_paddle_ocr(image_bytes, engine)
    except Exception:
        # A broken OCR engine must not prevent image-only interpretation.
        lines, ocr_failed = [], True
    image = getattr(lines, "verification_image", None) or image_bytes
    failure = "not_configured"
    try:
        result = extract_with_gemini(image, lines, allowed_categories=allowed_categories)
    except Exception as exc:
        result, failure = None, "failed"
        LOGGER.warning("receipt extraction provider failure: %s", type(exc).__name__)
    if result is None:
        result = parse_receipt(lines)
        if result["items"]:
            category, confidence, _ = classify_category(result["merchant"], result["items"],
                                                        allowed_categories=allowed_categories)
            result["suggestedCategory"] = category
            result["confidence"]["category"] = round(confidence, 4)
        warnings = list(result.get("parserWarnings", []))
        warnings.insert(0, "Gemini could not read this receipt. These are OCR fallback results; review all fields before saving.")
        for field, label in (("merchant", "Merchant"), ("transactionDate", "Receipt date"), ("totalAmount", "Total amount")):
            if not result.get(field):
                warnings.append(f"{label} was not detected.")
        result.update(extractionSource="ocr_fallback", verificationStatus=failure,
                      enhancementStatus=failure, reviewRequired=True, reviewWarnings=warnings)
    elif any(_refund_row(row) for line in lines for row in line.text.splitlines()):
        # The text on the receipt says money went back, so the total needs the user's word.
        result["reviewWarnings"] = list(dict.fromkeys([*result["reviewWarnings"], "Printed payable amounts conflict; please confirm the total."]))
        result.update(reviewRequired=True, verificationStatus="partial")
    if ocr_failed:
        result["reviewWarnings"].append("Supporting OCR was unavailable; check the image against the extracted fields.")
        result["reviewRequired"] = True
    result["rawLines"] = [line.text for line in lines]
    result["imagePreparation"] = {"documentOrientation": getattr(lines, "orientation", None)}
    LOGGER.info(json.dumps({"event": "receipt_extraction", "source": result["extractionSource"],
        "elapsed_ms": round((perf_counter() - started) * 1000, 2),
        "review_required": result["reviewRequired"], "ocr_failed": ocr_failed,
        "provider": result.get("extractionMetadata", {})}, separators=(",", ":")))
    return result
