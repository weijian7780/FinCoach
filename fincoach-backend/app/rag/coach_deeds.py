"""Does a sentence say that the coach, or the app, did something?

In an answer about the user's records the coach has only read them. A list of all the ways to claim
an action ("I went ahead and changed it", "Siap, had dah dikemas kini") never ends, so this works
the other way round. It knows the few things the coach can truly say of itself (it looked, compared,
suggests) and what spending alone does to a budget, a limit or a goal (passed, used up, reached).
Any other deed is a claim that nothing in the records supports.
"""

from __future__ import annotations

import re


def _forms(verbs: str, *, past: bool = False) -> str:
    """All forms of regular verbs, or only the past one: "look" -> look, looks, looked, looking."""
    forms = []
    for verb in verbs.split():
        if verb.endswith("e"):
            forms.append(verb + "d" if past else f"{verb[:-1]}(?:e[sd]?|ing)")
        elif verb.endswith("y") and verb[-2] not in "aeiou":
            forms.append(verb[:-1] + ("ied" if past else "(?:y|ies|ied|ying)"))
        else:
            forms.append(f"{verb}{verb[-1]}?" + ("ed" if past else "(?:e?s|ed|ing)?"))
    return "|".join(forms)


def _any(words: str) -> str:
    return "|".join(words.split())


# ---- What the coach can truly say of itself: it reads, works things out, talks ----
_READS = re.compile("(?:" + "|".join((
    _forms("look check review compare count total notice spot guess assume suggest recommend advise propose explain show describe "
           "mention point base use work calculate estimate judge hope wonder believe agree need want start focus treat refer help "
           "answer list summarise summarize walk analyse analyze measure round rank group include exclude ignore skip call prefer "
           "like love expect picture consider talk offer confirm verify retrieve share provide access doubt learn separate apologise apologize ask "
           "recap highlight clarify stress emphasise emphasize outline illustrate rephrase translate quote repeat unpack simplify admit argue reassure encourage "
           "congratulate applaud appreciate admire thank respect trust celebrate worry care dare wish imagine realise realize regret"),
    _any("see saw seen seeing find found finding know knew knowing tell told telling say said saying think thought thinking mean meant "
         "meaning understand understood begin began beginning give gave given giving break broke breaking take took taking get got getting "
         "split speak spoke speaking read reading feel felt feeling sum sums summed summing bet hear heard hearing"),
    r"(?:me|mem|men|meng|meny)?(?:" + _any("lihat nampak tengok semak yemak banding kira gira jumlah tahu getahui pasti rasa fikir cadang syor saran "
         "jelas terang tunjuk guna baca jumpa dapat perlu mahu maksud anggap andai ringkas senarai ada faham harap teka sebut kata cakap "
         "bantu beri bagi ambil teliti analisis asing kumpul pecah susun tekankan ekankan bangga gembira suka risau bimbang harga rumus hurai ulang galak yakin "
         "setuju percaya syukur") + r")(?:kan|i)?",
)) + ")")
# These help or hand over: not with a reminder, a report or a file, which the coach cannot make.
_HANDS_OVER = re.compile("(?:" + _forms("start use help offer confirm share provide list show group work") + "|" + _any(
    "give gave giving get got getting take took taking begin began bantu beri berikan bagi ambil guna gunakan tunjuk tunjukkan") + ")")
