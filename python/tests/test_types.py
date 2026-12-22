"""types.py against the JSON Schemas, and the checks against the protocol's fixtures."""

import copy
import filecmp
import typing

import pytest
from kit import API, EVENTS, ROOT, fixture

from kolta_sdk import InvalidValue, UnknownEventType, parse_event, parse_gateway_call_answer, schema, types

DEFS = {name: schema._load(name)["$defs"] for name in ("bot-api", "bot-events", "events")}
RENAMED = {
    "FileRef": ("events", "File"),
    "MessageDeltaEvent": ("bot-events", "MessageDelta"),
    "MessageCompleteEvent": ("bot-events", "MessageComplete"),
    "ErrorEvent": ("bot-events", "Error"),
    "ProgressEvent": ("bot-events", "Progress"),
    "ReportEvent": ("bot-events", "Report"),
    "StatsEvent": ("bot-events", "Stats"),
    "AttentionEvent": ("bot-events", "Attention"),
    "AttentionClearEvent": ("bot-events", "AttentionClear"),
}
# Nested objects the schemas do not name, and the key's private half, which no schema has.
INLINE = {
    "HireSchedule": ("bot-api", "Hire", "schedule"),
    "HireLimit": ("bot-api", "Hire", "limits"),
    "HireConnection": ("bot-api", "Hire", "connections"),
    "Owner": ("bot-api", "Hire", "owner"),
    "ViewSort": ("events", "ViewQueryData", "sort"),
    "Stat": ("bot-events", "Stats", "items"),
    "VersionInfo": ("bot-api", "Me", "versions"),
    "Row": ("bot-api", "ViewQueryAnswer", "rows"),
    "Avatar": ("bot-events", "Card", "avatar"),
    "Score": ("bot-events", "Card", "score"),
    "Metric": ("bot-events", "Card", "metrics"),
    "Badge": ("bot-events", "Card", "badges"),
    "Field": ("bot-events", "Card", "fields"),
    "Steps": ("bot-events", "Card", "steps"),
    "Link": ("bot-events", "Card", "link"),
    "Button": ("bot-events", "Card", "buttons"),
}
ELSEWHERE = {"PrivateJwk", "_LocalizedText", "_BotEventBase", "Event", "BotVersion", "ResolveConnection", "ResolveSetup", "ResolveLink"}


def object_of(node, home):
    """The object schema under a $ref, an array, a map or a nullable."""
    if "$ref" in node:
        file, _, pointer = node["$ref"].partition("#/$defs/")
        home = file.removesuffix(".schema.json") or home
        return object_of(schema._load(home)["$defs"][pointer], home)
    if "properties" in node:
        return node
    for key in ("oneOf", "anyOf"):
        for branch in node.get(key, []):
            if (found := object_of(branch, home)) is not None:
                return found
    for key in ("items", "additionalProperties"):
        if isinstance(node.get(key), dict):
            return object_of(node[key], home)
    return None


TYPED = {n: t for n, t in vars(types).items() if typing.is_typeddict(t) and t.__module__ == types.__name__}


@pytest.mark.parametrize("name", sorted(TYPED.keys() - ELSEWHERE))
def test_type_has_the_schemas_fields(name):
    if name in INLINE:
        home, parent, field = INLINE[name]
        found = object_of(DEFS[home][parent]["properties"][field], home)
    else:
        home, definition = RENAMED.get(name) or next((h, name) for h in DEFS if name in DEFS[h])
        found = object_of(DEFS[home][definition], home)
    assert found is not None
    assert set(TYPED[name].__annotations__) == set(found["properties"])
    assert TYPED[name].__required_keys__ == set(found["required"] if "required" in found else ())


def test_event_has_the_schemas_fields():
    document = schema._load("events")
    assert set(types.Event.__annotations__) == set(document["properties"]) == set(document["required"])


def test_shipped_schemas_are_the_contracts():
    names = [f"{n}.schema.json" for n in ("manifest", "events", "bot-events", "bot-api")]
    ours, contracts = ROOT / "python/src/kolta_sdk/schema", ROOT / "typescript/contract/schema"
    assert filecmp.cmpfiles(ours, contracts, names, shallow=False) == (names, [], [])
    assert sorted(p.name for p in contracts.glob("*.json")) == sorted(names)


