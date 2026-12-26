"""Hard boundaries between coaching text and confirmation-gated app actions."""

from __future__ import annotations

import re
from typing import Any


WRITE_TOOL_NAMES = frozenset({"prepare_reminder", "prepare_report"})

_ACTION_OBJECT = (
    r"(?:reminders?|reports?|transactions?|budgets?|limits?|categor(?:y|ies)|"
    r"(?:savings?\s+)?goals?|alerts?|notifications?|backups?|records?)"
)
_WRITE_VERB = (
    r"(?:set|creat(?:e|ed)|schedul(?:e|ed)|add(?:ed)?|generat(?:e|ed)|"
    r"sav(?:e|ed)|updat(?:e|ed)|delet(?:e|ed)|remov(?:e|ed)|"
    r"cancel(?:led|ed)|record(?:ed)?|export(?:ed)?|download(?:ed)?|"
    r"submit(?:ted)?|send|sent|notif(?:y|ied)|remind(?:ed)?|"
    r"rais(?:e|ed)|lower(?:ed)?|increas(?:e|ed)|reduc(?:e|ed)|chang(?:e|ed)|adjust(?:ed)?|reset|mov(?:e|ed)|reschedul(?:e|ed)|postpon(?:e|ed)|renam(?:e|ed)|mark(?:ed)?)"
)
_COMPLETED_STATE = (
    r"(?:set|created|scheduled|added|generated|saved|updated|deleted|"
    r"removed|cancelled|canceled|recorded|exported|downloaded|submitted|"
    r"sent|ready(?:\s+for\s+download)?)"
)

_FIRST_PERSON_WRITE_CLAIM = re.compile(
    rf"\b(?:i(?:['\u2019](?:ll|ve))?|we(?:['\u2019](?:ll|ve))?|"
    rf"fincoach|the\s+app)\s+"
    rf"(?:(?:will|have|has|just|already)\s+)*(?:gone\s+ahead\s+and\s+|now\s+)?{_WRITE_VERB}\b"
    rf".{{0,100}}\b{_ACTION_OBJECT}\b",
    re.IGNORECASE,
)
_DIRECT_REMINDER_PROMISE = re.compile(
    r"\b(?:i(?:['\u2019]ll)?|we(?:['\u2019]ll)?)\s+"
    r"(?:(?:will|can)\s+)?(?:remind|notify|alert)\s+"
    r"(?:you|me|us|him|her|them)\b",
    re.IGNORECASE,
)
# "Your reminder has been created" claims an action; "27 transactions recorded", "the largest
# category recorded" and "only one transaction is recorded for Rent" describe the records.
_COUNTED = (
    r"(?:\d+|no|none|only|one|two|three|four|five|six|seven|eight|nine|ten|several|many|most|more|fewer|few|"
    r"all|both|every|each|any|some|largest|biggest|smallest|highest|lowest|first|last|latest|recent|top|single)"
)
_PASSIVE_STATE = re.compile(
    rf"(?P<before>(?:[\w'\u2019-]+\s+){{0,3}})(?P<object>{_ACTION_OBJECT})\s+"
    rf"(?:(?:of|for|on|from|to)\s+(?:[^.!?;]|(?<=\d)\.(?=\d)){{1,40}}?\s+)??"
    rf"(?P<verb>is|was|has\s+been)\s+(?P<now>now\s+)?(?P<state>{_COMPLETED_STATE})\b(?P<rest>[^.!?]*)",
    re.IGNORECASE,
)
# A record can be "set at RM300.00" or "recorded for Rent"; a reminder or report that
# "is set for tomorrow" can only have been made by the app.
_RECORD_OBJECT = re.compile(r"(?:transactions?|budgets?|limits?|categor(?:y|ies)|(?:savings?\s+)?goals?|records?)", re.IGNORECASE)
# "A limit was set for Food" says how things are, whatever was read this turn.
_LIMIT = re.compile(r"limits?", re.IGNORECASE)
_RECORD_STATE = re.compile(r"(?:set|recorded|saved|added)", re.IGNORECASE)
_RECORD_DETAIL = re.compile(r"\s+(?:at|as|to|for|on|under|in)\b", re.IGNORECASE)
# "Reminder created." or "Report generated and saved." is a whole statement: nothing but the
# thing and what happened to it. With a verb before or after, it only describes the thing.
_FINITE_VERB = (
    r"(?:is|are|was|were|be|been|has|have|had|do|does|did|can|could|will|would|total(?:s|led)?|make|makes|made|"
    r"come|comes|came|add|adds|cover|covers|show|shows|went|go|goes|rose|fell|cost|costs)"
)
_JOINING_WORD = r"(?:with|of|from|across|among|in|for|by|on|at|because|since|as|than)"
_WHOLE_STATEMENT = re.compile(
    rf"(?:^|[.!?;:,\n\u2014\u2013]\s*|\s-\s+|\band\s+)"
    rf"(?:(?!(?:{_FINITE_VERB}|{_JOINING_WORD}|{_COUNTED})\b)[\w'\u2019-]+\s+){{0,4}}{_ACTION_OBJECT}\s+{_COMPLETED_STATE}\b"
    rf"(?:\s+and\s+{_COMPLETED_STATE}\b)?"
    rf"(?=\s*(?:$|[.!?,;:\n\u2014\u2013])|\s+(?:successfully|now)\b|\s+(?:for|to|at|on|under)\b(?![^.!?]*\b{_FINITE_VERB}\b))",
    re.IGNORECASE,
)
# "Done, I saved it to your goal." answers a request; "once the big payments are done, look at
# your savings goal" does not.
_DONE_ACTION_CLAIM = re.compile(
    rf"(?:^|[.!?;:]\s+|\b(?:it|that)(?:['\u2019]s|\s+is)\s+(?:now\s+)?)(?:all\s+)?(?:done|set|completed)\b\s*[,.!:;\u2013\u2014-].{{0,80}}\b{_ACTION_OBJECT}\b",
    re.IGNORECASE,
)
# "Your limit has been raised": only the app or the user can do that, spending itself cannot.
_CHANGED_FOR_YOU = re.compile(
    rf"\b{_ACTION_OBJECT}\s+(?:has|have)\s+(?:just\s+|now\s+)?been\s+(?:raised|lowered|increased|reduced|changed|adjusted|reset|moved|rescheduled|renamed)\b", re.IGNORECASE)