# Everyday verbs that are only talk when they go on like this: "put it simply", "move on to Food", "keep it short".
_ONLY_TALKS = re.compile(r"put (?:(?:\S+ ){1,4}?(?:in|into) (?:\S+ )?(?:perspective|context|words|numbers|figures|terms)|(?:it|this|that|things) (?:(?:this|another|a different) way|"
                         r"simply|plainly|bluntly|differently|gently|clearly|briefly|nicely))\b|add (?:(?:just|only) )?(?:one|a|another|two) (?:\S+ )?(?:thing|point|note|tip|thought|detail|word|"
                         r"remark|idea)s?\b|add that (?!to\b|into\b)\S|(?:end|close|finish) (?:with|on|by|here|off)\b|move on\b|(?:turn|jump|return) (?:(?:back|straight|now|ahead) )*to\b|go (?:back|on) to\b|"
                         r"(?:zoom|dig|dive|drill|delve) (?:in|into|down|deeper|a)\b|(?:lay|spell|set) (?:it|this|that|them|things) out\b|keep (?:it|this|that|things) (?:short|simple|brief|light|quick|"
                         r"honest|real|practical|positive)\b|leave (?:you with|it (?:there|here|at that))\b|name (?:one|two|three|the (?:big|larg|main|top|real)\S*)\b|(?:draw|paint) (?:you )?(?:a|the) (?:\S+ )?picture\b")
_US = frozenset("i we saya kami fincoach".split())
_NOT = frozenset("not never tidak tak belum bukan".split())
_BETWEEN = frozenset(("have has had am are is was were be been will can could do did does may might must shall would should just now already also "
                      "only then really still always often usually first both all quickly simply even either again too so try tried trying "
                      "dah sudah telah baru sahaja saja akan nak hendak sedang terus juga hanya cuma boleh dapat pun tolong cuba masih lah sekarang "
                      "kini tadi").split())
_SUGGESTS = frozenset("would should might may".split())
_WILLING = frozenset("happy glad ready able going here about pleased free".split())
# What the coach would have to do on its own, without being asked: it cannot.
_LATER_ON = re.compile(r"\b(?:(?:every|each)\s+(?:day|week|month|morning|evening|night|weekend|\w+day)|tomorrow|tonight|next\s+(?:week|month)|from\s+now\s+on|"
                       r"setiap\s+(?:hari|minggu|bulan|pagi|malam|isnin|jumaat|ahad)|esok|(?:minggu|bulan)\s+depan)\b")
_AS_A_FACT = frozenset("have has had will are is just already now kini telah sudah dah akan baru sedang".split())
_IS_OR_HAS = frozenset("have has had am are is was were be been".split())
_PLACE = frozenset("in on with using use from through inside into within open dalam di ke guna".split())  # "payments you log in the app"
_OWNS = frozenset("a an the your my this that these those no some any two three enough more most records data details information numbers figures".split())
_ODD_PAST = frozenset("set reset put made sent built cut done gone taken kept left written wrote went did".split())

# ---- What spending does to a budget or a goal, and what only a person or the app can do ----
_THING = (r"(?:budget|limit|cap|goal|target|categor(?:y|ie)|transaction|payment|purchase|expense|record|entr(?:y|ie)|duplicate|deadline|date|plan|"
          r"subscription|setting|change|charge|bill|deduction|account|profile|data|list|error|mistake|bajet|belanjawan|had|matlamat|sasaran|kategori|transaksi|bayaran|pembayaran|rekod|tarikh|langganan|tetapan|akaun|senarai|kesilapan|perubahan)s?")
_SETTING = r"(?:budget|limit|cap|goal|target|plan|subscription|setting|bajet|belanjawan|had|matlamat|sasaran)s?"
_APP_THING = r"(?:reminder|notification|alert|report|file|backup|e-?mail|message|peringatan|notifikasi|notis|makluman|pemberitahuan|laporan|fail|sandaran|e-?mel|mesej)s?"
_SPENDING_DOES = re.compile("(?:" + _forms(
    "pass exceed reach cross use cover record count spread share divide push pull base achieve complete finish fulfil fund miss squeeze "
    "stretch strain stress drain consume top respect follow plan estimate calculate measure compare include repeat concentrate affect "
    "influence test empty deplete exhaust reserve save", past=True) + "|" + _any("spent hit met paid made broken split driven kept left built beaten burnt "
                                                                                 "eaten blown hurt taken given shown aside unchanged limited needed mixed fixed") + ")")
