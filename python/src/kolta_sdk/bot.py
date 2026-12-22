"""A bot service as one ASGI application.

It verifies what Kolta sends (protocol section 4), reads it leniently (section 10), runs the handler at most once per
event id (section 5.3) and answers inline, as JSON or as a stream (section 5.2).
"""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import logging
import time
from collections import OrderedDict
from collections.abc import AsyncIterable, AsyncIterator, Awaitable, Callable, MutableMapping, Sequence
from dataclasses import dataclass, field
from time import monotonic
from typing import Any, Generic, Protocol, TypeVar, cast

import httpx

from . import schema
from .client import HireClient, KoltaClient, dump_json, load_json
from .events import check_outgoing
from .signature import Refused, bot_target, is_private_jwk, verify_request
from .types import (
    ActionResolvedData,
    BotEvent,
    CardActionData,
    Event,
    Hire,
    HireSyncData,
    HireToken,
    Jwks,
    MessageCreatedData,
    PrivateJwk,
    PublicJwk,
    ScheduleDueData,
    ViewActionAnswer,
    ViewActionData,
    ViewQueryAnswer,
    ViewQueryData,
)

log = logging.getLogger("kolta_sdk")

_MAX_BODY_BYTES = 1024 * 1024
# Section 5.2 allows 60 s of silence; a comment every 15 s keeps proxies and Kolta patient.
_KEEPALIVE_S = 15.0
_SEEN_TTL_S = 15 * 60.0
# Section 4: refetch Kolta's keys on an unknown kid, at most once a minute, counted from the last fetch that worked.
_JWKS_REFETCH_S = 60.0
# After a failed fetch: soon enough that Kolta's next attempt of the same event finds the keys.
_JWKS_RETRY_S = 5.0
_JWKS_TIMEOUT_S = 5.0

D = TypeVar("D")
Scope = MutableMapping[str, Any]
Receive = Callable[[], Awaitable[MutableMapping[str, Any]]]
Send = Callable[[MutableMapping[str, Any]], Awaitable[None]]


class Stopped(Exception):
    """Raised by ``EventContext.raise_if_stopped``."""


@dataclass(frozen=True, slots=True)
class EventContext(Generic[D]):
    event: Event
    hire: Hire
    data: D
    token: HireToken
    """The hire token for the MCP Gateway (section 9)."""
    kolta: HireClient
    """The Bot API, bound to this hire."""
    stopped: asyncio.Event
    """Set when Kolta closes the connection: the owner pressed Stop, or Kolta gave up on this attempt."""

    def raise_if_stopped(self) -> None:
        """For a handler that returns its answer: nothing is kept, so the next attempt does the work."""
        if self.stopped.is_set():
            raise Stopped


TurnAnswer = Sequence[BotEvent] | None
"""None (204), or bot events answered inline as JSON."""
TurnHandler = Callable[[EventContext[D]], "Awaitable[TurnAnswer] | TurnAnswer | AsyncIterable[BotEvent]"]
"""An async generator streams its events as they come (text/event-stream)."""
SyncHandler = Callable[[EventContext[HireSyncData]], "Awaitable[None] | None"]
ViewQueryHandler = Callable[[EventContext[ViewQueryData]], "Awaitable[ViewQueryAnswer | None] | ViewQueryAnswer | None"]
ViewActionHandler = Callable[[EventContext[ViewActionData]], "Awaitable[ViewActionAnswer | None] | ViewActionAnswer | None"]


class StatusError(Exception):
    """Raised by a handler to answer Kolta with this status instead of an answer (section 5.2).

    409 when the bot does not know the hire (Kolta sends hire.sync and retries), 429 or 5xx to be retried
    (``retry_after_s`` is sent as Retry-After), another 4xx for a permanent failure. Nothing is kept, so a redelivery
    runs the handler again. A generator cannot use it: its 200 went out before it ran.
    """

    def __init__(self, status: int, code: str, *, message: str | None = None, retry_after_s: int | None = None) -> None:
        # 401 belongs to the SDK's own signature check.
        if not 400 <= status <= 599 or status == 401:
            raise ValueError(f"status must be a 4xx or 5xx other than 401, got {status}")
        if retry_after_s is not None and retry_after_s < 0:
            raise ValueError(f"retry_after_s must be whole seconds, got {retry_after_s}")
        super().__init__(message or f"{status} {code}")
        self.status = status
        self.code = code
        self.detail = message
        self.retry_after_s = retry_after_s