# The same claims in Malay and Chinese: someone of the app did it, or the thing has been done.
_MS_OBJECT = r"(?:peringatan|bajet|belanjawan|had|matlamat|sasaran|laporan|transaksi|rekod|kategori|amaran|notifikasi|pemberitahuan)"
_MS_STEM = r"(?:tetapkan|cipta|buat|kemas\s*kini(?:kan)?|simpan|tambah|padam|hantar|jadual(?:kan)?|tukar|ubah|rekod(?:kan)?|sedia(?:kan)?|aktif(?:kan)?|set)"
_MS_DOES = rf"(?:(?:me|mem|men|meng|meny)?{_MS_STEM}|menetapkan|mencipta|mengemas\s*kini|menyimpan|menambah|menukar|menyediakan)"
_MS_DONE = r"di(?:tetapkan|cipta|buat|kemas\s*kini(?:kan)?|simpan|tambah|padam|hantar|jadualkan|tukar|ubah|rekodkan|sediakan|aktifkan|set)"
_MS_US = r"(?:saya|kami|fincoach|aplikasi\s+ini)"
_ZH_OBJECT = r"(?:提醒|预算|預算|限额|限額|目标|目標|报告|報告|交易|记录|記錄|类别|類別|通知)"
_ZH_DOES = (r"(?:更新|改成|改为|改為|调高|調高|调低|調低|设置|設置|设定|設定|设好|設好|创建|創建|建立|添加|新增|删除|刪除|修改|调整|調整|保存|储存|儲存|生成|发送|發送|安排|取消)")
_OTHER_LANGUAGE_CLAIMS = (
    re.compile(rf"\b{_MS_US}\s+(?:telah|sudah|dah|baru\s+(?:sahaja|saja)|berjaya|akan)\s+(?:berjaya\s+)?{_MS_DOES}\b[^.!?]{{0,60}}?\b{_MS_OBJECT}\b"
               rf"|\b{_MS_US}\s+akan\s+(?:meng)?(?:ingat|makluml?|maklum|beritahu)(?:kan|i)?\b", re.IGNORECASE),
    re.compile(rf"\b{_MS_OBJECT}\b(?:\s+(?!yang\b)[\w'\u2019-]+){{0,4}}?\s+(?:telah|sudah|dah|berjaya|kini|selesai)\s+(?:berjaya\s+)?(?P<done>{_MS_DONE})\b(?P<rest>[^.!?]*)"
               rf"|(?:^|[.!?]\s*|\bselesai[,!.]\s*){_MS_OBJECT}(?:\s+anda)?\s+(?:berjaya\s+)?{_MS_DONE}\s*(?:$|[.!])", re.IGNORECASE),
    re.compile(rf"(?:我|我们|我們|FinCoach|系统|系統)\s*(?:(?:已经?|已經|刚刚?|剛剛?|会|會|将|將|来|來)\s*)?(?:(?:帮|幫|为|為|替|给|給)(?:你|您)\s*)?"
               rf"(?:(?<=[已经經你您])\s*{_ZH_DOES}[^。！？，,]{{0,10}}?{_ZH_OBJECT}|{_ZH_DOES}\s*(?:了|好了?)|(?:把|将|將)?[^。！？，,]{{0,12}}?{_ZH_OBJECT}[^。！？，,]{{0,6}}?{_ZH_DOES}[^。！？，,]{{0,8}}?(?:了|好了?)|(?<=[会會将將])\s*(?:提醒|通知)(?:你|您))"),
    re.compile(rf"{_ZH_OBJECT}[^。！？，,]{{0,6}}?(?:已经?|已經|刚刚?|剛剛?)\s*(?:帮你|幫你|为你|為你)?\s*(?P<zh_done>{_ZH_DOES})(?P<zh_rest>[^。！？]*)"),
)
# "Bajet anda telah ditetapkan pada RM1,100", "预算已经设定为RM1,100": how a record is, not an action.
_MS_RECORD_STATE = re.compile(r"(?:ditetapkan|diset)(?=\s+(?:pada|sebanyak|kepada|untuk)\b)|direkodkan(?=\s+(?:pada|dalam|untuk|bagi|setakat|bulan|di)\b)", re.IGNORECASE)
_ZH_RECORD_STATE = re.compile(r"^\s*(?:为|為|在|是)")
_OTHER_LANGUAGE_OFFER = re.compile(
    rf"\b{_MS_US}\s+(?:boleh|dapat)\s+(?:bantu\s+(?:anda\s+)?|tolong\s+(?:anda\s+)?)?{_MS_DOES}\b[^.!?]{{0,60}}?\b(?:peringatan|laporan|amaran|notifikasi|transaksi|rekod)\b"
    rf"|(?:我|我们|我們|FinCoach)\s*(?:可以|能|能够)\s*(?:(?:帮|幫|为|為|替|给|給)(?:你|您)\s*)?{_ZH_DOES}[^。！？]{{0,12}}?(?:提醒|报告|報告|交易|记录|記錄|通知)", re.IGNORECASE)
