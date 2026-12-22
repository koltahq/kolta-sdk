# kolta-sdk for Python

Build a bot service for Kolta: it checks Kolta's signature on every event, runs your handler at most once per event, answers as
JSON or as a stream, and signs your calls to the Bot API. The protocol is
[kolta.bot/v1](https://github.com/koltahq/kolta-sdk/blob/main/protocol/v1.md).

```sh
pip install "kolta-sdk[serve]"
kolta-bot keygen   # line 2: the private key, for the bot; line 4: the public one, to register in Kolta
```

`[serve]` adds uvicorn, for `serve()`. Leave it out when the bot runs inside an ASGI server of your own.

```python
import json
import os

from kolta_sdk import Bot, delta, done, say, serve

bot = Bot(bot_id="hello", key=json.loads(os.environ["BOT_KEY"]), kolta_url=os.environ["KOLTA_URL"])


@bot.on_message
async def reply(ctx):
    text = ctx.data["message"]["text"]
    if text == "hi":
        yield say("Hello!")
        return
    for word in text.split():
        yield delta(word + " ")
    yield done()


serve(bot, port=4740, path="/bot")
```

More examples: [examples](https://github.com/koltahq/kolta-sdk/tree/main/python/examples).

## Handlers

A handler is a function, an async function or, to stream, an async generator. It gets one `ctx`: `event`, `hire`, `data`, `token`
(for the MCP Gateway), `kolta` (the Bot API for this hire) and `stopped`. Events and answers are plain dicts, typed in
`kolta_sdk.types`. A plain function runs on the event loop: do blocking work in `asyncio.to_thread`.

| Decorator | Event | Answer |
| --- | --- | --- |
| `on_message` | the owner wrote | a turn |
| `on_card_action` | a button of a card | a turn |
| `on_action_resolved` | an action was decided or done | a turn |
| `on_schedule_due` | a scheduled run | a turn; `[]` closes the run as "nothing new" |
| `on_hire_sync` | the hire changed | nothing |
| `on_view_query`, `on_view_action` | a data view | the view's answer, or `None` for a view the bot does not serve (404) |

A turn is `None` (nothing now), a list of events, or a stream of them. `say`, `delta`, `done`, `progress`, `fail`, `report`,
`stats`, `attention` and `clear_attention` make the events.

- **A status instead of an answer:** `raise StatusError(409, "unknown_hire")` or `StatusError(429, "busy", retry_after_s=30)`.
  Not from a generator: its 200 is already out. Any other exception is a 500, which Kolta retries.
- **Stop.** When the owner presses Stop, Kolta closes the connection. A stream is cancelled at what it awaits, and its `finally`
  blocks run. A handler that returns its answer runs on, with `ctx.stopped` set; `ctx.raise_if_stopped()` ends it.
- **Redelivery.** An event that comes again gets the answer already given, or waits for the run still going. A run that failed or
  was cut keeps nothing. This memory lives in the process, for 15 minutes; a bot on several instances passes `seen` and
  `hire_seq` backed by shared storage (`SeenStore`, `HireSeqStore`).
- **Mistakes.** What the bot sends is checked against the protocol's schemas first, and the error names the field
  (`InvalidBodyError`). `KOLTA_ENV=production` turns that off.
- **Errors** are logged to the logger `kolta_sdk`, or go to `on_error(error, event)`.

## The Bot API

`bot.kolta`, or `KoltaClient(bot_id=…, key=…, url=…)` alone; `ctx.kolta` is the same for one hire.

```python
await kolta.post_events(hire_id, [progress("Reading your calendar")])
answer = await kolta.propose_action(hire_id, idempotency_key="invite-an-123", action="send_invite", params={"to": "an@example.com"})
await kolta.action_result(action_id, "done", "Invitation sent.")
hire = await kolta.get_hire(hire_id)
hires = [h async for h in kolta.all_hires(status="active")]
token = await kolta.hire_token(hire_id)
file = await kolta.upload_file(hire_id, name="report.pdf", mime="application/pdf", body=data)
```

Calls are tried at most 4 times, on a network error, 429 and 5xx; an upload only once. A refusal is a `KoltaApiError` with
`status`, `code` and `at`.

## In your own server

`Bot` is an ASGI application: `uvicorn my_bot:bot`, or `app.mount("/bot", bot)` in Starlette or FastAPI. It must get the body
as sent and the `Kolta-*` headers untouched, and a proxy in front must not buffer the answer.