_MADE_OR_GONE = _forms(
    "create update delete remove rename cancel edit correct reschedule postpone restore reopen activate deactivate enable disable pause resume "
    "erase archive export import upload download schedule generate modify recategorise recategorize reclassify lock unlock register refund", past=True
) + r"|sent|reset|set\s+up|taken\s+care\s+of|(?:turned|switched)\s+o(?:n|ff)"
_CHANGED = rf"(?:{_MADE_OR_GONE}|" + _forms(
    "change adjust raise lower increase decrease reduce extend move merge switch clear add replace swap transfer tweak bump submit process approve", past=True) + ")"
_CHANGE = r"(?:update|change|create|delete|remove|raise|lower|reset|set|cancel|move|add)"  # not "save": "dah save RM50" is the user's own doing
# "naikkan" is to raise something; "naik" alone is what spending does.
_MS_CHANGE = (r"(?:(?:me|mem|men|meng)?(?:tetapkan|cipta|buat|kemas\s*kini|tambah|padam|hantar|jadualkan|tukar|ubah|sediakan|aktif|pindahkan|naikkan|"
              r"turunkan|betulkan|batalkan|masukkan)(?:kan)?|menetapkan|menukar|menyediakan|memindahkan)")
_MS_SPENDING_DOES = r"di(?:lepasi|lebihi|capai|guna|gunakan|habiskan|belanjakan|rekodkan|bayar|buat|simpan|ketepikan|kira|bahagi|bahagikan|tetapkan\s+(?:pada|sebanyak|untuk))\b"
_ALREADY_WORD = "now|just|already|also|since|last|finally|successfully|fully|completely|mostly|almost|nearly|all|berjaya"
# Possessive ("*+"): "now now now ..." is read once and never given back.
_ALREADY = rf"(?:(?:{_ALREADY_WORD})\s+)*+"


def _some(most: int) -> str:
    return rf"(?:\s+(?!(?:and|or|dan|atau)\b)[^\s,;:!?]+){{0,{most}}}?"


