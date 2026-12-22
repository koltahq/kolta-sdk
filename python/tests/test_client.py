import json

import httpx
import pytest
from kit import API, HIRE_ID, FakeKolta, run

from kolta_sdk import InvalidBodyError, KoltaApiError, KoltaClient, Verified, say
from kolta_sdk import client as client_module


@pytest.fixture
def slept(monkeypatch):
    waits = []

    async def sleep(seconds):
        waits.append(seconds)

    monkeypatch.setattr(client_module.asyncio, "sleep", sleep)
    return waits


def make(kolta, url="http://kolta.test"):
    return KoltaClient(bot_id="cally", key=kolta.bot_key, url=url, http=kolta.http)


def test_signs_and_reads_every_call():
    async def check():
        kolta = FakeKolta()
        client = make(kolta)
        hire = client.for_hire(HIRE_ID)
        assert await hire.post_events([say("a"), {**say("b"), "id": "mine"}]) == {"accepted": 2}
        sent = json.loads(kolta.calls[0][0].content)["events"]
        assert sent[0]["id"] and sent[1]["id"] == "mine"
        answer = await hire.propose_action(idempotency_key="k", action="send_invite", params={"to": "Ân"}, note="n")
        assert answer["decision"] == "ask"
        assert await hire.action_result("act_1", "done", "ok") == {"ok": True}
        assert await hire.get_hire() == API["hire"]
        assert await hire.hire_token() == API["hireToken"]
        assert await hire.upload_file(name="báo cáo.png", mime="image/png", body=b"\x00") == API["fileUploaded"]
        assert kolta.calls[-1][0].headers["Kolta-File-Name"] == "b%C3%A1o%20c%C3%A1o.png"
        file = await hire.download_file("file_1")
        assert (file.content, file.headers["Content-Type"]) == (b"\x00file", "image/png")
        assert await client.me() == API["me"]
        assert [h["id"] async for h in client.all_hires(status="active")] == [HIRE_ID, "hire_second"]
        assert kolta.calls[-1][0].url.query == b"status=active&cursor=next"
        # An id is one path segment, whatever is in it.
        await client.get_hire("a/b c?d")
        assert kolta.calls[-1][0].url.raw_path == b"/bot/v1/hires/a%2Fb%20c%3Fd"
        assert all(isinstance(c, Verified) for _, c in kolta.calls)

    run(check)


def test_signs_the_path_as_sent_when_the_url_has_one():
    async def check():
        kolta = FakeKolta()
        await make(kolta, "http://kolta.test/base/").me()
        assert kolta.calls[0][0].url.path == "/base/bot/v1/me"

    run(check)


def test_retries_with_the_same_event_ids_and_fresh_request_ids(slept):
    async def check():
        kolta = FakeKolta()
        kolta.queued = [httpx.Response(500), httpx.ConnectError("down")]
        await make(kolta).post_events(HIRE_ID, [say("a")])
        assert len({c.content for c, _ in kolta.calls}) == 1
        assert len({c.headers["Kolta-Request-Id"] for c, _ in kolta.calls}) == 3
        assert 0.125 <= slept[0] <= 0.25 <= slept[1] <= 0.5

    run(check)


def test_does_not_retry_a_422(slept):
    async def check():
        kolta = FakeKolta()
        kolta.queued = [httpx.Response(422, json=API["error"])]
        with pytest.raises(KoltaApiError, match="title is required") as caught:
            await make(kolta).post_events(HIRE_ID, [say("a")])
        assert (caught.value.status, caught.value.code, caught.value.at) == (422, "invalid_body", "/events/0/cards/1/title")
        assert len(kolta.calls) == 1

    run(check)


def test_retry_after(slept):
    async def check():
        kolta = FakeKolta()
        kolta.queued = [httpx.Response(429, headers={"Retry-After": "7"})]
        await make(kolta).me()
        assert slept == [7.0]
        kolta.queued = [httpx.Response(429, headers={"Retry-After": "61"})]
        with pytest.raises(KoltaApiError) as caught:
            await make(kolta).me()
        assert (caught.value.code, caught.value.retry_after_s) == ("http_429", 61.0)
        assert slept == [7.0]

    run(check)


def test_stops_after_four_attempts_and_never_repeats_an_upload(slept):
    async def check():
        kolta = FakeKolta()
        kolta.queued = [httpx.Response(503) for _ in range(5)]
        with pytest.raises(KoltaApiError):
            await make(kolta).me()
        assert len(kolta.calls) == 4
        with pytest.raises(KoltaApiError):
            await make(kolta).upload_file(HIRE_ID, name="a", mime="text/plain", body=b"")
        assert len(kolta.calls) == 5

    run(check)


def test_an_answer_that_is_not_v1():
    async def check():
        kolta = FakeKolta()
        for answer in (httpx.Response(200, text="<html>"), httpx.Response(200, json={}), httpx.Response(200, content=b"\xff")):
            kolta.queued = [answer]
            with pytest.raises(KoltaApiError) as caught:
                await make(kolta).me()
            assert caught.value.code == "bad_response"

    run(check)


def test_refuses_an_invalid_event_before_sending(monkeypatch):
    async def check():
        kolta = FakeKolta()
        with pytest.raises(InvalidBodyError, match="/events/0/text"):
            await make(kolta).post_events(HIRE_ID, [{"type": "progress"}])
        assert kolta.calls == []
        monkeypatch.setenv("KOLTA_ENV", "production")
        await make(kolta).post_events(HIRE_ID, [{"type": "progress"}])
        assert len(kolta.calls) == 1

    run(check)
