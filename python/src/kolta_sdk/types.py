"""The JSON of kolta.bot/v1 as types: what a bot receives and sends, as plain dicts.

The JSON Schemas in ``schema/`` are the authority; tests/test_types.py compares every type here with them.
"""

from typing import Any, Literal, NotRequired, TypeAlias, TypedDict

Json: TypeAlias = Any


class _LocalizedText(TypedDict):
    vi: str
    en: NotRequired[str]


Text: TypeAlias = str | _LocalizedText
Tone = Literal["info", "good", "warn", "bad"]
ButtonStyle = Literal["primary", "default", "danger"]
HireStatus = Literal["active", "paused", "ended"]

# ---------- keys ----------


class PublicJwk(TypedDict):
    kty: Literal["AKP"]
    alg: Literal["ML-DSA-65"]
    pub: str
    kid: str


class PrivateJwk(PublicJwk):
    priv: str
    """The 32-byte seed, base64url."""


class Jwks(TypedDict):
    keys: list[PublicJwk]


# ---------- the hire ----------


class HireSchedule(TypedDict):
    option: str
    timezone: str


class HireLimit(TypedDict):
    action: str
    per: Literal["day", "week", "month"]
    max: float
    used: float


class HireConnection(TypedDict):
    connector: str | None
    """None exactly while the connection is missing."""
    status: Literal["connected", "expired", "missing"]


class Owner(TypedDict):
    id: str
    display_name: str
    locale: Literal["vi", "en"]
    timezone: str


class Hire(TypedDict):
    id: str
    seq: int
    status: HireStatus
    version: str
    autonomy: int
    config: dict[str, str | float | bool | list[str]]
    schedule: HireSchedule | None
    limits: list[HireLimit]
    connections: dict[str, HireConnection]
    owner: Owner
    created_at: str


class HireToken(TypedDict):
    value: str
    expires_at: str


# ---------- events: Kolta to bot ----------


class FileRef(TypedDict):
    id: str
    name: str
    mime: str
    size: int
    url: str


class Message(TypedDict):
    id: str
    role: Literal["owner", "bot"]
    text: str
    files: NotRequired[list[FileRef]]
    channel: NotRequired[Literal["web", "telegram"]]
    time: str


class Action(TypedDict):
    """Section 7.3. ``approved`` comes only for a ``via: "bot"`` action, which the bot then executes."""

    id: str
    action: str
    status: Literal["approved", "denied", "expired", "cancelled", "done", "failed"]
    params: dict[str, Json]
    edited: list[str]
    decided_by: Literal["owner", "auto", "system"]
    decided_at: str
    result: Json
    """Filled only when Kolta executed it: the tool's result on ``done``, an ActionFailure on ``failed``."""


class ActionFailure(TypedDict):
    error: str
    outcome: Literal["not_sent", "sent", "unknown"]
    """``unknown``: nobody can tell whether the call reached the service, and the bot must say so."""
    detail: NotRequired[str]
    result: NotRequired[Json]


class HireSyncData(TypedDict):
    reason: str
    """created, config, autonomy, schedule, paused, resumed, ended, connection, version, owner, resync, or a later one."""


class MessageCreatedData(TypedDict):
    message: Message
    history: list[Message]


class CardActionData(TypedDict):
    message_id: str
    card_id: str
    button_id: str
    value: NotRequired[str]


class ActionResolvedData(TypedDict):
    action: Action


class ScheduleDueData(TypedDict):
    run_id: str
    option: str | None
    due_at: str
    manual: bool
    missed: int


class ViewSort(TypedDict):
    column: str
    direction: Literal["asc", "desc"]


class ViewQueryData(TypedDict):
    view: str
    filters: dict[str, str]
    search: str
    sort: ViewSort | None
    cursor: str | None
    limit: int


class ViewActionData(TypedDict):
    view: str
    row_id: str
    action_id: str


class BotVersion(TypedDict):
    id: str
    version: str


class Event(TypedDict):
    """An event Kolta sends. ``hire`` and ``token`` are None in a ping; ``data`` depends on ``type``."""

    protocol: Literal["kolta.bot/v1"]
    id: str
    type: str
    time: str
    attempt: int
    deadline_ms: int
    bot: BotVersion
    hire: Hire | None
    token: HireToken | None
    data: dict[str, Json]


# ---------- bot events: bot to Kolta ----------


class Avatar(TypedDict):
    text: str
    color: NotRequired[str]


class Score(TypedDict):
    value: float
    label: NotRequired[str]


class Metric(TypedDict):
    label: str
    value: str
    note: NotRequired[str]
    tone: NotRequired[Tone]


class Badge(TypedDict):
    text: str
    tone: NotRequired[Tone]


class Field(TypedDict):
    label: str
    value: str


class Steps(TypedDict):
    items: list[str]
    current: int


class Link(TypedDict):
    url: str
    label: NotRequired[str]


class Button(TypedDict):
    id: str
    label: str
    style: NotRequired[ButtonStyle]
    value: NotRequired[str]


