"""Keep every right sentence of an AI reply and take out only the wrong ones.

One bad sentence used to cost the whole answer. Here a reply is cut into headings, list items and
sentences. A wrong sentence goes, together with the ones after it that cannot stand without it
("That would help a lot"); everything else stays exactly as the AI wrote it.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable
from dataclasses import dataclass, replace

from app.rag.grounding import DISCLAIMER

INSIGHT, ACTION, GUIDANCE = "Insight", "Recommended action", "Educational guidance"
_SECTIONS = {title.casefold(): title for title in (INSIGHT, ACTION, GUIDANCE)} | {"recommended actions": ACTION}
# Where a sentence ends, with the marks that close it: "**Cook at home.** Then ...".
_END = re.compile(r"(?<!\be\.g)(?<!\bi\.e)(?<!\bvs)(?<!\betc)[.!?]+[*\"”’)]*(?:\s+|$)|[。！？]+[*\"”’）]*\s*|[;；]\s*")
_HEADING = re.compile(r"^\s*(?:#+\s*)?\*\*\s*([^*]+?)\s*:?\s*\*\*\s*:?\s*$|^\s*#+\s*(.+?)\s*:?\s*$")
_MARKER = re.compile(r"^(\s*)(?:([-*•])|(\d+)([.)]))\s+")
_BOLD_START = re.compile(r"^\*\*([^*]+?)[\s:.–—-]*\*\*")
# What cannot stand alone once the sentence before it is gone, and a link word that may simply go.
_LEANS = re.compile(r"^\W*(?:(?:(?:in|with|by|for|from)\s+)?(?:this|that|these|those)(?!\s+(?:month|week|year|period|said)\b)|it|its|they|which|so(?!\s+far)|then|therefore|thus|hence|"
                    r"doing\s+(?:so|this|that)|such|itu|ini|ia|jadi|maka|ianya|(?:(?:oleh|dengan|untuk|melalui)\s+)?(?:(?!bulan|minggu|tahun|hari|tempoh|kali|selain)[a-z]+\s+)?(?:itu|ini))\b|^\W*(?:这|這|那|所以|因此|因而|它|其(?!中|他)|于是)",
                    re.IGNORECASE)
_LINKED = re.compile(r"^(?:however|but|also|and|still|meanwhile|on\s+the\s+other\s+hand|in\s+addition|besides(?:\s+that)?|moreover|tetapi|namun|selain\s+itu)\b[,\s]*|"
                     r"^(?:但是?|不过|而且|另外|同时|此外)[，,\s]*", re.IGNORECASE)


def enough_words(text: str) -> bool:
    """Whether a text can stand on its own: a few words, or a few Chinese characters."""
    return len(re.findall(r"[^\W\d_]{2,}", text)) >= 3 or len(re.findall(r"[\u4e00-\u9fff]", text)) >= 4


@dataclass(frozen=True)
class _Line:
    heading: str | None = None
    marker: str = ""
    pieces: tuple[str, ...] = ()  # each sentence with the space that followed it
    section: str | None = None
    emptied: bool = False  # it lost every sentence, so it leaves no blank line either


def _pieces(text: str) -> tuple[str, ...]:
    pieces, start = [], 0
    for end in _END.finditer(text):
        pieces.append(text[start:end.end()])
        start = end.end()
    pieces.append(text[start:])
    return tuple(piece for piece in pieces if piece.strip())


# (sentence, the names the text is about so far, whether it is a recommended step)
#   -> (what is wrong or None, the names from here on, the sentence without its wrong end or None)
Examine = Callable[[str, frozenset[str], bool], tuple[str | None, frozenset[str], str | None]]


@dataclass(frozen=True)
class KeptText:
    lines: tuple[_Line, ...]
    removed: tuple[tuple[str, str], ...] = ()  # (sentence, why)

    @classmethod
    def read(cls, text: str) -> KeptText:
        lines, section = [], None
        for line in str(text or "").split("\n"):
            heading = _HEADING.match(line)
            title = (heading.group(1) or heading.group(2)).strip() if heading else None
            if title and (title.casefold() in _SECTIONS or not _END.search(title)):
                section = _SECTIONS.get(title.casefold())
                lines.append(_Line(section or title, section=section))
                continue
            marker = _MARKER.match(line)
            lines.append(_Line(None, marker.group(0) if marker else "", _pieces(line[marker.end():] if marker else line), section))
        return cls(tuple(lines))

    @property
    def claims(self) -> list[str]:
        """Every sentence that says something, in order; the fixed disclaimer is not one."""
        return [piece.strip() for line in self.lines for piece in line.pieces if piece.strip() != DISCLAIMER]

    def finished(self) -> KeptText:
        """A reply that was cut off in the middle, without its unfinished last sentence."""
        lines = [line for line in self.lines if line.heading or line.pieces or not line.marker]
        while lines and not lines[-1].pieces:
            lines.pop()
        if lines and not re.search(r"[.!?。！？][*\"”’)）]*\s*$", lines[-1].pieces[-1]):
            lines[-1] = replace(lines[-1], pieces=lines[-1].pieces[:-1])
            if not lines[-1].pieces:
                lines.pop()
        return replace(self, lines=tuple(lines))

    def keeps_the_opening_of(self, whole: KeptText) -> bool:
        """Whether the first sentence, the answer itself, is still there (a shorter form counts)."""
        first, claims = (whole.claims or [""])[0], self.claims
        return bool(claims) and claims[0].rstrip(".。")[:40].casefold() in first.casefold()

    def has(self, section: str | None) -> bool:
        return any(line.pieces for line in self.lines if line.section == section and not line.heading)

    @property
    def has_sections(self) -> bool:
        return any(line.heading in (INSIGHT, ACTION) for line in self.lines)

    def checked(self, examine: Examine, topic: frozenset[str] = frozenset()) -> KeptText:
        """The text without the sentences ``examine`` finds wrong."""
        why: dict[int, str] = {}
        better: dict[int, str] = {}
        number = 0
        for line in self.lines:
            for place, piece in enumerate(line.pieces):
                if piece.strip() == DISCLAIMER:
                    continue
                advice = line.section in (ACTION, GUIDANCE) or bool(line.marker)
                problem, topic, shorter = examine(piece.strip(), topic, advice)
                if problem and not shorter and place == 0 and line.marker and (opening := _BOLD_START.match(piece.strip())):
                    # The instruction that opens a tip may be right when its amount is not.
                    if enough_words(opening.group(1)) and not examine(opening.group(1), topic, advice)[0]:
                        shorter = f"**{opening.group(1).strip()}.**"
                if problem and shorter:
                    better[number] = shorter + " " * piece[-1:].isspace()
                if problem:
                    why[number] = problem
                number += 1
        return self._keep(why, better)

    def without(self, numbers: Iterable[int], why: str, shorter: dict[int, str] | None = None) -> KeptText:
        """The text without some of its ``claims``, counted from 1; ``shorter`` holds what may stay of one."""
        return self._keep({number - 1: why for number in numbers}, {number - 1: text + " " for number, text in (shorter or {}).items()})

    def _keep(self, why: dict[int, str], better: dict[int, str]) -> KeptText:
        if not why:
            return self
        lines, removed, number, gone = [], list(self.removed), 0, False
        for line in self.lines:
            if line.heading or line.marker:
                gone = False  # a new heading or tip does not lean on the text before it
            if line.heading:
                lines.append(line)
                continue
            kept = []
            for piece in line.pieces:
                if piece.strip() == DISCLAIMER:
                    kept.append(piece)
                    continue
                problem = why.get(number)
                if problem is None and gone and _LEANS.match(piece):
                    problem = "leans_on_removed"
                if problem:
                    removed.append((piece.strip(), problem))
                    gone = number not in better
                    if number in better:
                        kept.append(better[number])
                else:
                    if gone and (link := _LINKED.match(piece)):
                        piece = piece[link.end():]
                        piece = piece[:1].upper() + piece[1:]
                    kept.append(piece)
                    gone = False
                number += 1
            lines.append(replace(line, pieces=tuple(kept), emptied=bool(line.pieces) and not kept))
        return KeptText(tuple(lines), tuple(removed))

    def text(self, show: Callable[[str], str] = lambda sentence: sentence, *, instead: dict[str, str] | None = None) -> str:
        """The reply as it is shown: tips counted again, no empty heading, no half-open bold.
        ``instead`` holds a text by code for a section that lost every sentence of its own."""
        blocks: list[list[str]] = [[]]
        number, heading = 0, None
        for line in self.lines:
            if line.heading:
                heading, number = f"**{line.heading}**", 0
                by_code = (instead or {}).get(line.heading)
                if by_code and not self.has(line.heading):
                    blocks.append([heading, by_code])
                    heading = None
                continue
            if not line.pieces:
                if blocks[-1] and not line.emptied:
                    blocks.append([])
                continue
            written = "".join(line.pieces).strip()
            if written.endswith((";", "；")):
                written = written[:-1] + ("。" if written.endswith("；") else ".")
            written = show(written)
            if written.count("**") % 2:
                written = written.replace("**", "")
            marker = _MARKER.match(line.marker) if line.marker else None
            if marker and marker.group(3):
                number += 1
                written = f"{marker.group(1)}{number}{marker.group(4)} {written}"
            elif marker:
                written = f"{marker.group(1)}{marker.group(2)} {written}"
            if heading:
                blocks.append([heading])
                heading = None
            blocks[-1].append(written)
        return "\n\n".join("\n".join(block) for block in blocks if block).strip()

