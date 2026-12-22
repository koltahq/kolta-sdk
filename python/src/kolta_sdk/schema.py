"""Checks a value against the protocol's JSON Schemas: strictly for what a bot sends, leniently for what it receives."""

from __future__ import annotations

import json
import re
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date
from functools import cache
from importlib.resources import files
from typing import Any, TypeVar, cast
from urllib.parse import urlsplit

from jsonschema import Draft202012Validator, FormatChecker
from referencing import Registry
from referencing.jsonschema import DRAFT202012

from .types import (
    ActionResponse,
    ActionResultAccepted,
    Event,
    EventsAccepted,
    FileUploaded,
    GatewayCallAnswer,
    GatewayCallRequest,
    Hire,
    HireList,
    HireToken,
    Jwks,
    Me,
)

T = TypeVar("T")

_BASE = "https://kolta.bot/schema/v1/"
_NAMES = ("manifest", "events", "bot-events", "bot-api")
# Section 10: the lists v1 may extend in what a bot reads, accepted there as any string.
_ADDITIVE = {"HireSyncReason", "RunReason", "AskReason", "DenyReason", "VersionState"}
_CONTROL = r"\x00-\x1f\x7f-\x9f"


@dataclass(frozen=True, slots=True)
class ValidationError:
    at: str
    """JSON Pointer into the value that was checked ("" is the value itself)."""
    message: str


class InvalidValue(ValueError):
    """What Kolta sent does not follow v1."""

    def __init__(self, errors: list[ValidationError]) -> None:
        super().__init__("; ".join(f"{e.at} {e.message}" for e in errors))
        self.errors = errors


class UnknownEventType(InvalidValue):
    """An event type this version does not know: answered 204 (section 10)."""


_formats = FormatChecker(formats=())


def _is_date_time(value: object) -> bool:
    if not isinstance(value, str):
        return True
    m = re.fullmatch(r"(\d{4})-(\d\d)-(\d\d)[Tt ](\d\d):(\d\d):(\d\d)(\.\d+)?([Zz]|[+-]([01]\d|2[0-3]):?[0-5]\d)", value, re.ASCII)
    if m is None:
        return False
    try:
        date(int(m[1]), int(m[2]), int(m[3]))
    except ValueError:
        return False
    return int(m[4]) <= 23 and int(m[5]) <= 59 and int(m[6]) <= 60


def _is_http_url(value: object) -> bool:
    if not isinstance(value, str):
        return True
    if re.search(r"[\x00-\x20\x7f]", value):
        return False
    try:
        url = urlsplit(value)
        _ = url.port
    except ValueError:
        return False
    return url.scheme in ("http", "https") and bool(url.hostname) and url.username is None and url.password is None


_formats.checks("date-time")(_is_date_time)
_formats.checks("http-url")(_is_http_url)


def _load(name: str) -> dict[str, Any]:
    return cast(dict[str, Any], json.loads(files(__package__).joinpath("schema", f"{name}.schema.json").read_text("utf-8")))


def _adapt(node: Any, documents: dict[str, Any], document: dict[str, Any], *, lenient: bool) -> Any:
    """The same schema for Python's validator: its regular expressions, and one branch per discriminator value."""
    if isinstance(node, list):
        return [_adapt(n, documents, document, lenient=lenient) for n in node]
    if not isinstance(node, dict):
        return node
    out = {k: _adapt(v, documents, document, lenient=lenient) for k, v in node.items()}
    pattern = out.get("pattern")
    if isinstance(pattern, str):
        # JavaScript's $ is the end of the text; Python's also matches before a last line break.
        out["pattern"] = re.sub(r"\$$", r"\\Z", pattern).replace(r"\p{Cc}", _CONTROL)
    if lenient and out.get("additionalProperties") is False:
        del out["additionalProperties"]
    discriminator = node.get("discriminator")
    if isinstance(discriminator, dict) and "oneOf" in out:
        # oneOf would report every branch; this reports only the branch the value names.
        key = discriminator["propertyName"]
        branches = []
        for raw, branch in zip(node["oneOf"], out.pop("oneOf"), strict=True):
            named = documents[raw["$ref"].split("#")[0] or document["$id"]] if "$ref" in raw else None
            target = named["$defs"][raw["$ref"].rsplit("/", 1)[1]] if named is not None else raw
            branches.append((target["properties"][key]["const"], branch))
        del out["discriminator"]
        out["allOf"] = [
            *out.get("allOf", []),
            {"required": [key], "properties": {key: {"enum": [value for value, _ in branches]}}},
            *({"if": {"required": [key], "properties": {key: {"const": value}}}, "then": branch} for value, branch in branches),
        ]
    return out


@cache
def _registry(lenient: bool) -> Registry[Any]:
    documents = {f"{_BASE}{name}.schema.json": _load(name) for name in _NAMES}
    registry: Registry[Any] = Registry()
    for uri, document in documents.items():
        adapted = _adapt(document, documents, document, lenient=lenient)
        if lenient:
            for name in _ADDITIVE & adapted.get("$defs", {}).keys():
                adapted["$defs"][name] = {"type": "string", "minLength": 1}
        registry = registry.with_resource(uri, DRAFT202012.create_resource(adapted))
    return registry


@cache
def _validator(ref: str, lenient: bool) -> Any:
    return Draft202012Validator({"$ref": _BASE + ref}, registry=_registry(lenient), format_checker=_formats)


