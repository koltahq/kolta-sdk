import asyncio
import json
import socket
import threading
import time

import httpx
import pytest
from kit import API, KOLTA_URL, Answer, FakeKolta, new_event_id, run

from kolta_sdk import MemorySeenStore, RecordedAnswer, RequestSigner, SeenRecord, StatusError, delta, done, generate_key_pair, say
from kolta_sdk import bot as bot_module


def echo(ctx):
    return [say(ctx.data["message"]["text"])]


# ---------- the signature checks of section 4 ----------


def test_signature_checks():
    async def check():
        kolta = FakeKolta()
        bot = kolta.bot()
        assert (await kolta.send(bot, kolta.event("ping"))).status == 204
        body, headers = kolta.event("ping")
        stranger = RequestSigner(generate_key_pair())
        impostor = RequestSigner({**generate_key_pair(), "kid": kolta.key["kid"]})
        for signed, error in (
            (kolta.event("ping", signer=impostor), "bad_signature"),
            ((body + b" ", headers), "bad_signature"),
            (kolta.event("ping", target="bot:other"), "bad_signature"),
            ((body, {}), "bad_signature"),
            (kolta.event("ping", timestamp=int(time.time()) - 400), "stale"),
            (kolta.event("ping", signer=stranger), "unknown_key"),
        ):
            answer = await kolta.send(bot, signed)
            assert (answer.status, answer.json()) == (401, {"error": error})
        assert (await kolta.send(bot, (body, headers))).status == 204
        assert (await kolta.send(bot, (body, headers))).json() == {"error": "replayed"}

    run(check)


def test_method_size_and_body():
    async def check():
        kolta = FakeKolta()
        bot = kolta.bot()
        answer = await kolta.send(bot, kolta.event("ping"), method="GET")
        assert (answer.status, answer.headers["allow"]) == (405, "POST")
        assert (await kolta.send(bot, (b"x" * (1024 * 1024 + 1), {}))).status == 413
        for body in (b"not json", b"\xff", b"[]", b'{"id":"other","attempt":1}', b'{"id":"evt_1","attempt":true}', b"[" * 200_000):
            signed = body, kolta.signer.sign(target="bot:cally", request_id="evt_1", body=body)
            answer = await kolta.send(bot, signed)
            assert (answer.status, answer.json()["error"]) == (400, "bad_event")

    run(check)


# ---------- answers (section 5.2) ----------


def test_json_answers():
    async def check():
        kolta = FakeKolta()
        bot = kolta.bot()
        assert (await kolta.send(bot, kolta.event("message.created"))).status == 204
        bot.on_message(echo)
        answer = await kolta.send(bot, kolta.event("message.created"))
        assert answer.status == 200
        assert answer.json()["events"][0]["type"] == "message.complete"

        @bot.on_schedule_due
        async def quiet(ctx):
            return []

        assert (await kolta.send(bot, kolta.event("schedule.due"))).json() == {"events": []}

        @bot.on_card_action
        async def nothing(ctx):
            await ctx.kolta.post_events([say("later")])

        assert (await kolta.send(bot, kolta.event("card.action"))).status == 204
        assert len(kolta.calls) == 1
        assert (await kolta.send(bot, kolta.event("later.event"))).status == 204
        assert (await kolta.send(bot, kolta.event("message.created", data={}))).status == 400
        assert kolta.errors == []

    run(check)


def test_views():
    async def check():
        kolta = FakeKolta()
        bot = kolta.bot()
        answer = await kolta.send(bot, kolta.event("view.query"))
        assert (answer.status, answer.json()) == (404, {"error": "unknown_view"})
        assert len(kolta.errors) == 1
        bot.on_view_query(lambda ctx: API["viewQueryAnswer"])
        bot.on_view_action(lambda ctx: None)
        assert (await kolta.send(bot, kolta.event("view.query"))).json() == API["viewQueryAnswer"]
        assert (await kolta.send(bot, kolta.event("view.action"))).status == 404
        assert len(kolta.errors) == 1

    run(check)


def test_status_error_keeps_nothing():
    async def check():
        kolta = FakeKolta()
        bot = kolta.bot()
        raised = [StatusError(429, "busy", retry_after_s=3), StatusError(409, "unknown_hire", message="who?")]

        @bot.on_message
        async def handler(ctx):
            if raised:
                raise raised.pop(0)
            return echo(ctx)

        one = new_event_id()
        first = await kolta.send(bot, kolta.event("message.created", event_id=one))
        assert (first.status, first.headers["retry-after"], first.json()) == (429, "3", {"error": "busy"})
        second = await kolta.send(bot, kolta.event("message.created", event_id=one, attempt=2))
        assert (second.status, second.json()) == (409, {"error": "unknown_hire", "message": "who?"})
        assert (await kolta.send(bot, kolta.event("message.created", event_id=one, attempt=3))).status == 200
        assert kolta.errors == []
        for status in (200, 401, 600):
            with pytest.raises(ValueError):
                StatusError(status, "x")

    run(check)


