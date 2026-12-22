"""The hello bot: repeats what the owner writes. BOT_KEY is the private JWK `kolta-bot keygen` printed."""

import json
import os

from kolta_sdk import Bot, EventContext, say, serve
from kolta_sdk.types import BotEvent, MessageCreatedData

bot = Bot(
    bot_id="hello",
    key=json.loads(os.environ["BOT_KEY"]),
    kolta_url=os.environ.get("KOLTA_URL", "http://127.0.0.1:4700"),
)


@bot.on_message
async def reply(ctx: EventContext[MessageCreatedData]) -> list[BotEvent]:
    return [say(f"You said: {ctx.data['message']['text']}")]


if __name__ == "__main__":
    serve(bot, port=int(os.environ.get("PORT", "4740")), path="/bot")