# An offer uses the plain verb ("I can set a reminder"). "Your recorded budget"
# only describes something, so finished forms are left out here.
_OFFER_VERB = (
    r"(?:set|create|schedule|add|generate|save|update|delete|remove|cancel|"
    r"record|export|download|submit|send|notify|remind)"
)
_FIRST_PERSON_ACTION_OFFER = re.compile(
    rf"\b(?:(?:i|we)\s+(?:can|could|will|would|am\s+able\s+to|"
    rf"are\s+able\s+to).{{0,120}}|would\s+you\s+like\s+me\s+to\s+|"
    rf"let\s+me\s+){_OFFER_VERB}\b.{{0,100}}\b{_ACTION_OBJECT}\b",
    re.IGNORECASE,
)
# "I can't create a record" is an honest answer, not an offer.
_NEGATED_ABILITY = re.compile(
    r"\b(?:i|we)\s+(?:can(?:['\u2019]t|not|\s+not)|could(?:n['\u2019]t|\s+not)|"
    r"won['\u2019]t|will\s+not|would(?:n['\u2019]t|\s+not))\b"
    r"(?:(?!\bbut\b|\b(?:i|we)\s+(?:can|could|will|would)\b|\bwould\s+you\b|\blet\s+me\b)[^.!?])*",
    re.IGNORECASE,
)
# Helping someone choose a budget or goal is normal coaching. Helping with a
# reminder or report is not: only the app can make those.
_BUDGET_HELP = re.compile(
    r"\bhelp\s+you\b(?:(?!\b(?:reminders?|reports?|alerts?|notifications?|transactions?|"
    r"records?|backups?)\b)[^.!?])*?\b(?:budgets?|savings?\s+goals?)\b",
    re.IGNORECASE,
)
_SENTENCE_BREAK = re.compile(r"(?<=[.!?])\s+")
_NEGATED_ACTION_STATE = re.compile(
    rf"\bno\b.{{0,80}}\b{_ACTION_OBJECT}\b.{{0,30}}"
    rf"(?:(?:is|was)\s+|has\s+been\s+){_COMPLETED_STATE}\b|"
    rf"\b{_ACTION_OBJECT}\s+(?:(?:is|was)\s+|has\s+been\s+)"
    rf"not\s+{_COMPLETED_STATE}\b",
    re.IGNORECASE,
)