def test_a_failure_is_a_500_and_a_redelivery_runs_again():
    async def check():
        kolta = FakeKolta()
        bot = kolta.bot()
        answers = [RuntimeError("boom"), "text", [{"type": "progress"}], [say("ok")]]

        @bot.on_message
        def handler(ctx):
            answer = answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer

        one = new_event_id()
        for attempt in (1, 2, 3):
            answer = await kolta.send(bot, kolta.event("message.created", event_id=one, attempt=attempt))
            assert (answer.status, answer.json()) == (500, {"error": "internal"})
        assert "/events/0/text" in str(kolta.errors[2])
        assert (await kolta.send(bot, kolta.event("message.created", event_id=one, attempt=4))).status == 200

    run(check)


# ---------- streams ----------


def test_stream_with_keepalive(monkeypatch):
    monkeypatch.setattr(bot_module, "_KEEPALIVE_S", 0.02)

    async def check():
        kolta = FakeKolta()
        bot = kolta.bot()

        @bot.on_message
        async def handler(ctx):
            yield delta("a")
            await asyncio.sleep(0.07)
            yield delta("b")
            yield done()

        one = new_event_id()
        answer = await kolta.send(bot, kolta.event("message.created", event_id=one))
        assert answer.headers == {"content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no"}
        assert answer.streamed == [delta("a"), delta("b"), done()]
        assert b"\n\n: keepalive\n\n" in answer.body
        assert answer.complete
        again = await kolta.send(bot, kolta.event("message.created", event_id=one, attempt=2))
        assert again.headers["content-type"] == "application/json"
        assert again.json() == {"events": [delta("a"), delta("b"), done()]}

    run(check)


def test_disconnect_closes_the_generator_and_keeps_nothing():
    async def check():
        kolta = FakeKolta()
        bot = kolta.bot()
        closed = []

        @bot.on_message
        async def handler(ctx):
            try:
                yield delta("a")
                await asyncio.sleep(60)
            finally:
                closed.append(ctx.stopped.is_set())

        gone, answer, one = asyncio.Event(), Answer(), new_event_id()
        request = asyncio.create_task(kolta.send(bot, kolta.event("message.created", event_id=one), gone=gone, answer=answer))
        await until_streamed(answer, 1)
        gone.set()
        await request
        assert closed == [True]
        assert not answer.complete
        assert kolta.errors == []

        @bot.on_message
        async def quick(ctx):
            yield done(text="again")

        again = await kolta.send(bot, kolta.event("message.created", event_id=one, attempt=2))
        assert again.streamed == [done(text="again")]

    run(check)


async def until_streamed(answer, count):
    async with asyncio.timeout(5):
        while len(answer.streamed) < count:
            await asyncio.sleep(0)


def test_a_stream_that_fails_is_cut():
    async def check():
        kolta = FakeKolta()
        bot = kolta.bot()

        @bot.on_message
        async def raises(ctx):
            yield delta("a")
            raise RuntimeError("boom")

        answer = await kolta.send(bot, kolta.event("message.created"))
        assert (answer.streamed, answer.complete, str(kolta.errors[0])) == ([delta("a")], False, "boom")

        @bot.on_message
        async def invalid(ctx):
            yield delta("a")
            yield {"type": "progress"}

        answer = await kolta.send(bot, kolta.event("message.created"))
        assert (answer.streamed, answer.complete) == ([delta("a")], False)
        assert "streamed event 1" in str(kolta.errors[1])
        assert len(kolta.errors) == 2

    run(check)


def test_a_timeout_may_span_yields():
    """The whole generator runs in one task, or asyncio.timeout would refuse to leave."""

    async def check():
        kolta = FakeKolta()
        bot = kolta.bot()

        @bot.on_message
        async def handler(ctx):
            async with asyncio.timeout(5):
                yield delta("a")
                await asyncio.sleep(0)
                yield done()

        assert (await kolta.send(bot, kolta.event("message.created"))).complete
        assert kolta.errors == []

    run(check)


# ---------- redelivery (section 5.3) ----------