@pytest.mark.parametrize("kind", EVENTS)
def test_reads_every_event(kind):
    event = {**EVENTS[kind], "id": "evt_1", "type": kind}
    assert parse_event(event) == event
    # Section 10: a later v1 may add fields anywhere.
    later = copy.deepcopy(event)
    later["new"] = later["bot"]["new"] = later["data"]["new"] = 1
    assert parse_event(later) == later


def test_reads_leniently_and_refuses_what_is_not_v1():
    sync = {**EVENTS["hire.sync"], "id": "evt_1", "type": "hire.sync"}
    assert parse_event({**sync, "data": {"reason": "later"}})
    with pytest.raises(UnknownEventType):
        parse_event({**sync, "type": "later.event"})
    for wrong, at in (
        ({"data": {"reason": 1}}, "/data/reason"),
        ({"hire": None}, "/hire"),
        ({"time": "2026-02-30T00:00:00Z"}, "/time"),
        ({"id": "evt_1\n"}, "/id"),
        ({"attempt": 0}, "/attempt"),
    ):
        with pytest.raises(InvalidValue) as caught:
            parse_event({**sync, **wrong})
        assert at in [e.at for e in caught.value.errors]
    for value in (None, [], "x", {}, {"type": 1}):
        with pytest.raises(InvalidValue):
            parse_event(value)


@pytest.mark.parametrize("kind", [k for k in fixture("bot-events") if k != "attention_resolve"])
def test_accepts_every_bot_event(kind):
    event = fixture("bot-events")[kind]
    assert schema.bot_event_errors(event) == []
    assert "/new" in [e.at for e in schema.bot_event_errors({**event, "new": 1})]


def test_bot_api_bodies():
    for name, errors_of in (
        ("eventBatch", schema.event_batch_errors),
        ("emptyEventBatch", schema.event_batch_errors),
        ("actionRequest", schema.action_request_errors),
        ("actionResult", schema.action_result_errors),
        ("viewQueryAnswer", schema.view_query_answer_errors),
        ("viewActionAnswer", schema.view_action_answer_errors),
    ):
        assert errors_of(API[name]) == [], name
    for name, parse in (
        ("hire", schema.parse_hire),
        ("hireList", schema.parse_hire_list),
        ("hireToken", schema.parse_hire_token),
        ("actionResponseRun", schema.parse_action_response),
        ("actionResponseAsk", schema.parse_action_response),
        ("actionResponseDeny", schema.parse_action_response),
        ("actionResponseDenyRecorded", schema.parse_action_response),
        ("me", schema.parse_me),
        ("jwks", schema.parse_jwks),
        ("error", schema.parse_error_body),
    ):
        assert parse({**API[name], "new": 1}), name
    gateway = fixture("gateway")
    assert schema.gateway_call_request_errors(gateway.pop("callRequest")) == []
    for answer in gateway.values():
        assert parse_gateway_call_answer(answer) == answer


def test_errors_name_the_field():
    card = {"id": "c", "title": "", "buttons": [{"id": "go", "label": "Go"}, {"id": "go", "label": "Go"}]}
    event = {"type": "message.complete", "cards": [card]}
    assert [e.at for e in schema.event_batch_errors({"events": [event]})] == ["/events/0/cards/0/title"]
    card["title"] = "T"
    assert [e.at for e in schema.event_batch_errors({"events": [event]})] == ["/events/0/cards/0/buttons/1/id"]
    assert [e.at for e in schema.bot_event_errors(event)] == ["/cards/0/buttons/1/id"]
    assert [(e.at, e.message) for e in schema.bot_event_errors({"type": "progress"})] == [("/text", "is required")]


@pytest.mark.parametrize(
    ("url", "good"),
    [
        ("https://example.com/a?b", True),
        ("http://localhost:4700", True),
        ("ftp://example.com", False),
        ("https://", False),
        ("https://a b", False),
        ("https://user:pw@example.com", False),
        ("https://example.com:x", False),
        ("/a", False),
    ],
)
def test_urls(url, good):
    card = {"id": "c", "title": "T", "link": {"url": url}}
    assert (schema.bot_event_errors({"type": "message.complete", "cards": [card]}) == []) is good