def _pointer(parts: Any) -> str:
    return "".join("/" + str(p).replace("~", "~0").replace("/", "~1") for p in parts)


def _errors(ref: str, value: object, *, lenient: bool) -> list[ValidationError]:
    # A dict keeps the order and drops repeats.
    out: dict[ValidationError, None] = {}
    for error in _validator(ref, lenient).iter_errors(value):
        at = _pointer(error.absolute_path)
        schema = error.schema if isinstance(error.schema, dict) else {}
        description = schema.get("description")
        found: list[tuple[str, str]]
        if error.validator == "required":
            found = [(at + _pointer([name]), "is required") for name in error.validator_value if name not in error.instance]
        elif error.validator == "additionalProperties" and error.validator_value is False:
            known = schema.get("properties", {})
            found = [(at + _pointer([name]), "is not allowed") for name in error.instance if name not in known]
        elif error.validator in ("pattern", "format", "anyOf", "not") and description is not None:
            found = [(at, f"must be {description}")]
        elif error.validator == "enum":
            found = [(at, "must be one of " + ", ".join(json.dumps(v) for v in error.validator_value))]
        elif error.validator == "const":
            found = [(at, f"must be {json.dumps(error.validator_value)}")]
        elif error.validator == "minLength" and error.validator_value == 1:
            found = [(at, "must not be empty")]
        elif error.validator == "maxLength":
            found = [(at, f"must not have more than {error.validator_value} characters")]
        elif error.validator == "maxItems":
            found = [(at, f"must not have more than {error.validator_value} items")]
        else:
            found = [(at, error.message)]
        out.update(dict.fromkeys(ValidationError(*f) for f in found))
    return list(out)


# ---------- strict: what a bot sends ----------


def _button_errors(events: object, prefix: str) -> list[ValidationError]:
    """Section 3 Ids: a button id is unique within its card."""
    out = []
    for i, event in enumerate(events if isinstance(events, list) else []):
        for c, card in enumerate(event.get("cards", [])):
            ids: set[str] = set()
            for b, button in enumerate(card.get("buttons", [])):
                if button["id"] in ids:
                    out.append(ValidationError(f"{prefix.format(i)}/cards/{c}/buttons/{b}/id", f'duplicate id "{button["id"]}"'))
                ids.add(button["id"])
    return out


def bot_event_errors(value: object) -> list[ValidationError]:
    return _errors("bot-events.schema.json", value, lenient=False) or _button_errors([value], "")


def event_batch_errors(value: object) -> list[ValidationError]:
    return _errors("bot-api.schema.json#/$defs/EventBatch", value, lenient=False) or _button_errors(
        cast(dict[str, Any], value)["events"], "/events/{}"
    )


def view_action_answer_errors(value: object) -> list[ValidationError]:
    return _errors("bot-api.schema.json#/$defs/ViewActionAnswer", value, lenient=False) or _button_errors(
        cast(dict[str, Any], value).get("events"), "/events/{}"
    )


def _strict(definition: str) -> Callable[[object], list[ValidationError]]:
    return lambda value: _errors(f"bot-api.schema.json#/$defs/{definition}", value, lenient=False)


view_query_answer_errors = _strict("ViewQueryAnswer")
action_request_errors = _strict("ActionRequest")
action_result_errors = _strict("ActionResult")


def gateway_call_request_errors(value: GatewayCallRequest) -> list[ValidationError]:
    return _errors("bot-api.schema.json#/$defs/GatewayCallRequest", value, lenient=False)


# ---------- lenient: what a bot receives (section 10) ----------


def _reader(definition: str, _type: type[T]) -> Callable[[object], T]:
    ref = f"bot-api.schema.json#/$defs/{definition}"

    def parse(value: object) -> T:
        errors = _errors(ref, value, lenient=True)
        if errors:
            raise InvalidValue(errors)
        return cast(T, value)

    return parse


@cache
def _event_types() -> frozenset[str]:
    return frozenset(_load("events")["properties"]["type"]["enum"])


def parse_event(value: object) -> Event:
    """An event as a bot must read it: unknown fields and an unknown hire.sync reason are accepted.

    Raises UnknownEventType for a type this version does not know, InvalidValue for an event that is not v1.
    """
    kind = value.get("type") if isinstance(value, dict) else None
    if isinstance(kind, str) and kind not in _event_types():
        raise UnknownEventType([ValidationError("/type", f"unknown event type {json.dumps(kind)}")])
    errors = _errors("events.schema.json", value, lenient=True)
    if errors:
        raise InvalidValue(errors)
    return cast(Event, value)


parse_hire = _reader("Hire", Hire)
parse_hire_list = _reader("HireList", HireList)
parse_hire_token = _reader("HireToken", HireToken)
parse_action_response = _reader("ActionResponse", ActionResponse)
parse_action_result_accepted = _reader("ActionResultAccepted", ActionResultAccepted)
parse_events_accepted = _reader("EventsAccepted", EventsAccepted)
parse_file_uploaded = _reader("FileUploaded", FileUploaded)
parse_me = _reader("Me", Me)
parse_jwks = _reader("Jwks", Jwks)
parse_error_body = _reader("ErrorBody", dict[str, str])


def parse_gateway_call_answer(value: object) -> GatewayCallAnswer:
    """The MCP Gateway's answer to ``POST /v1/call`` (section 9), by its ``status``."""
    return _reader("GatewayCallAnswer", cast(type[GatewayCallAnswer], dict))(value)