def test_redelivery_gets_the_kept_answer():
    async def check():
        kolta = FakeKolta()
        bot = kolta.bot()
        runs = []

        @bot.on_message
        def handler(ctx):
            runs.append(ctx.event["attempt"])
            return echo(ctx)

        one = new_event_id()
        first = await kolta.send(bot, kolta.event("message.created", event_id=one))
        second = await kolta.send(bot, kolta.event("message.created", event_id=one, attempt=2))
        assert (second.status, second.body, runs) == (200, first.body, [1])
        assert (await kolta.send(bot, kolta.event("message.created", event_id=one, attempt=2))).json() == {"error": "replayed"}

    run(check)


def test_redelivery_waits_for_the_run_and_its_cut_connection_loses_no_work():
    async def check():
        kolta = FakeKolta()
        bot = kolta.bot()
        go, started, runs, stops = asyncio.Event(), asyncio.Event(), [], []

        @bot.on_message
        async def handler(ctx):
            runs.append(1)
            started.set()
            await go.wait()
            stops.append(ctx.stopped.is_set())
            return echo(ctx)

        one, gone = new_event_id(), asyncio.Event()
        first = asyncio.create_task(kolta.send(bot, kolta.event("message.created", event_id=one), gone=gone))
        await started.wait()
        second = asyncio.create_task(kolta.send(bot, kolta.event("message.created", event_id=one, attempt=2)))
        gone.set()
        await asyncio.sleep(0.01)
        assert not second.done()
        assert (await kolta.send(bot, kolta.event("message.created", event_id=one, attempt=2))).json() == {"error": "replayed"}
        go.set()
        assert (await second).status == 200
        await first
        assert (runs, stops) == ([1], [True])

    run(check)


def test_a_run_that_ends_while_a_slow_store_reads_is_not_repeated():
    async def check():
        read, runs = asyncio.Event(), []

        class Slow(MemorySeenStore):
            async def get(self, event_id):
                record = await super().get(event_id)
                if record is not None:
                    await read.wait()
                return record

        kolta = FakeKolta()
        bot = kolta.bot(seen=Slow())
        go, started = asyncio.Event(), asyncio.Event()

        @bot.on_message
        async def handler(ctx):
            runs.append(1)
            started.set()
            await go.wait()
            return echo(ctx)

        one = new_event_id()
        first = asyncio.create_task(kolta.send(bot, kolta.event("message.created", event_id=one)))
        await started.wait()
        second = asyncio.create_task(kolta.send(bot, kolta.event("message.created", event_id=one, attempt=2)))
        await asyncio.sleep(0.02)
        go.set()
        await first
        read.set()
        assert (await second).status == 200
        assert runs == [1]

    run(check)


def test_a_server_that_cancels_the_request_does_not_cancel_the_handler():
    async def check():
        kolta = FakeKolta()
        bot = kolta.bot()
        go, started, runs = asyncio.Event(), asyncio.Event(), []

        @bot.on_message
        async def handler(ctx):
            runs.append(1)
            started.set()
            await go.wait()
            return echo(ctx)

        one = new_event_id()
        first = asyncio.create_task(kolta.send(bot, kolta.event("message.created", event_id=one)))
        await started.wait()
        first.cancel()
        await asyncio.gather(first, return_exceptions=True)
        go.set()
        assert (await kolta.send(bot, kolta.event("message.created", event_id=one, attempt=2))).status == 200
        assert runs == [1]

    run(check)


def test_a_handler_that_stops_keeps_nothing():
    async def check():
        kolta = FakeKolta()
        bot = kolta.bot()
        runs, gone = [], asyncio.Event()

        @bot.on_message
        async def handler(ctx):
            runs.append(1)
            if len(runs) == 1:
                gone.set()
                await ctx.stopped.wait()
            ctx.raise_if_stopped()
            return echo(ctx)

        one = new_event_id()
        await kolta.send(bot, kolta.event("message.created", event_id=one), gone=gone)
        assert (await kolta.send(bot, kolta.event("message.created", event_id=one, attempt=2))).status == 200
        assert (len(runs), kolta.errors) == (2, [])

    run(check)


def test_hire_sync_drops_what_is_older():
    async def check():
        kolta = FakeKolta()
        bot = kolta.bot()
        seen = []
        bot.on_hire_sync(lambda ctx: seen.append(ctx.hire["seq"]))
        for seq in (5, 4, 5, 6):
            assert (await kolta.send(bot, kolta.event("hire.sync", hire={"seq": seq}))).status == 204
        assert seen == [5, 5, 6]

    run(check)