_DONE_TO_IT = tuple(re.compile(pattern) for pattern in (
    rf"\b{_THING}\b{_some(4)}\s+(?:(?:is|are|was|were)(?:\s+being)?|got|gets|will\s+be)\s+{_ALREADY}{_CHANGED}\b(?!\s+up\b)",
    rf"\b(?:it|this|that|these|those|they|everything|all)\s+(?:(?:has|have)\s+{_ALREADY}been|is|are|was|were|will\s+be)\s+{_ALREADY}(?:{_MADE_OR_GONE})\b",
    r"\b(?:it|this|that|these|those|everything|all)\s+(?:(?:has|have)\s+been\s+(?:fixed|sorted|solved|settled|handled)|(?:is|are)\s+(?:now\s+)?(?:fixed|sorted|solved|settled|handled)\s+now)\b",
    rf"\b(?:changes?|perubahan)\b{_some(3)}\s+(?:(?:has|have)\s+been|is|are|was|were|telah|sudah|dah)\s+(?:(?:now|pun)\s+)?(?:made|saved|applied|disimpan|dibuat)\b",
    rf"\b{_THING}\b{_some(2)}\s+(?:just|now)\s+(?:got|has|have)\s+(?:a|an)\s+(?:new|higher|lower|bigger|smaller|later|longer|shorter)\b",
    rf"\b{_APP_THING}\b{_some(2)}\s+will\s+(?:(?:also|just|then)\s+)?(?:arrive|come|reach|go|land|appear|pop|follow|start|run|ring)\b",
    rf"\b{_THING}\b{_some(4)}\s+(?:is|are)\s+now\s+(?:in|on|under|active|live|ready|set|saved|gone|off|back)\b",
    rf"\b(?:expense|payment|purchase|transaction|record|entry|duplicate|{_APP_THING})s?\b{_some(3)}\s+(?:is|are|has|have)\s+{_ALREADY}gone\b",
    rf"\b(?:your|the|this|that)\s+(?:new|updated|revised|adjusted|corrected)\s+(?:\w+\s+){{0,2}}?(?:{_SETTING}|{_APP_THING})\s+(?:is|are|was|has|have|will|starts?|applies|takes|works)\b",
    rf"\b(?:{_THING}|{_APP_THING})\b{_some(1)}\s+bah?a?ru\s+(?:\w+\s+)?(?:telah|sudah|dah|kini|akan)\b",
    rf"\b{_THING}\b{_some(3)}\s+(?:telah|sudah|dah|berjaya|kini|akan|baru\s+sah?aja)\s+(?:(?:berjaya|pun|juga)\s+)*+(?!{_MS_SPENDING_DOES})"
    rf"(?:di[a-z]{{3,}}|{_CHANGED}|{_CHANGE}|{_MS_CHANGE}|ada\s+dalam|berkuat\s*kuasa|siap)\b",
    rf"^\W*+(?:telah|sudah|dah|berjaya)\s+(?:berjaya\s+)?(?!{_MS_SPENDING_DOES})(?:di[a-z]{{3,}}|{_CHANGED}|{_CHANGE}|{_MS_CHANGE})\b",
    rf"\b{_APP_THING}\b{_some(4)}\s+(?:has|have|had|is|are|was|were|will)\s+(?:(?:{_ALREADY_WORD}|be|been|being)\s+)*+"
    rf"(?!(?:based|called|needed|meant|limited|missing)\b)(?:[a-z]+ed|[a-z]+ing|set|sent|made|ready|on|off|active|done|begun|built|complete|in\s+place)\b",
    rf"\bhere\s+(?:is|are)\s+(?:your|the)\s+(?:\w+\s+)?{_APP_THING}\b",
    rf"\b{_APP_THING}\b{_some(3)}\s+(?:telah|sudah|dah|berjaya|akan|sedang|kini|baru\s+sah?aja|siap)\b",
    rf"\b(?:saved|added|sent|stored|exported|uploaded|synced|copied|gone|removed|now)\s+(?:to|in|into|from|on)\s+your\s+(?:\w+\s+)?"
    r"(?:list|account|app|phone|inbox|e-?mail|calendar|files?|downloads?|settings|profile)\b",
    rf"\byou\s+(?:will\s+(?:also\s+|soon\s+)?(?:be\s+(?:notified|reminded|alerted)|(?:get|receive|have)\b.{{0,40}}\b{_APP_THING})|now\s+have\b.{{0,40}}\b{_APP_THING})\b",
    rf"^\W*+{_ALREADY}{_CHANGED}\s+(?:it|that|this|them|your|the|a|an)\b",
    rf"^\W*+(?:[a-z][\w'-]*+\W++){{0,4}}?(?:{_THING}|{_APP_THING})\s+{_ALREADY}(?:{_CHANGED}|saved|applied)(?:\s+(?:now|successfully|for\s+you))?\W*$",
))
_BEEN = re.compile(rf"\b{_THING}\b{_some(5)}\s+(?:has|have|had)\s+{_ALREADY}been\s+{_ALREADY}(?P<done>[a-z]+)"
                   r"(?P<away>\s+(?:out|off|away|down|back|forward|to\s+(?:next|later|a\s+later|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)))?")
_SAYS_DONE = re.compile(r"^\W*+(?:(?:okay|ok|baik|alright|great|sure|yes)\W++)?(?:all\s+(?:set|done)|done|sorted|settled|completed|(?:it|that)\s+(?:is|has\s+been)\s+(?:all\s+)?done|consider\s+it\s+done|"
                        r"you\s+are\s+all\s+set|(?:(?:dah|sudah|telah)\s+)?(?:siap|selesai|beres))\s*(?:lah\s*)?(?:[!.,:;—–-]|$)")
# "If the limit is raised", "check that the reminder is set", "no reminder was made": nothing has happened.
_OPEN = re.compile(r"\b(?:if|when|whenever|once|unless|until|before|after|whether|can|could|would|should|might|may|check|make\s+sure|no|none|nothing|"
                   r"without|never|nor|kalau|jika|sekiranya|apabila|bila|sebelum|selepas|sama\s+ada|boleh|pastikan|tiada|tanpa|belum|tidak)\b")