@dataclass(frozen=True, slots=True)
class RecordedAnswer:
    """An answer as sent, kept to answer a redelivery with. ``body`` is JSON."""

    status: int
    body: bytes | None = None


@dataclass(frozen=True, slots=True)
class SeenRecord:
    attempt: int
    """The highest attempt accepted for this event id."""
    answer: RecordedAnswer | None = None
    """Set once the event was handled."""


class SeenStore(Protocol):
    """Event ids already accepted. Keep a record at least 15 minutes. A bot on several instances shares one store."""

    async def get(self, event_id: str) -> SeenRecord | None: ...
    async def set(self, event_id: str, record: SeenRecord) -> None: ...


class HireSeqStore(Protocol):
    """The highest hire.seq seen per hire (section 5.3)."""

    async def advance(self, hire_id: str, seq: int) -> bool:
        """Records ``seq`` and answers True, or answers False when a higher one was seen. Atomic in a shared store."""
        ...


class MemorySeenStore:
    """In this process, bounded by count and bytes: under heavy load an id can be forgotten before 15 minutes."""

    def __init__(self, max_entries: int = 10_000, max_bytes: int = 16 * 1024 * 1024) -> None:
        self._entries: OrderedDict[str, tuple[SeenRecord, float, int]] = OrderedDict()
        self._bytes = 0
        self._max_entries = max_entries
        self._max_bytes = max_bytes

    def _drop(self, event_id: str) -> None:
        entry = self._entries.pop(event_id, None)
        if entry is not None:
            self._bytes -= entry[2]

    async def get(self, event_id: str) -> SeenRecord | None:
        entry = self._entries.get(event_id)
        if entry is not None and monotonic() - entry[1] > _SEEN_TTL_S:
            self._drop(event_id)
            return None
        return entry[0] if entry is not None else None

    async def set(self, event_id: str, record: SeenRecord) -> None:
        self._drop(event_id)
        now = monotonic()
        size = len(record.answer.body) if record.answer is not None and record.answer.body is not None else 0
        self._entries[event_id] = (record, now, size)
        self._bytes += size
        while len(self._entries) > 1:
            oldest, (_, at, _) = next(iter(self._entries.items()))
            if now - at <= _SEEN_TTL_S and len(self._entries) <= self._max_entries and self._bytes <= self._max_bytes:
                break
            self._drop(oldest)


class MemoryHireSeqStore:
    def __init__(self, max_hires: int = 100_000) -> None:
        self._highest: OrderedDict[str, int] = OrderedDict()
        self._max_hires = max_hires

    async def advance(self, hire_id: str, seq: int) -> bool:
        if seq < self._highest.get(hire_id, 0):
            return False
        self._highest[hire_id] = seq
        self._highest.move_to_end(hire_id)
        if len(self._highest) > self._max_hires:
            self._highest.popitem(last=False)
        return True


class _KeysUnavailable(Exception):
    pass


class _KoltaKeys:
    def __init__(self, client: KoltaClient, url: str, jwks: Jwks | None) -> None:
        self._client = client
        self._url = f"{url.rstrip('/')}/.well-known/jwks.json"
        self._fixed = jwks is not None
        self._keys: dict[str, PublicJwk] = {k["kid"]: k for k in jwks["keys"]} if jwks is not None else {}
        self._fetched_at = self._failed_at = float("-inf")
        self._failure: Exception | None = None
        self._loading: asyncio.Task[None] | None = None

    async def _load(self) -> None:
        try:
            async with asyncio.timeout(_JWKS_TIMEOUT_S):
                response = await self._client.http.get(self._url, headers={"Accept": "application/json"})
            if not response.is_success:
                raise ValueError(f"{self._url} answered {response.status_code}")
            self._keys = {k["kid"]: k for k in schema.parse_jwks(load_json(response.content))["keys"]}
            self._fetched_at, self._failure = monotonic(), None
        except (httpx.HTTPError, TimeoutError, ValueError) as error:
            self._failed_at, self._failure = monotonic(), error
        finally:
            self._loading = None

    async def __call__(self, kid: str, _bot_id: str | None = None) -> PublicJwk | None:
        if kid not in self._keys and not self._fixed:
            now = monotonic()
            due = now - self._fetched_at >= _JWKS_REFETCH_S if self._failure is None else now - self._failed_at >= _JWKS_RETRY_S
            if self._loading is None and due:
                self._loading = asyncio.create_task(self._load())
            if self._loading is not None:
                # Shared by every event that waits: one that goes away must not cancel it.
                await asyncio.shield(self._loading)
        key = self._keys.get(kid)
        # Kolta could not be asked: a 503 lets it retry, where unknown_key would lose the event.
        if key is None and self._failure is not None:
            raise _KeysUnavailable("Kolta's JWKS could not be read") from self._failure
        return key