def test_hire_sync_runs_in_order_and_skips_the_overtaken():
    async def check():
        kolta = FakeKolta()
        bot = kolta.bot()
        go, started, running, seen = asyncio.Event(), asyncio.Event(), [], []

        @bot.on_hire_sync
        async def handler(ctx):
            assert running == []
            running.append(1)
            started.set()
            await go.wait()
            running.clear()
            seen.append(ctx.hire["seq"])

        first = asyncio.create_task(kolta.send(bot, kolta.event("hire.sync", hire={"seq": 1})))
        await started.wait()
        rest = [asyncio.create_task(kolta.send(bot, kolta.event("hire.sync", hire={"seq": seq}))) for seq in (2, 3)]
        await asyncio.sleep(0.01)
        go.set()
        assert {a.status for a in await asyncio.gather(first, *rest)} == {204}
        assert (seen, kolta.errors, bot._syncs) == ([1, 3], [], {})

    run(check)


def test_memory_seen_store_is_bounded(monkeypatch):
    async def check():
        now = [0.0]
        monkeypatch.setattr(bot_module.time, "monotonic", lambda: now[0])
        store = MemorySeenStore(max_entries=2, max_bytes=10)
        for name in "abc":
            await store.set(name, SeenRecord(1))
        assert [await store.get(n) is not None for n in "abc"] == [False, True, True]
        await store.set("d", SeenRecord(1, RecordedAnswer(200, b"x" * 11)))
        assert [await store.get(n) is not None for n in "bcd"] == [False, False, True]
        now[0] = 901.0
        assert await store.get("d") is None
        assert store._bytes == 0

    asyncio.run(check())


def test_a_store_that_fails_is_a_503():
    async def check():
        class Broken:
            async def get(self, event_id):
                raise OSError("down")

        kolta = FakeKolta()
        assert (await kolta.send(kolta.bot(seen=Broken()), kolta.event("ping"))).status == 503

    run(check)


# ---------- Kolta's keys ----------


def test_keys_are_fetched_once_and_again_on_an_unknown_kid_once_a_minute(monkeypatch):
    async def check():
        now = [1000.0]
        monkeypatch.setattr(bot_module.time, "monotonic", lambda: now[0])
        kolta = FakeKolta()
        bot = kolta.bot()
        await asyncio.gather(*(kolta.send(bot, kolta.event("ping")) for _ in range(3)))
        assert kolta.jwks_fetches == 1
        stranger = RequestSigner(generate_key_pair())
        for at, fetches in ((1059.0, 1), (1060.0, 2), (1061.0, 2)):
            now[0] = at
            assert (await kolta.send(bot, kolta.event("ping", signer=stranger))).json() == {"error": "unknown_key"}
            assert kolta.jwks_fetches == fetches

    run(check)


def test_keys_that_cannot_be_read_are_a_503_until_they_can(monkeypatch):
    async def check():
        now = [1000.0]
        monkeypatch.setattr(bot_module.time, "monotonic", lambda: now[0])
        kolta = FakeKolta()
        good, kolta.jwks_answer = kolta.jwks_answer, lambda: httpx.Response(502)
        bot = kolta.bot()
        one = new_event_id()
        assert (await kolta.send(bot, kolta.event("ping", event_id=one))).status == 503
        kolta.jwks_answer = good
        assert (await kolta.send(bot, kolta.event("ping", event_id=one))).status == 503
        assert kolta.jwks_fetches == 1
        now[0] += 5
        assert (await kolta.send(bot, kolta.event("ping", event_id=one))).status == 204

    run(check)


def test_the_bots_key_must_be_private():
    kolta = FakeKolta()
    with pytest.raises(ValueError, match="private"):
        kolta.bot(key={k: v for k, v in kolta.bot_key.items() if k != "priv"})


# ---------- over a real socket ----------


def test_serves_over_a_socket():
    import uvicorn

    kolta = FakeKolta()
    from kolta_sdk import public_jwk_of

    bot = kolta.bot(http=None, jwks={"keys": [public_jwk_of(kolta.key)]})
    closed = threading.Event()

    @bot.on_message
    async def handler(ctx):
        try:
            yield delta("a")
            await asyncio.sleep(60)
        finally:
            closed.set()

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        server = uvicorn.Server(uvicorn.Config(bot, log_level="warning"))
        thread = threading.Thread(target=server.run, args=([sock],))
        thread.start()
        try:
            url = f"http://127.0.0.1:{sock.getsockname()[1]}/"
            with httpx.Client(trust_env=False, timeout=10) as http:
                body, headers = kolta.event("ping")
                for _ in range(100):
                    if server.started:
                        break
                    time.sleep(0.05)
                assert http.post(url, content=body, headers=headers).status_code == 204
                body, headers = kolta.event("message.created")
                with http.stream("POST", url, content=body, headers=headers) as response:
                    line = next(response.iter_lines())
                    assert json.loads(line[6:]) == delta("a")
            assert closed.wait(5)
        finally:
            server.should_exit = True
            thread.join(10)
    assert KOLTA_URL not in str(kolta.errors)
    assert kolta.errors == []
