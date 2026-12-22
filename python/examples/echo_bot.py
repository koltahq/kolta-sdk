"""The echo bot: streams a message back word by word, shows a card on "card", proposes an action on "act", and reports
once a day how much it repeated. Its Manifest is typescript/bot-sdk/examples/echo.manifest.json."""

import asyncio
import json
import os
from collections import Counter
from collections.abc import AsyncIterator

from kolta_sdk import Bot, EventContext, delta, done, report, say, serve
from kolta_sdk.types import ActionResolvedData, BotEvent, CardActionData, MessageCreatedData, ScheduleDueData

bot = Bot(
    bot_id="echo",
    key=json.loads(os.environ["BOT_KEY"]),
    kolta_url=os.environ.get("KOLTA_URL", "http://127.0.0.1:4700"),
)
# Messages each hire had repeated since its last scheduled run. In memory, for the example.
echoed: Counter[str] = Counter()


@bot.on_message
async def message(ctx: EventContext[MessageCreatedData]) -> AsyncIterator[BotEvent]:
    """A generator streams: each yield reaches the owner as it happens. Stop cancels it at what it awaits."""
    text = ctx.data["message"]["text"].strip()
    if text == "card":
        yield say(
            "A card:",
            cards=[{"id": "hello", "title": "Hello", "body": "Try the button.", "buttons": [{"id": "wave", "label": "Wave"}]}],
        )
        return
    if text == "act":
        # Kolta decides from the owner's settings; an "ask" arrives later as action.resolved.
        answer = await ctx.kolta.propose_action(idempotency_key=ctx.data["message"]["id"], action="send_echo", params={"text": text})
        yield say(f"Kolta answered: {answer['decision']} ({answer['reason']}).")
        return
    echoed[ctx.hire["id"]] += 1
    for word in text.split():
        yield delta(f"{word} ")
        await asyncio.sleep(0.15)
    yield done(finish_reason="stop")


@bot.on_card_action
def card(ctx: EventContext[CardActionData]) -> list[BotEvent]:
    return [say(f'You pressed "{ctx.data["button_id"]}".')]


@bot.on_action_resolved
async def resolved(ctx: EventContext[ActionResolvedData]) -> list[BotEvent]:
    action = ctx.data["action"]
    # An approved via-"bot" action is the bot's to run, then to report.
    if action["status"] == "approved":
        await ctx.kolta.action_result(action["id"], "done", f"Repeated: {action['params']['text']}")
    return [say(f"Action {action['action']}: {action['status']}.")]


@bot.on_schedule_due
def due(ctx: EventContext[ScheduleDueData]) -> list[BotEvent]:
    """A run with nothing to tell answers [], which closes it at once as "nothing new"."""
    count = echoed.pop(ctx.hire["id"], 0)
    return [report("Daily report", f"I repeated {count} messages.", run_id=ctx.data["run_id"])] if count else []


if __name__ == "__main__":
    serve(bot, port=int(os.environ.get("PORT", "4730")), path="/echo")