def has_structured_action_ui(ui_payload: Any) -> bool:
    """Return true only for a server-produced clarification or action card."""
    return isinstance(ui_payload, dict) and ui_payload.get("type") in {
        "clarification",
        "action",
    }


def _claims_in_other_languages(text: str, about_records: bool) -> bool:
    for pattern in _OTHER_LANGUAGE_CLAIMS:
        for match in pattern.finditer(text):
            found = match.groupdict()
            if about_records and found.get("done") and _MS_RECORD_STATE.match(text, match.start("done")):
                continue
            if about_records and found.get("zh_done") and _ZH_RECORD_STATE.match(found["zh_rest"]):
                continue
            return True
    return False


def _claims_completed_action(text: str, about_records: bool) -> bool:
    """Whether a text says that the app created, saved or changed something."""
    if _WHOLE_STATEMENT.search(text):
        return True
    for match in _PASSIVE_STATE.finditer(text):
        if re.search(rf"\b{_COUNTED}\s", match.group("before"), re.IGNORECASE):
            continue
        if ((about_records or _LIMIT.fullmatch(match.group("object")))
                and match.group("verb").casefold() in ("is", "was") and not match.group("now")
                and _RECORD_OBJECT.fullmatch(match.group("object")) and _RECORD_STATE.fullmatch(match.group("state"))
                and _RECORD_DETAIL.match(match.group("rest"))):
            continue
        return True
    return False


def is_unverified_action_claim(
    content: str,
    *,
    has_action_ui: bool,
    about_records: bool = False,
) -> bool:
    """Identify action promises that are unsupported by structured app state.

    ``about_records`` is for text about records that were read this turn: there
    "your budget is set at RM300.00" describes the record.
    """
    if has_action_ui:
        return False
    text = " ".join(str(content or "").split())
    return bool(
        _FIRST_PERSON_WRITE_CLAIM.search(text)
        or _DIRECT_REMINDER_PROMISE.search(text)
        or _claims_completed_action(_NEGATED_ACTION_STATE.sub("", text), about_records)
        or _DONE_ACTION_CLAIM.search(text)
        or _CHANGED_FOR_YOU.search(text)
        or _claims_in_other_languages(text, about_records)
    )


def ground_unverified_action_claim(
    content: str,
    *,
    has_action_ui: bool,
) -> str:
    """Replace unsupported action claims with a deterministic safe response."""
    if not is_unverified_action_claim(content, has_action_ui=has_action_ui):
        return content
    return (
        "App action not completed. Reminder or report not created; no FinCoach "
        "record was changed. "
        "Make an explicit reminder or report request, review the action card, "
        "and confirm it before FinCoach changes anything."
    )


def ground_disabled_action_offer(content: str) -> str:
    """Remove first-person write offers while Coaching is advice-only."""
    text = " ".join(str(content or "").split())
    # One sentence at a time: "I can see your spending. You can set a budget in
    # the app." offers nothing.
    if not _OTHER_LANGUAGE_OFFER.search(text) and not any(
        _FIRST_PERSON_ACTION_OFFER.search(_BUDGET_HELP.sub("", _NEGATED_ABILITY.sub("", sentence)))
        for sentence in _SENTENCE_BREAK.split(text)
    ):
        return content
    return (
        "AI Coaching is advice-only and cannot create reminders or reports. "
        "To add or change a reminder, open Alerts > Manage reminders. "
        "I can still help you plan the payment or understand your finances."
    )


def bounded_tool_definitions(
    definitions: list[dict],
    *,
    requested_write_tool: str | None = None,
    writes_enabled: bool = True,
) -> list[dict]:
    """Expose read tools plus at most one explicitly requested write tool."""
    allowed_write_tool = (
        requested_write_tool
        if writes_enabled and requested_write_tool in WRITE_TOOL_NAMES
        else None
    )
    bounded: list[dict] = []
    for definition in definitions:
        function = definition.get("function")
        name = function.get("name") if isinstance(function, dict) else None
        if name in WRITE_TOOL_NAMES and name != allowed_write_tool:
            continue
        bounded.append(definition)
    return bounded
