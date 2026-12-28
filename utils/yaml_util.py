"""Safe YAML scalar formatting for frontmatter writers."""

import re

_UNSAFE_START = set("-?:,[]{}#&*!|>'\"%@` ")
_NUMBER_RE = re.compile(r"^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$")
_KEYWORD_RE = re.compile(r"^(?:~|null|true|false|yes|no|on|off)$", re.IGNORECASE)


def format_yaml_scalar(value: str) -> str:
    """Return *value* as a YAML scalar, single-quoting only when needed."""
    text = str(value)
    unsafe = (
        not text
        or text[0] in _UNSAFE_START
        or text[-1].isspace()
        or any(ch in text for ch in "\n\r\t")
        or ": " in text
        or " #" in text
        or any(ch in text for ch in ",[]{}")
        or text.endswith(":")
        or _NUMBER_RE.match(text) is not None
        or _KEYWORD_RE.match(text) is not None
    )
    if not unsafe:
        return text
    return "'" + text.replace("'", "''") + "'"
