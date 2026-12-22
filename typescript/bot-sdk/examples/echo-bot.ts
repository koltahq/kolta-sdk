// The echo bot; its Manifest is echo.manifest.json. BOT_KEY is the private JWK `kolta-bot keygen` printed; its public
// half is registered on the bot in Kolta. README.md says how to start it.
import { createBot, delta, done, report, say } from "@koltahq/bot-sdk";
import { serve } from "@koltahq/bot-sdk/node";

/** Messages each hire had repeated since its last scheduled run: what the daily report tells. In memory, for the example. */
const echoed = new Map<string, number>();

const bot = createBot({
  botId: "echo",
  key: JSON.parse(process.env.BOT_KEY ?? "{}"),
  kolta: { url: process.env.KOLTA_URL ?? "http://localhost:4700" },
  handlers: {
    // A generator streams: each yield reaches the owner as it happens.
    async *onMessage({ data, hire, kolta, signal }) {
      const text = data.message.text.trim();
      if (text === "card") {
        yield say("Một tấm thẻ:", { cards: [{ id: "hello", title: "Xin chào", body: "Bấm thử nút.", buttons: [{ id: "wave", label: "Vẫy tay", style: "primary" }] }] });
        return;
      }
      if (text === "act") {
        // Kolta decides from the owner's settings; an "ask" arrives later as action.resolved.
        const answer = await kolta.proposeAction({ idempotencyKey: data.message.id, action: "send_echo", params: { text } });
        yield say(`Kolta trả lời: ${answer.decision} (${answer.reason}).`);
        return;
      }
      echoed.set(hire.id, (echoed.get(hire.id) ?? 0) + 1);
      for (const word of text.split(/\s+/)) {
        // Stop closes the connection, which aborts the signal.
        if (signal.aborted) return;
        yield delta(`${word} `);
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      yield done({ finish_reason: "stop" });
    },
    onCardAction: ({ data }) => [say(`Bạn bấm "${data.button_id}".`)],
    async onActionResolved({ data, kolta }) {
      const { action } = data;
      // §7.3: an approved via-"bot" action is the bot's to run, then to report.
      if (action.status === "approved") await kolta.actionResult(action.id, { status: "done", summary: `Đã nhắc lại: ${String(action.params.text)}` });
      return [say(`Hành động ${action.action}: ${action.status}.`)];
    },
    // §8: a run with nothing to tell answers [] (200 without a report), which closes it at once as "nothing new".
    // A redelivery gets the answer the SDK kept, so the count is not lost or told twice.
    onScheduleDue({ data, hire }) {
      const count = echoed.get(hire.id) ?? 0;
      echoed.delete(hire.id);
      return count === 0 ? [] : [report({ title: "Báo cáo hằng ngày", summary: `Từ lần báo trước, mình đã nhắc lại ${count} tin nhắn.`, run_id: data.run_id })];
    },
  },
});

serve(bot, { port: Number(process.env.PORT ?? 4730), path: "/echo" });