@dataclass(slots=True)
class _Run:
    attempt: int
    outcome: asyncio.Future[RecordedAnswer | None]
    """The answer, or None when the handler raised or its stream was cut."""


@dataclass(slots=True)
class _Reply:
    answer: RecordedAnswer
    headers: dict[str, str] = field(default_factory=dict)


@dataclass(slots=True)
class _Stream:
    events: AsyncIterable[BotEvent]
    event: Event
    finish: Callable[[RecordedAnswer | None], Awaitable[None]]


def _ok(value: object) -> RecordedAnswer:
    return RecordedAnswer(200, dump_json(value))


def _failure(status: int, error: str, message: str | None = None) -> RecordedAnswer:
    return RecordedAnswer(status, dump_json({"error": error} if message is None else {"error": error, "message": message}))


_NO_CONTENT = RecordedAnswer(204)
_NO_SUCH_VIEW = _failure(404, "unknown_view")


async def _settled(value: Any) -> Any:
    return await value if inspect.isawaitable(value) else value


class Bot:
    """The bot, an ASGI application: ``uvicorn my_bot:bot``, ``app.mount("/bot", bot)`` or ``kolta_sdk.serve(bot, port=…)``.

    Every handler is optional. An event without one is answered 204; a view without one 404.
    """

    def __init__(
        self,
        *,
        bot_id: str,
        key: PrivateJwk,
        kolta_url: str,
        jwks: Jwks | None = None,
        http: httpx.AsyncClient | None = None,
        seen: SeenStore | None = None,
        hire_seq: HireSeqStore | None = None,
        on_error: Callable[[BaseException, Event | None], None] | None = None,
    ) -> None:
        """``key`` is the bot's private JWK (``kolta-bot keygen``). Kolta's keys are read from
        ``<kolta_url>/.well-known/jwks.json``, unless ``jwks`` gives them (tests). ``on_error`` hears of a handler that
        raised, an invalid answer and a store or JWKS failure; they are logged by default.
        """
        if not is_private_jwk(key):
            raise ValueError("key must be the bot's private ML-DSA-65 JWK with its kid (kolta-bot keygen prints one)")
        self.bot_id = bot_id
        self.kolta = KoltaClient(bot_id=bot_id, key=key, url=kolta_url, http=http)
        """The Bot API, for work outside a handler."""
        self._target = bot_target(bot_id)
        self._keys = _KoltaKeys(self.kolta, kolta_url, jwks)
        self._seen: SeenStore = seen or MemorySeenStore()
        self._hire_seq: HireSeqStore = hire_seq or MemoryHireSeqStore()
        self._on_error = on_error
        self._handlers: dict[str, Callable[[EventContext[Any]], Any]] = {}
        self._runs: dict[str, _Run] = {}
        self._syncs: dict[str, tuple[asyncio.Lock, int]] = {}
        self._tasks: set[asyncio.Task[Any]] = set()

    # ---------- handlers ----------

    def on_hire_sync(self, handler: SyncHandler) -> SyncHandler:
        """The hire changed. Runs of one hire never overlap, and a state older than one seen is dropped."""
        self._handlers["hire.sync"] = handler
        return handler

    def on_message(self, handler: TurnHandler[MessageCreatedData]) -> TurnHandler[MessageCreatedData]:
        """The owner sent a message."""
        self._handlers["message.created"] = handler
        return handler

    def on_card_action(self, handler: TurnHandler[CardActionData]) -> TurnHandler[CardActionData]:
        """The owner pressed a button on one of the bot's cards."""
        self._handlers["card.action"] = handler
        return handler

    def on_action_resolved(self, handler: TurnHandler[ActionResolvedData]) -> TurnHandler[ActionResolvedData]:
        """An action was decided, or Kolta executed it. Return the events rather than stream them: a failure is then retried."""
        self._handlers["action.resolved"] = handler
        return handler

    def on_schedule_due(self, handler: TurnHandler[ScheduleDueData]) -> TurnHandler[ScheduleDueData]:
        """A scheduled run is due. ``[]`` closes it at once as "nothing new"; None says a report follows later."""
        self._handlers["schedule.due"] = handler
        return handler

    def on_view_query(self, handler: ViewQueryHandler) -> ViewQueryHandler:
        """Kolta opened a data view. None: the bot does not serve it (404)."""
        self._handlers["view.query"] = handler
        return handler

    def on_view_action(self, handler: ViewActionHandler) -> ViewActionHandler:
        """The owner pressed a row action. None: the bot does not serve the view (404)."""
        self._handlers["view.action"] = handler
        return handler

    # ---------- ASGI ----------

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "lifespan":
            await receive()
            await send({"type": "lifespan.startup.complete"})
            await receive()
            await self.aclose()
            await send({"type": "lifespan.shutdown.complete"})
        elif scope["type"] == "http":
            await self._http(scope, receive, send)
        else:
            raise RuntimeError(f"kolta_sdk serves HTTP only, not {scope['type']}")

    async def aclose(self) -> None:
        await self.kolta.aclose()

    async def _http(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["method"] != "POST":
            return await _respond(send, _Reply(_failure(405, "method_not_allowed"), {"Allow": "POST"}))
        body = bytearray()
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            body += message.get("body", b"")
            if len(body) > _MAX_BODY_BYTES:
                return await _respond(send, _Reply(_failure(413, "too_large", f"the limit is {_MAX_BODY_BYTES} bytes")))
            if not message.get("more_body", False):
                break

        stopped = asyncio.Event()
        watch = self._spawn(_watch(receive, stopped))
        # Its own task: a server that cancels the request when the client goes away must not cancel a handler half way.
        work = self._spawn(self._handle([(k.decode("latin-1"), v.decode("latin-1")) for k, v in scope["headers"]], bytes(body), stopped))
        streaming = False
        try:
            reply = await asyncio.shield(work)
            if isinstance(reply, _Stream):
                streaming = True
                # Shielded too: the generator is then closed, and the run finished, before the request ends.
                await asyncio.shield(self._spawn(self._stream(reply, stopped, send)))
            else:
                await _respond(send, reply)
        except asyncio.CancelledError:
            stopped.set()
            if not streaming:
                work.add_done_callback(self._abandon)
            raise
        finally:
            watch.cancel()

    def _abandon(self, work: asyncio.Task[_Reply | _Stream]) -> None:
        """The request was cancelled before its stream began: nothing of it was sent, so nothing is kept."""
        if not work.cancelled() and work.exception() is None:
            reply = work.result()
            if isinstance(reply, _Stream):
                self._spawn(reply.finish(None))

    def _spawn(self, work: Any) -> asyncio.Task[Any]:
        task: asyncio.Task[Any] = asyncio.create_task(work)
        # The event loop keeps only weak references to its tasks.
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    def _report(self, error: BaseException, event: Event | None = None) -> None:
        try:
            if self._on_error is not None:
                self._on_error(error, event)
            else:
                log.error("kolta bot: %s", error, exc_info=error)
        except Exception:
            log.exception("kolta bot: on_error itself failed")

    # ---------- the protocol ----------

    async def _handle(self, headers: list[tuple[str, str]], body: bytes, stopped: asyncio.Event) -> _Reply | _Stream:
        # Section 4, in its order: key, signature, timestamp, digest.
        try:
            check = await verify_request(headers=headers, body=body, target=self._target, resolve_key=self._keys, now=time.time())
        except _KeysUnavailable as error:
            self._report(error)
            return _Reply(_failure(503, "unavailable"))
        except Exception as error:
            self._report(error)
            return _Reply(_failure(500, "internal"))
        if isinstance(check, Refused):
            return _Reply(_failure(401, check.error))
        try:
            raw = load_json(body)
        except (ValueError, RecursionError):
            return _Reply(_failure(400, "bad_event", "the body is not JSON"))
        fields = raw if isinstance(raw, dict) else {}
        if fields.get("id") != check.request_id:
            return _Reply(_failure(400, "bad_event", "Kolta-Request-Id is not the event id"))
        attempt = fields.get("attempt")
        if type(attempt) is not int or attempt < 1:
            return _Reply(_failure(400, "bad_event", "/attempt must be an integer >= 1"))
        return await self._deliver(check.request_id, attempt, raw, stopped)

    async def _deliver(self, event_id: str, attempt: int, raw: object, stopped: asyncio.Event) -> _Reply | _Stream:
        """Sections 4 and 5.3: a redelivery has the same id and a higher attempt; the same attempt again is a replay."""
        # A run may end while a slow store still reads the record from before it: its outcome counts, not that record.
        before = self._runs.get(event_id)
        try:
            prior = await self._seen.get(event_id)
        except Exception as error:
            self._report(error)
            return _Reply(_failure(503, "unavailable"))
        # No await from here until a run is registered, so two copies of one request cannot both pass.
        run = self._runs.get(event_id) or before
        if attempt <= max(prior.attempt if prior else 0, run.attempt if run else 0):
            return _Reply(_failure(401, "replayed"))
        if prior is not None and prior.answer is not None:
            await self._keep(event_id, SeenRecord(attempt, prior.answer))
            return _Reply(prior.answer)
        while run is not None:
            run.attempt = max(run.attempt, attempt)
            answer = await asyncio.shield(run.outcome)
            if answer is not None:
                return _Reply(answer)
            # That run failed or lost its connection: this attempt does the work.
            run = self._runs.get(event_id)
        return await self._start(event_id, attempt, raw, stopped)

    async def _keep(self, event_id: str, record: SeenRecord, event: Event | None = None) -> None:
        try:
            await self._seen.set(event_id, record)
        except Exception as error:
            self._report(error, event)

    async def _start(self, event_id: str, attempt: int, raw: object, stopped: asyncio.Event) -> _Reply | _Stream:
        run = _Run(attempt, asyncio.get_running_loop().create_future())
        self._runs[event_id] = run
        event: Event | None = None

        async def finish(answer: RecordedAnswer | None) -> None:
            if run.outcome.done():
                return
            # A JSON answer is kept once its handler returned, even if the connection was cut meanwhile: the work is
            # done. A handler that raised, and a stream cut before its end, keep nothing.
            if answer is not None:
                await self._keep(event_id, SeenRecord(run.attempt, answer), event)
            if self._runs.get(event_id) is run:
                del self._runs[event_id]
            run.outcome.set_result(answer)

        try:
            await self._seen.set(event_id, SeenRecord(attempt))
            try:
                event = schema.parse_event(raw)
            except schema.InvalidValue as error:
                # Section 10: an event type this version does not know is answered 204.
                unknown = isinstance(error, schema.UnknownEventType)
                answer = _NO_CONTENT if unknown else _failure(400, "bad_event", str(error))
                await finish(answer)
                return _Reply(answer)
            reply = await self._dispatch(event, stopped)
            if isinstance(reply, RecordedAnswer):
                await finish(reply)
                return _Reply(reply)
            return _Stream(reply, event, finish)
        except StatusError as error:
            await finish(None)
            headers = {} if error.retry_after_s is None else {"Retry-After": str(error.retry_after_s)}
            return _Reply(_failure(error.status, error.code, error.detail), headers)
        except Exception as error:
            await finish(None)
            # A handler that raises after Stop is only noticing it.
            if not stopped.is_set():
                self._report(error, event)
            return _Reply(_failure(500, "internal"))
        except BaseException:
            await finish(None)
            raise

    async def _dispatch(self, event: Event, stopped: asyncio.Event) -> RecordedAnswer | AsyncIterable[BotEvent]:
        kind, hire, token = event["type"], event["hire"], event["token"]
        if hire is None or token is None:
            return _NO_CONTENT  # ping, the one event about no hire: parse_event checked it.
        # Section 5.3: every event carries the whole hire, so any of them shows the hire's seq.
        fresh = await self._hire_seq.advance(hire["id"], hire["seq"])
        handler = self._handlers.get(kind)
        context: EventContext[Any] = EventContext(event, hire, event["data"], token, self.kolta.for_hire(hire["id"]), stopped)

        if kind == "hire.sync":
            # Only the newest state matters: a lower seq is answered 204 and dropped.
            if fresh and handler is not None:
                async with self._in_order(hire["id"]):
                    # A newer hire.sync may have arrived while this one waited for its turn.
                    if await self._hire_seq.advance(hire["id"], hire["seq"]):
                        await _settled(handler(context))
            return _NO_CONTENT

        if kind in ("view.query", "view.action"):
            if handler is None:
                self._report(LookupError(f'{kind} for view "{event["data"]["view"]}", but the bot has no handler: answered 404'), event)
                return _NO_SUCH_VIEW
            answer = await _settled(handler(context))
            if answer is None:
                return _NO_SUCH_VIEW
            errors_of = schema.view_query_answer_errors if kind == "view.query" else schema.view_action_answer_errors
            check_outgoing(errors_of, answer, f"the {kind} answer")
            return _ok(answer)

        if handler is None:
            return _NO_CONTENT
        out = handler(context)
        if isinstance(out, AsyncIterable):
            return cast(AsyncIterable[BotEvent], out)
        events = await _settled(out)
        if events is None:
            return _NO_CONTENT
        if not isinstance(events, (list, tuple)):
            raise TypeError("a turn handler returns None, a list of bot events, or is an async generator of them")
        batch = {"events": list(events)}
        check_outgoing(schema.event_batch_errors, batch, f"the answer to {kind}")
        return _ok(batch)

    @contextlib.asynccontextmanager
    async def _in_order(self, hire_id: str) -> AsyncIterator[None]:
        lock, users = self._syncs.get(hire_id, (asyncio.Lock(), 0))
        self._syncs[hire_id] = (lock, users + 1)
        try:
            async with lock:
                yield
        finally:
            lock, users = self._syncs[hire_id]
            if users == 1:
                del self._syncs[hire_id]
            else:
                self._syncs[hire_id] = (lock, users - 1)

    async def _stream(self, stream: _Stream, stopped: asyncio.Event, send: Send) -> None:
        kind = stream.event["type"]
        sent: list[BotEvent] = []
        # One place: the generator runs no further ahead than the connection. None ends it, an exception breaks it.
        queue: asyncio.Queue[BotEvent | Exception | None] = asyncio.Queue(maxsize=1)

        async def pump() -> None:
            # One task for the whole generator, so a timeout or a task group may span its yields.
            iterator = aiter(stream.events)
            count = 0
            try:
                async for item in iterator:
                    check_outgoing(schema.bot_event_errors, item, f"streamed event {count} of the answer to {kind}")
                    await queue.put(item)
                    count += 1
                await queue.put(None)
            except Exception as error:
                await queue.put(error)
            finally:
                close = getattr(iterator, "aclose", None)
                if close is not None:
                    await close()

        producer = self._spawn(pump())
        stop = self._spawn(stopped.wait())
        complete = False
        try:
            await send({"type": "http.response.start", "status": 200, "headers": _SSE_HEADERS})
            await send({"type": "http.response.body", "body": b"", "more_body": True})
            while not stopped.is_set():
                step = asyncio.ensure_future(queue.get())
                try:
                    await asyncio.wait({step, producer, stop}, timeout=_KEEPALIVE_S, return_when=asyncio.FIRST_COMPLETED)
                    if not step.done() and not queue.empty():
                        await step
                finally:
                    if not step.done():
                        step.cancel()
                if stopped.is_set():
                    break
                if step.done() and not step.cancelled():
                    item = step.result()
                    if isinstance(item, Exception):
                        raise item
                    if item is None:
                        complete = True
                        break
                    await send({"type": "http.response.body", "body": b"data: " + dump_json(item) + b"\n\n", "more_body": True})
                    sent.append(item)
                elif producer.done():
                    break
                else:
                    await send({"type": "http.response.body", "body": b": keepalive\n\n", "more_body": True})
        except Exception as error:
            # The generator raised, its event is not v1, or the connection went away under a send.
            if not stopped.is_set():
                self._report(error, stream.event)
        finally:
            stop.cancel()
            # Raises CancelledError inside the generator, at what it awaits: its finally blocks run now.
            producer.cancel()
            await asyncio.wait({producer})
            if not producer.cancelled() and (failed := producer.exception()) is not None:
                self._report(failed, stream.event)
            # Kept only when whole. Without a last chunk Kolta sees a cut stream and marks the turn broken (section 6.1).
            await stream.finish(_ok({"events": sent}) if complete else None)
        if complete:
            await send({"type": "http.response.body", "body": b"", "more_body": False})


_SSE_HEADERS = [
    (b"content-type", b"text/event-stream"),
    (b"cache-control", b"no-cache"),
    # nginx would otherwise buffer the stream.
    (b"x-accel-buffering", b"no"),
]


async def _watch(receive: Receive, stopped: asyncio.Event) -> None:
    while (await receive())["type"] != "http.disconnect":
        pass
    stopped.set()


async def _respond(send: Send, reply: _Reply) -> None:
    body = reply.answer.body
    headers = [(k.lower().encode(), v.encode()) for k, v in reply.headers.items()]
    if body is not None:
        headers += [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]
    await send({"type": "http.response.start", "status": reply.answer.status, "headers": headers})
    await send({"type": "http.response.body", "body": body or b"", "more_body": False})