class Card(TypedDict):
    """At most 3 metrics, 8 tags, 12 fields and 4 buttons."""

    id: str
    title: str
    subtitle: NotRequired[str]
    avatar: NotRequired[Avatar]
    body: NotRequired[str]
    score: NotRequired[Score]
    metrics: NotRequired[list[Metric]]
    badges: NotRequired[list[Badge]]
    tags: NotRequired[list[str]]
    fields: NotRequired[list[Field]]
    steps: NotRequired[Steps]
    link: NotRequired[Link]
    buttons: NotRequired[list[Button]]


class ResolveConnection(TypedDict):
    kind: Literal["connection"]
    connection: str


class ResolveSetup(TypedDict):
    kind: Literal["setup"]
    question: str


class ResolveLink(TypedDict):
    kind: Literal["link"]
    url: str
    label: Text


AttentionResolve: TypeAlias = ResolveConnection | ResolveSetup | ResolveLink


class _BotEventBase(TypedDict):
    id: NotRequired[str]
    in_reply_to: NotRequired[str]


class MessageDeltaEvent(_BotEventBase):
    type: Literal["message.delta"]
    message_id: NotRequired[str]
    delta: str


class MessageCompleteEvent(_BotEventBase):
    type: Literal["message.complete"]
    message_id: NotRequired[str]
    text: NotRequired[str]
    cards: NotRequired[list[Card]]
    files: NotRequired[list[str]]
    suggestions: NotRequired[list[str]]
    finish_reason: NotRequired[Literal["stop", "length", "cancelled", "error"]]


class ErrorEvent(_BotEventBase):
    type: Literal["error"]
    code: str
    message: str
    retryable: bool


class ProgressEvent(_BotEventBase):
    type: Literal["progress"]
    text: str


class ReportEvent(_BotEventBase):
    type: Literal["report"]
    title: str
    summary: str
    cards: NotRequired[list[Card]]
    files: NotRequired[list[str]]
    run_id: NotRequired[str]
    highlight: NotRequired[bool]


class Stat(TypedDict):
    id: str
    value: float | str
    unit: NotRequired[str]
    trend: NotRequired[Literal["up", "down", "flat"]]


class StatsEvent(_BotEventBase):
    type: Literal["stats"]
    items: list[Stat]


class AttentionEvent(_BotEventBase):
    type: Literal["attention"]
    code: str
    title: str
    detail: str
    severity: Literal["warning", "blocking"]
    resolve: NotRequired[AttentionResolve]


class AttentionClearEvent(_BotEventBase):
    type: Literal["attention.clear"]
    code: str


BotEvent: TypeAlias = (
    MessageDeltaEvent | MessageCompleteEvent | ErrorEvent | ProgressEvent | ReportEvent | StatsEvent | AttentionEvent | AttentionClearEvent
)

# ---------- views ----------


class BadgeCell(TypedDict):
    text: str
    tone: Tone


class LinkCell(TypedDict):
    url: str
    label: str


class PersonCell(TypedDict):
    name: str
    subtitle: NotRequired[str]
    avatar: NotRequired[Avatar]


Cell: TypeAlias = str | float | BadgeCell | LinkCell | PersonCell | None


class Row(TypedDict):
    id: str
    cells: dict[str, Cell]


class ViewQueryAnswer(TypedDict):
    kpis: NotRequired[dict[str, float | str]]
    rows: list[Row]
    next_cursor: NotRequired[str | None]
    total: NotRequired[int]
    as_of: NotRequired[str]


class ViewActionAnswer(TypedDict):
    refresh: NotRequired[bool]
    toast: NotRequired[Text]
    events: NotRequired[list[BotEvent]]


# ---------- the Bot API ----------


class ActionResponse(TypedDict):
    """The answer to a proposal: ``run`` it now, do nothing on ``ask`` (action.resolved follows) and on ``deny``."""

    action_id: str | None
    decision: Literal["run", "ask", "deny"]
    reason: str
    expires_at: str | None


class ActionResultAccepted(TypedDict):
    ok: Literal[True]


class EventsAccepted(TypedDict):
    accepted: int


class FileUploaded(TypedDict):
    file_id: str


class HireList(TypedDict):
    hires: list[Hire]
    next_cursor: str | None


class VersionInfo(TypedDict):
    version: str
    state: str


class Me(TypedDict):
    id: str
    versions: list[VersionInfo]
    service_url: str


class GatewayCallRequest(TypedDict):
    """The body of ``POST <gateway>/v1/call`` (section 9), sent with the hire token as Bearer."""

    connection: str
    tool: str
    arguments: dict[str, Json]
    idempotency_key: str
    note: NotRequired[str]


class GatewayDone(TypedDict):
    status: Literal["done"]
    result: Json


class GatewayFailed(TypedDict):
    status: Literal["failed"]
    error: str
    outcome: Literal["not_sent", "sent", "unknown"]
    detail: NotRequired[str]
    result: NotRequired[Json]


class GatewayPendingApproval(TypedDict):
    status: Literal["pending_approval"]
    action_id: str


class GatewayDenied(TypedDict):
    status: Literal["denied"]
    reason: str


GatewayCallAnswer: TypeAlias = GatewayDone | GatewayFailed | GatewayPendingApproval | GatewayDenied
