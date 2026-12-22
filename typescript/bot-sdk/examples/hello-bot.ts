// The hello bot: repeats what the owner writes. BOT_KEY is the private JWK `kolta-bot keygen` printed.
import { createBot, say } from "@koltahq/bot-sdk";
import { serve } from "@koltahq/bot-sdk/node";

const bot = createBot({
  botId: "hello",
  key: JSON.parse(process.env.BOT_KEY ?? "{}"),
  kolta: { url: process.env.KOLTA_URL ?? "http://127.0.0.1:4700" },
  handlers: {
    onMessage: ({ data }) => [say(`You said: ${data.message.text}`)],
  },
});

serve(bot, { port: Number(process.env.PORT ?? 4740), path: "/bot" });