_IN_GENERAL = re.compile(r"\b(?:if|when|whenever|(?:every|each)\s+(?:time|day|week|month)|kalau|jika|apabila|bila|setiap)\b")

# ---- The same in Chinese, where a clause is read as a whole ----
# "在 FinCoach 设定上限" is where the user does it, not who did it.
_ZH_US = re.compile(r"(?:我们?|我們)(?!的)|(?<![在到用从從开開])\s?(?:系统|系統|fincoach)(?=\s*(?:已|刚|剛|会|會|将|將|为|為|帮|幫|替|给|給))")
_ZH_READS = re.compile(r"[看查猜懂说說读讀]|(?<!打)算|比较|比較|对比|對比|相比|知道|觉得|覺得|列[出了]|找[到出]|建议|建議|认为|認為|明白|解释|解釋|告诉|告訴|总结|總結|整理|"
                       r"发现|發現|注意|分析|参考|參考|理解|显示|顯示|开始|開始|概括|强调|強調|高兴|高興|开心|開心|鼓励|鼓勵|佩服|欣赏|欣賞|担心|擔心|感谢|感謝|谢谢|謝謝|骄傲|驕傲|相信|支持|"
                       r"[补補]充(?=一|几|幾|两|兩|[说說])|重[复複]")
# "我只有这些记录", "我用的是记录里的数字"; not "我想帮你把限额调高".
_ZH_SAYS = re.compile(r"(?:也|就|只|还|還|都|目前|现在|現在|这里|這裡|这边|這邊|已经?|已經|会|會|可以|能)*(?:是|有|用|想|指|根据|根據|希望|需要)(?!.*(?:[帮幫替把]|[给給][你您]))")
_ZH_SENDS = re.compile(r"[给給][你您][发發寄]|[发發寄][送给給]")
# "我们可以先少喝奶茶" is a suggestion for both.
_ZH_TOGETHER = re.compile(r"(?:我们|我們)(?!.*[帮幫替给給为為][你您]).*?(?:可以|先|一起|不妨|应该|應該)")
# "以后超支我会第一时间告诉你": the same promise to come back unasked.
_ZH_LATER = re.compile(r"以[后後]|下次|每[周週天月]|每个?(?:星期|月)|明天|到[时時]候|第一[时時][间間]")
_ZH_NOT = re.compile(r"[不没沒未无無别別]")
_ZH_APP_THING = r"(?:提醒|通知|报告|報告|报表|報表|文件|档案|檔案|备份|備份|邮件|郵件|邮箱|郵箱)"
_ZH_THING = r"(?:限额|限額|上限|预算|預算|目标|目標|分类|分類|类别|類別|记录|記錄|交易|付款|日期|期限|订阅|訂閱|设置|設置|[那这這][笔筆])"
_ZH_CHANGE = r"(?:更新|修改|改|换|換|建立|创建|創建|建|删除|刪除|删|刪|调整|調整|调[高低]|調[高低]|设|設|添加|(?<!增)加|移|转|轉|取消|修正|保存|导出|匯出|恢复|恢復|合并|合併|开启|開啟|关|關|生效|启用|啟用|激活)"
_ZH_DONE_TO_IT = tuple(re.compile(pattern) for pattern in (
    rf"{_ZH_APP_THING}(?!功能|显示|顯示|里|裡|上|中|说|說)[^，。]{{0,8}}?(?:已|刚|剛|正在|成功|完成|开启|開啟|关闭|關閉|[会會将將](?:在|自|发|發|送|给|給|到|响|響|通知|提醒)|好了|了$)",
    rf"{_ZH_THING}[^，。]{{0,8}}?(?:已经?|已經)\s*{_ZH_CHANGE}(?![定置]?[为為在是])",
    rf"{_ZH_THING}[^，。]{{0,8}}?{_ZH_CHANGE}(?:好|掉|成|完)?了(?!\s*rm)",
    rf"已经?\s*(?:成功)?(?:(?:[帮幫替]|为|為|给|給)[你您]\s*)?{_ZH_CHANGE}[^，。]{{0,8}}?(?:{_ZH_THING}|{_ZH_APP_THING})",
    r"(?:[帮幫替]|为|為|给|給)[你您].{0,12}(?:好了|了$)|^[^你您]*[会會将將][^你您]{0,6}(?:提醒|通知)[你您]",
    r"^\s*(?:搞定|[办辦弄设設改做]好|处理好|處理好|完成)[了啦]?\s*$",
))
_ZH_OPEN = re.compile(r"如果|要是|假如|可以|建议|建議|应该|應該|先|试|試|吧|[时時]|之前|以前|每次|记得|記得|最好|想|能|[没沒不未无無]")

