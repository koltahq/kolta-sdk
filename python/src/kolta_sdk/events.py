"""Builders for the common bot events (protocol section 6.1), and the check of what a bot is about to send."""

from __future__ import annotations

import os
from collections.abc import Callable
from typing import Literal

from .schema import ValidationError
from .types import (
    AttentionClearEvent,
    AttentionEvent,
    AttentionResolve,
    Card,
    ErrorEvent,
    MessageCompleteEvent,
    MessageDeltaEvent,
    ProgressEvent,
    ReportEvent,
    Stat,
    StatsEvent,
)

FinishReason = Literal["stop", "length", "cancelled", "error"]


def _complete(
    text: str | None,
    cards: list[Card] | None,
    files: list[str] | None,
    suggestions: list[str] | None,
    finish_reason: FinishReason | None,
) -> MessageCompleteEvent:
    event: MessageCompleteEvent = {"type": "message.complete"}
    if text is not None:
        event["text"] = text
    if cards is not None:
        event["cards"] = cards
    if files is not None:
        event["files"] = files
    if suggestions is not None:
        event["suggestions"] = suggestions
    if finish_reason is not None:
        event["finish_reason"] = finish_reason
    return event


def say(
    text: str,
    *,
    cards: list[Card] | None = None,
    files: list[str] | None = None,
    suggestions: list[str] | None = None,
    finish_reason: FinishReason | None = None,
) -> MessageCompleteEvent:
    """A whole message in one go."""
    return _complete(text, cards, files, suggestions, finish_reason)


def delta(text: str) -> MessageDeltaEvent:
    """Appends text to the message being written; the first delta creates it."""
    return {"type": "message.delta", "delta": text}


def done(
    *,
    text: str | None = None,
    cards: list[Card] | None = None,
    files: list[str] | None = None,
    suggestions: list[str] | None = None,
    finish_reason: FinishReason | None = None,
) -> MessageCompleteEvent:
    """Finishes the message the deltas wrote: the terminal event of a streamed turn."""
    return _complete(text, cards, files, suggestions, finish_reason)


def progress(text: str) -> ProgressEvent:
    """One status line under the chat; Kolta keeps nothing."""
    return {"type": "progress", "text": text}


def fail(code: str, message: str, *, retryable: bool = False) -> ErrorEvent:
    """The turn failed; the owner sees ``message``. ``code`` is snake_case."""
    return {"type": "error", "code": code, "message": message, "retryable": retryable}


def report(
    title: str,
    summary: str,
    *,
    run_id: str | None = None,
    cards: list[Card] | None = None,
    files: list[str] | None = None,
    highlight: bool | None = None,
) -> ReportEvent:
    event: ReportEvent = {"type": "report", "title": title, "summary": summary}
    if run_id is not None:
        event["run_id"] = run_id
    if cards is not None:
        event["cards"] = cards
    if files is not None:
        event["files"] = files
    if highlight is not None:
        event["highlight"] = highlight
    return event


def stats(items: list[Stat]) -> StatsEvent:
    return {"type": "stats", "items": items}


def attention(
    code: str, title: str, detail: str, severity: Literal["warning", "blocking"], *, resolve: AttentionResolve | None = None
) -> AttentionEvent:
    event: AttentionEvent = {"type": "attention", "code": code, "title": title, "detail": detail, "severity": severity}
    if resolve is not None:
        event["resolve"] = resolve
    return event


def clear_attention(code: str) -> AttentionClearEvent:
    return {"type": "attention.clear", "code": code}


class InvalidBodyError(ValueError):
    """What the bot was about to send does not follow v1: Kolta would answer 422."""

    def __init__(self, what: str, errors: list[ValidationError]) -> None:
        listed = "; ".join(f"{e.at or '(the value itself)'} {e.message}" for e in errors)
        super().__init__(f"{what} would be refused by Kolta (422): {listed}")
        self.errors = errors


def check_outgoing(errors_of: Callable[[object], list[ValidationError]], value: object, what: str) -> None:
    """Raises InvalidBodyError naming each wrong field, unless KOLTA_ENV is ``production``."""
    if os.environ.get("KOLTA_ENV") == "production":
        return
    errors = errors_of(value)
    if errors:
        raise InvalidBodyError(what, errors)
