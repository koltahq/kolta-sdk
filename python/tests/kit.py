"""A Kolta for tests, in process: it signs events with its own key, and verifies and records every Bot API call."""

import asyncio
import json
import uuid
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

import httpx

from kolta_sdk import Bot, Refused, RequestSigner, Verified, bot_target, generate_key_pair, public_jwk_of, request_target, verify_request

ROOT = Path(__file__).parents[2]
FIXTURES = ROOT / "typescript/contract/fixtures"
BOT_ID = "cally"
KOLTA_URL = "http://kolta.test"
HIRE_ID = "hire_01JDZK4R7W2M5Q8T3V6X9B1C4E"


def fixture(name: str) -> Any:
    return json.loads((FIXTURES / f"{name}.json").read_text("utf-8"))


EVENTS = fixture("events")
API = fixture("bot-api")


def run(test: Callable[[], Awaitable[None]]) -> None:
    async def limited() -> None:
        async with asyncio.timeout(10):
            await test()

    asyncio.run(limited())


async def until(ready: Callable[[], bool]) -> None:
    async with asyncio.timeout(5):
        while not ready():
            await asyncio.sleep(0)


def new_event_id() -> str:
    return f"evt_{uuid.uuid4().hex}"


class Answer:
    def __init__(self) -> None:
        self.status = 0
        self.headers: dict[str, str] = {}
        self.body = b""
        self.complete = False

    def json(self) -> Any:
        return json.loads(self.body)

    @property
    def streamed(self) -> list[Any]:
        return [json.loads(line[6:]) for line in self.body.decode().split("\n\n") if line.startswith("data: ")]


class FakeKolta:
    def __init__(self) -> None:
        self.key = generate_key_pair()
        self.bot_key = generate_key_pair()
        self.calls: list[tuple[httpx.Request, Verified | Refused]] = []
        self.queued: list[httpx.Response | Exception] = []
        """Served before routing, after the signature check."""
        self.jwks_fetches = 0
        self.jwks_answer: Callable[[], httpx.Response] = lambda: httpx.Response(200, json={"keys": [public_jwk_of(self.key)]})
        self.signer = RequestSigner(self.key)
        self.http = httpx.AsyncClient(transport=httpx.MockTransport(self._serve))
        self.errors: list[BaseException] = []

    def bot(self, **options: Any) -> Bot:
        defaults: dict[str, Any] = {
            "bot_id": BOT_ID,
            "key": self.bot_key,
            "kolta_url": KOLTA_URL,
            "http": self.http,
            "on_error": lambda e, _: self.errors.append(e),
        }
        return Bot(**{**defaults, **options})

    async def _serve(self, request: httpx.Request) -> httpx.Response:
        path = request.url.raw_path.decode()
        if path == "/.well-known/jwks.json":
            self.jwks_fetches += 1
            return self.jwks_answer()
        check = await verify_request(
            headers=request.headers.multi_items(),
            body=request.content,
            target=request_target(request.method, path),
            resolve_key=lambda kid, bot: public_jwk_of(self.bot_key) if (kid, bot) == (self.bot_key["kid"], BOT_ID) else None,
        )
        self.calls.append((request, check))
        if isinstance(check, Refused):
            return httpx.Response(401, json={"error": check.error})
        if self.queued:
            answer = self.queued.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer
        path = path.removeprefix("/base")
        if path.endswith("/events"):
            return httpx.Response(202, json={"accepted": len(json.loads(request.content)["events"])})
        if path.endswith("/actions"):
            return httpx.Response(200, json=API["actionResponseAsk"])
        if path.endswith("/result"):
            return httpx.Response(200, json={"ok": True})
        if path.endswith("/token"):
            return httpx.Response(200, json=API["hireToken"])
        if path.endswith("/files"):
            return httpx.Response(201, json=API["fileUploaded"])
        if path.startswith("/bot/v1/files/"):
            return httpx.Response(200, content=b"\x00file", headers={"Content-Type": "image/png"})
        if path == "/bot/v1/me":
            return httpx.Response(200, json=API["me"])
        if path.startswith("/bot/v1/hires?") or path == "/bot/v1/hires":
            second = "cursor=next" in path
            hire = {**API["hire"], "id": "hire_second"} if second else API["hire"]
            return httpx.Response(200, json={"hires": [hire], "next_cursor": None if second else "next"})
        return httpx.Response(200, json=API["hire"])

    def event(
        self,
        kind: str,
        *,
        event_id: str | None = None,
        attempt: int = 1,
        hire: dict[str, Any] | None = None,
        signer: RequestSigner | None = None,
        target: str = bot_target(BOT_ID),
        timestamp: int | None = None,
        **patch: Any,
    ) -> tuple[bytes, dict[str, str]]:
        event = {**EVENTS.get(kind, EVENTS["message.created"]), "type": kind, "attempt": attempt, **patch}
        event["id"] = event_id or new_event_id()
        if hire is not None:
            event["hire"] = {**event["hire"], **hire}
        body = json.dumps(event).encode()
        return body, (signer or self.signer).sign(target=target, request_id=event["id"], body=body, timestamp=timestamp)

    async def send(
        self,
        bot: Bot,
        signed: tuple[bytes, dict[str, str]],
        *,
        method: str = "POST",
        gone: asyncio.Event | None = None,
        answer: Answer | None = None,
    ) -> Answer:
        """One request as an ASGI server makes it. ``gone`` is the client closing the connection."""
        body, headers = signed
        out = answer or Answer()
        sent = False

        async def receive() -> dict[str, Any]:
            nonlocal sent
            if not sent:
                sent = True
                return {"type": "http.request", "body": body, "more_body": False}
            await (gone or asyncio.Event()).wait()
            return {"type": "http.disconnect"}

        async def send(message: Any) -> None:
            if message["type"] == "http.response.start":
                out.status = message["status"]
                out.headers = {k.decode(): v.decode() for k, v in message["headers"]}
            else:
                out.body += message["body"]
                out.complete = not message.get("more_body", False)

        raw = [(k.lower().encode(), v.encode()) for k, v in headers.items()]
        await bot({"type": "http", "method": method, "path": "/", "headers": raw}, receive, send)
        return out