_FULL_FORMS = tuple((re.compile(pattern), full) for pattern, full in (
    (r"[’‘`]", "'"), (r"\bi{1,3}[.)]", " "), (r"\bcan(?:'t|not)\b", "can not"), (r"\bwon't\b", "will not"), (r"n't\b", " not"), (r"'ll\b", " will"),
    (r"'ve\b", " have"), (r"'re\b", " are"), (r"\bi'm\b", "i am"), (r"'d\b", " would"),
    (r"\b(it|this|that|here|everything)'s\s+been\b", r"\1 has been"), (r"\b(it|this|that|here|everything)'s\b", r"\1 is"),
    (rf"\b({_THING}|{_APP_THING})'s\s+(?=(?:all\s+set|now|set|ready|done)\b)", r"\1 is "),
    (r"\b(?:the|this)\s+(?:app|coach|system)\b|\b(?:aplikasi|sistem)(?:\s+ini)?\b", "fincoach")))
# "Ask yourself: do I need this?" is the user's own voice.
_OWN_VOICE = re.compile(r"[\"“「][^\"”」]*[?？]\s*[\"”」]|\b(?:ask\s+yourself|tanya\s+diri)\b.*$|问(?:问)?自己.*$|問(?:問)?自己.*$")
_CLAUSE = re.compile(r"[,;:!?()，；：！？。]|\.(?!\d)|\s[-–]\s|—|\b(?:but|because|since|tetapi|tapi|kerana|sebab)\b")
_WORD = re.compile(r"[a-z][a-z'-]*")
_AND_ALSO = re.compile(rf"\b(?:and|then|dan|lalu|kemudian)\s+{_ALREADY}(?:(?:{_CHANGED}|set|sent|put|made|turned)\s+(?:a|an|the|your|it|that|this|them|up|on|off)|{_MS_CHANGE}\s+\w+)\b")


def claims_a_deed(sentence: str) -> bool:
    """Whether a sentence says that something was done, is being done or will be done for the user."""
    text = _OWN_VOICE.sub(" ", " ".join(str(sentence or "").replace("**", "").split()).casefold())
    for short, full in _FULL_FORMS:
        text = short.sub(full, text)
    if _SAYS_DONE.search(text) or any(_ZH_DONE_TO_IT[-1].search(clause) for clause in re.split(r"[，。！？,!?]", text)[:1]):
        return True
    clauses = [clause.strip() for clause in _CLAUSE.split(text) if clause and clause.strip()]
    return (any(_does_more_than_read(clause) or _zh_claim(clause) for clause in clauses)
            or (not text.rstrip().endswith("?") and _something_was_done(text)))


