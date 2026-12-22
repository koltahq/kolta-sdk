"""The Bot API (protocol section 6) as a bot calls it: every request signed with the bot's key."""

from __future__ import annotations

import asyncio
import json
import random
import re
import time
import uuid
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from email.utils import parsedate_to_datetime
from typing import Any, Literal, TypeVar
from urllib.parse import quote, urlencode

import httpx

from . import schema
from .events import check_outgoing
from .signature import RequestSigner, is_bot_id, request_target
from .types import (
    ActionResponse,
    ActionResultAccepted,
    BotEvent,
    EventsAccepted,
    FileUploaded,
    Hire,
    HireList,
    HireStatus,
    HireToken,
    Json,
    Me,
    PrivateJwk,
)

T = TypeVar("T")

_MAX_ATTEMPTS = 4
# A longer Retry-After is the caller's to wait out, not a hidden pause inside one call.
_MAX_RETRY_AFTER_S = 60.0


class KoltaApiError(Exception):
    """Kolta answered with an error status.

    For ``propose_action``, 409 is an idempotency key used with another action or other params, and 422 at ``/action``
    an action declared via a connection, which the bot calls at the MCP Gateway instead.
    """

    def __init__(self, status: int, code: str, message: str, *, at: str | None = None, retry_after_s: float | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        """The ``error`` of the body, or ``http_<status>`` when it had none."""
        self.at = at
        """JSON Pointer into the request body, when Kolta gave one."""
        self.retry_after_s = retry_after_s


def dump_json(value: object) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def _reject_constant(name: str) -> None:
    raise ValueError(f"{name} is not JSON")


def load_json(data: bytes) -> Any:
    """Strict JSON in UTF-8: json.loads alone also takes NaN, UTF-16 and a byte order mark."""
    return json.loads(data.decode("utf-8"), parse_constant=_reject_constant)


def _backoff(attempt: int) -> float:
    """Equal jitter: half the step fixed, half random, so retrying bots spread out."""
    step: float = 0.25 * 2 ** (attempt - 1)
    return step / 2 + random.random() * step / 2


def _retry_after(header: str | None) -> float | None:
    if header is None:
        return None
    if re.fullmatch(r"\s*[0-9]+\s*", header):
        return float(header)
    try:
        return max(0.0, parsedate_to_datetime(header).timestamp() - time.time())
    except ValueError:
        return None


def _segment(value: str) -> str:
    return quote(value, safe="")


class KoltaClient:
    """Safe calls are retried, at most 4 attempts in all, on a network error, 429 and 5xx. An upload is not."""

    def __init__(self, *, bot_id: str, key: PrivateJwk, url: str, http: httpx.AsyncClient | None = None) -> None:
        """``url`` is Kolta's base URL. ``http`` replaces the client this one would make, and stays the caller's to close."""
        if not is_bot_id(bot_id):
            raise ValueError(f"bot_id {bot_id!r} is not a bot id")
        self.bot_id = bot_id
        self._signer = RequestSigner(key)
        self._base = url.rstrip("/")
        self._own_http = http is None
        self._http = http

    @property
    def http(self) -> httpx.AsyncClient:
        if self._http is None:
            self._http = httpx.AsyncClient(timeout=httpx.Timeout(60.0, connect=10.0))
        return self._http

    async def aclose(self) -> None:
        if self._own_http and self._http is not None:
            await self._http.aclose()
            self._http = None

    async def __aenter__(self) -> KoltaClient:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.aclose()

    async def post_events(self, hire_id: str, events: Sequence[BotEvent]) -> EventsAccepted:
        """Events without an id get one, so a retried batch cannot post them twice (Kolta ignores a repeated id)."""
        body = {"events": [{**event, "id": event.get("id") or str(uuid.uuid4())} for event in events]}
        check_outgoing(schema.event_batch_errors, body, "POST /hires/{hire_id}/events")
        return await self._json("POST", f"/hires/{_segment(hire_id)}/events", schema.parse_events_accepted, body)

    async def propose_action(
        self, hire_id: str, *, idempotency_key: str, action: str, params: Mapping[str, Json], note: str | None = None
    ) -> ActionResponse:
        """Section 7.2. The same key always returns the same action: it is never created or run twice."""
        body = {"idempotency_key": idempotency_key, "action": action, "params": dict(params)}
        if note is not None:
            body["note"] = note
        check_outgoing(schema.action_request_errors, body, "POST /hires/{hire_id}/actions")
        return await self._json("POST", f"/hires/{_segment(hire_id)}/actions", schema.parse_action_response, body)

    async def action_result(self, action_id: str, status: Literal["done", "failed"], summary: str) -> ActionResultAccepted:
        """How a ``via: "bot"`` action went. Kolta records one result per action, so repeating it is safe."""
        body = {"status": status, "summary": summary}
        check_outgoing(schema.action_result_errors, body, "POST /actions/{action_id}/result")
        return await self._json("POST", f"/actions/{_segment(action_id)}/result", schema.parse_action_result_accepted, body)

    async def get_hire(self, hire_id: str) -> Hire:
        return await self._json("GET", f"/hires/{_segment(hire_id)}", schema.parse_hire)

    async def list_hires(self, *, status: HireStatus | None = None, cursor: str | None = None) -> HireList:
        query = urlencode([(k, v) for k, v in (("status", status), ("cursor", cursor)) if v is not None])
        return await self._json("GET", f"/hires{'?' if query else ''}{query}", schema.parse_hire_list)

    async def all_hires(self, *, status: HireStatus | None = None) -> AsyncIterator[Hire]:
        """Every hire of this bot, page after page: what a bot reads to rebuild lost state."""
        cursor: str | None = None
        while True:
            page = await self.list_hires(status=status, cursor=cursor)
            for hire in page["hires"]:
                yield hire
            cursor = page["next_cursor"]
            if cursor is None:
                return

    async def hire_token(self, hire_id: str) -> HireToken:
        """A fresh hire token for the MCP Gateway (section 9), outside an event."""
        return await self._json("POST", f"/hires/{_segment(hire_id)}/token", schema.parse_hire_token)

    async def upload_file(self, hire_id: str, *, name: str, mime: str, body: bytes) -> FileUploaded:
        """Not retried: a second upload would store a second file."""
        headers = {"Content-Type": mime, "Kolta-File-Name": _segment(name)}
        path = f"/hires/{_segment(hire_id)}/files"
        response = await self._send("POST", path, body, headers, retry=False)
        return self._read(response, "POST", path, schema.parse_file_uploaded)

    async def download_file(self, file_id: str) -> httpx.Response:
        """The 2xx response, read: ``content`` holds the bytes, its Content-Type is the file's."""
        return await self._send("GET", f"/files/{_segment(file_id)}")

    async def me(self) -> Me:
        return await self._json("GET", "/me", schema.parse_me)

    def for_hire(self, hire_id: str) -> HireClient:
        return HireClient(self, hire_id)

    async def _json(self, method: str, path: str, parse: Callable[[object], T], body: object = None) -> T:
        if body is None:
            response = await self._send(method, path)
        else:
            response = await self._send(method, path, dump_json(body), {"Content-Type": "application/json"})
        return self._read(response, method, path, parse)

    @staticmethod
    def _read(response: httpx.Response, method: str, path: str, parse: Callable[[object], T]) -> T:
        try:
            return parse(load_json(response.content))
        except ValueError as error:
            raise KoltaApiError(response.status_code, "bad_response", f"{method} {path}: Kolta's answer does not parse: {error}") from None

    async def _send(
        self, method: str, path: str, body: bytes = b"", headers: Mapping[str, str] | None = None, *, retry: bool = True
    ) -> httpx.Response:
        attempt = 0
        while True:
            attempt += 1
            last = not retry or attempt >= _MAX_ATTEMPTS
            request = self.http.build_request(method, f"{self._base}/bot/v1{path}", content=body, headers=dict(headers or {}))
            # Signed exactly as it goes on the request line. A fresh request id every attempt: Kolta refuses one it has
            # seen; event ids and idempotency keys make the retry safe.
            target = request_target(method, request.url.raw_path.decode("ascii"))
            request.headers.update(
                self._signer.sign(target=target, request_id=str(uuid.uuid4()), body=body, bot_id=self.bot_id, timestamp=int(time.time()))
            )
            try:
                response = await self.http.send(request)
            except httpx.TransportError:
                if last:
                    raise
                await asyncio.sleep(_backoff(attempt))
                continue
            if response.is_success:
                return response
            after = _retry_after(response.headers.get("Retry-After")) if response.status_code == 429 else None
            wait = _backoff(attempt) if after is None else after
            retryable = response.status_code == 429 or response.status_code >= 500
            if last or not retryable or wait > _MAX_RETRY_AFTER_S:
                raise _api_error(response, method, path, after)
            await asyncio.sleep(wait)


def _api_error(response: httpx.Response, method: str, path: str, retry_after_s: float | None) -> KoltaApiError:
    body: dict[str, str] = {}
    try:
        body = schema.parse_error_body(load_json(response.content))
    except ValueError:
        pass  # Not Kolta's JSON: a proxy's page, say. The status is all there is.
    status, at = response.status_code, body.get("at")
    code = body.get("error", f"http_{status}")
    detail = f": {body['message']}" if "message" in body else ""
    where = f" (at {at})" if at is not None else ""
    return KoltaApiError(status, code, f"{method} {path} answered {status} {code}{detail}{where}", at=at, retry_after_s=retry_after_s)


class HireClient:
    """The Bot API calls that name a hire, bound to one."""

    def __init__(self, client: KoltaClient, hire_id: str) -> None:
        self._client = client
        self.hire_id = hire_id

    async def post_events(self, events: Sequence[BotEvent]) -> EventsAccepted:
        return await self._client.post_events(self.hire_id, events)

    async def propose_action(
        self, *, idempotency_key: str, action: str, params: Mapping[str, Json], note: str | None = None
    ) -> ActionResponse:
        return await self._client.propose_action(self.hire_id, idempotency_key=idempotency_key, action=action, params=params, note=note)

    async def action_result(self, action_id: str, status: Literal["done", "failed"], summary: str) -> ActionResultAccepted:
        return await self._client.action_result(action_id, status, summary)

    async def get_hire(self) -> Hire:
        return await self._client.get_hire(self.hire_id)

    async def hire_token(self) -> HireToken:
        return await self._client.hire_token(self.hire_id)

    async def upload_file(self, *, name: str, mime: str, body: bytes) -> FileUploaded:
        return await self._client.upload_file(self.hire_id, name=name, mime=mime, body=body)

    async def download_file(self, file_id: str) -> httpx.Response:
        return await self._client.download_file(file_id)
