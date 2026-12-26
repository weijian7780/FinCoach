"""Stand-ins for the category names a user made up.

Only the app's own category names may reach an AI service. Everywhere the user's own ones would
(the question, the conversation, the records, a reply that is checked) a neutral name such as
CATEGORY_A stands in its place; the reader gets the real name back.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable
from dataclasses import fields, is_dataclass, replace
from enum import Enum
from typing import Any

from app.category_resolution import FILLERS

# Words the app itself uses are not private, even when a user named a category after one.
_ORDINARY = FILLERS | {"savings", "saving", "income", "money", "goal", "goals", "target", "bill", "bills", "salary", "allowance", "simpanan", "duit", "wang"}
# "one category a week" is not a stand-in: with a space it has to be written in capitals.
_TOKEN = re.compile(r"\{\{\s*(CATEGORY_[A-Z]{1,2})(?:_name)?\s*\}\}|(?<![A-Za-z0-9_])(CATEGORY_[A-Z]{1,2}|(?-i:CATEGORY [A-Z]{1,2}))(?![A-Za-z0-9_])",
                    re.IGNORECASE)


def _letters(number: int) -> str:
    return (chr(64 + number // 26) if number >= 26 else "") + chr(65 + number % 26)


class PrivateNames:
    """One message's private names and their stand-ins."""

    def __init__(self, names: Iterable[str] = ()):
        self.tokens: dict[str, str] = {}
        for name in names:
            self.token(name)

    def token(self, name: str) -> str:
        """The stand-in of a private name, added when it is new."""
        name = " ".join(str(name).split())
        known = next((token for own, token in self.tokens.items() if own.casefold() == name.casefold()), None)
        return known or self.tokens.setdefault(name, f"CATEGORY_{_letters(len(self.tokens))}")

    def knows(self, name: str) -> bool:
        return any(own.casefold() == " ".join(str(name).split()).casefold() for own in self.tokens)

    def hide(self, text: str) -> str:
        """The text with every private name replaced, whatever its capitals."""
        text = str(text or "")
        for name in sorted(self.tokens, key=len, reverse=True):
            if all(word in _ORDINARY for word in name.casefold().split()):
                continue
            spelled = r"\s+".join(map(re.escape, name.split()))
            text = re.sub(rf"(?<![A-Za-z0-9]){spelled}(?![A-Za-z0-9])", self.tokens[name], text, flags=re.IGNORECASE)
        return text

    def show(self, text: str) -> str:
        """The text with the user's own names back in place."""
        names = {token.casefold(): name for name, token in self.tokens.items()}
        return _TOKEN.sub(lambda match: names.get((match.group(1) or match.group(2)).casefold().replace(" ", "_"), match.group(0)), str(text or ""))

    def hide_all(self, value: Any) -> Any:
        """``hide`` for every text inside a list, dictionary, model or dataclass."""
        return self._each(value, self.hide) if self.tokens else value

    def show_all(self, value: Any) -> Any:
        """``show`` for every text inside a list, dictionary, model or dataclass."""
        return self._each(value, self.show) if self.tokens else value

    def _each(self, value: Any, change: Callable[[str], str]) -> Any:
        if isinstance(value, Enum):
            return value  # a fixed value such as a route, even when it is written as text
        if isinstance(value, str):
            return change(value)
        if isinstance(value, dict):
            return {key: self._each(item, change) for key, item in value.items()}
        if isinstance(value, (list, tuple)):
            return type(value)(self._each(item, change) for item in value)
        if hasattr(value, "model_copy"):  # already validated: only its texts change
            return value.model_copy(update={name: self._each(getattr(value, name), change) for name in type(value).model_fields})
        if is_dataclass(value) and not isinstance(value, type):
            return replace(value, **{field.name: self._each(getattr(value, field.name), change) for field in fields(value) if field.init})
        return value