def _does_more_than_read(clause: str) -> bool:
    """"I ..." with any verb that is not reading, working out or talking."""
    words = _WORD.findall(clause)
    for place, word in enumerate(words):
        asked = word == "me" and words[place - 1:place] == ["let"]
        if word not in _US and not asked:
            continue
        if word in ("saya", "kami") and place and re.fullmatch(rf"{_THING}|{_APP_THING}|duit|wang|belanja|perbelanjaan|gaji|pendapatan|simpanan", words[place - 1]):
            continue  # "bajet saya": my budget
        if word == "fincoach" and place and words[place - 1] in _PLACE:
            continue
        end = place + 1
        while end < len(words) and (words[end] in _BETWEEN or words[end] in _NOT):
            end += 1
        between = words[place + 1:end]
        if end == len(words) or _NOT.intersection(between):
            continue
        verb, rest = words[end], words[end + 1:]
        if ({"will", "akan"}.intersection(between) or verb == "going") and _LATER_ON.search(" ".join(rest)):
            return True
        if verb in _WILLING and rest[:1] == ["to"] and len(rest) > 1:
            verb, rest, between = rest[1], rest[2:], []
        elif _IS_OR_HAS.intersection(between) and (
                verb in _OWNS or not re.search(r"(?:ed|en|ing)$", verb) and verb not in _ODD_PAST):
            continue  # "I have your records", "I am sorry"
        if word in ("we", "fincoach") and not (_AS_A_FACT.intersection(between) or verb.endswith("ed") or verb in _ODD_PAST):
            continue  # "we often spend more", "the app warns you"
        if _SUGGESTS.intersection(between):
            continue  # "I would lower the limit a little"
        if verb in ("want", "need", "like", "love", "hope", "try") and rest[:1] == ["to"] and len(rest) > 1:
            verb, rest = rest[1], rest[2:]
        if not _truly(verb, rest, by_the_app=word == "fincoach"):
            return True
        if _AND_ALSO.search(clause, clause.find(verb)):
            return True
    return False


def _truly(verb: str, rest: list[str], *, by_the_app: bool) -> bool:
    if _ONLY_TALKS.match(" ".join([verb, *rest])):
        return True
    if verb in ("add", "added", "adding", "put", "leave", "left"):
        return bool({"up", "together", "side", "next", "out"}.intersection(rest[:5]))
    if verb in ("go", "went", "going"):
        return rest[:1] in (["through"], ["over"], ["by"], ["with"])
    if by_the_app and re.fullmatch(_forms("warn record mark calculate"), verb):
        return True
    if verb in ("take", "took", "taking") and {"care", "liberty", "over", "off", "away", "down"}.intersection(rest[:2]):
        return False
    if re.fullmatch(r"start(?:ed)?|begin|began", verb) and rest and rest[0].endswith("ing"):
        verb = rest[0]  # "we have started tracking this"
    if not _READS.fullmatch(verb):
        return False
    return not (_HANDS_OVER.fullmatch(verb) and re.search(rf"\b{_APP_THING}\b", " ".join(rest)))


def _something_was_done(text: str) -> bool:
    """A budget, goal, reminder or report that somebody changed, made or sent."""
    for clause in _CLAUSE.split(text):
        clause = (clause or "").strip()
        found = [match for pattern in _DONE_TO_IT for match in [pattern.search(clause)] if match]
        found += [match for match in _BEEN.finditer(clause) if (match["done"].endswith("ed") or match["done"] in _ODD_PAST)
                  and (match["away"] or not (_SPENDING_DOES.fullmatch(match["done"]) or re.match(r"un(?!lock)", match["done"])))]
        for match in found:
            if not _OPEN.search(clause[:match.start()]) and not _IN_GENERAL.search(clause):
                return True
    return False


def _zh_claim(clause: str) -> bool:
    if not re.search(r"[\u4e00-\u9fff]", clause):
        return False
    said = re.sub(_ZH_THING, "", clause)  # "预算" (budget) holds the character for "count"
    us = _ZH_US.search(said)
    if us and not _ZH_NOT.search(said) and _ZH_LATER.search(said) and re.match(r".{0,6}?[会會将將]", said[us.end():]):
        return True
    if us and not _ZH_NOT.search(said) and (_ZH_SENDS.search(said, us.end()) or not (_ZH_READS.search(said, us.end()) or _ZH_SAYS.match(said, us.end()) or _ZH_TOGETHER.search(said))):
        return True
    return not _ZH_OPEN.search(clause) and any(pattern.search(clause) for pattern in _ZH_DONE_TO_IT)
