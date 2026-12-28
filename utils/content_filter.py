"""Shared detection of upstream LLM content-safety refusals.

Both the browser proxy and the Python CLI client use this so their
classification of upstream error bodies cannot drift.
"""

_STRONG_MARKERS = ("content_filter", "new_sensitive")
_REFUSAL_WORDS = ("blocked", "refused", "rejected", "violat", "disabled", "not allowed")
_FILTER_PHRASES = ("content filter", "content-filter", "safety filter")
_SESSION_CONTEXT = ("content", "safety", "filter", "policy", "moderation")


def is_content_filter_error(body_text: str) -> bool:
    """True when an upstream error body explicitly reports a content refusal.

    Strong structured signals match on their own (OpenAI/Qoder
    ``content_filter``; Qoder upstream ``new_sensitive`` wrapped in HTTP 502).
    Plain phrases like "content filter" only match alongside a refusal word,
    so a request error that merely echoes prompt text discussing content
    filters is not misclassified as non-retryable.
    """
    lower = (body_text or "").lower()
    if not lower:
        return False
    if any(marker in lower for marker in _STRONG_MARKERS):
        return True
    has_refusal = any(word in lower for word in _REFUSAL_WORDS)
    if not has_refusal:
        return False
    if any(phrase in lower for phrase in _FILTER_PHRASES):
        return True
    return "session blocked" in lower and any(word in lower for word in _SESSION_CONTEXT)
