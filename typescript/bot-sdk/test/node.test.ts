import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { eventFixtures } from "@koltahq/contract/fixtures";
import { createBot, delta, done, say } from "../src/index.js";
import { serve } from "../src/node.js";
import { BOT_ID, FakeClock, fakeKolta, KOLTA_URL, readBlocks, until } from "./fake-kolta.js";

const created = eventFixtures["message.created"];
const withText = (text: string) => ({ data: { ...created.data, message: { ...created.data.message, text } } });

let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
});

it("serves a bot over a real socket: a stream, a JSON answer, 404 off its path, and a disconnect mid-stream that aborts the handler", async () => {
  // Real time for the bot; the fake clock only stamps the events Kolta signs.
  const kolta = await fakeKolta(new FakeClock());
  let sawAbort = false;
  let cleanedUp = false;
  const bot = createBot({
    botId: BOT_ID,
    key: kolta.botKey.privateJwk,
    kolta: { url: KOLTA_URL, jwks: kolta.jwks, fetch: kolta.fetch },
    handlers: {
      async *onMessage({ data, signal }) {
        try {
          yield delta(data.message.text);
          if (data.message.text === "hang") {
            await new Promise((resolve) => signal.addEventListener("abort", resolve));
            sawAbort = signal.aborted;
            return;
          }
          yield done();
        } finally {
          cleanedUp = true;
        }
      },
      onCardAction: ({ data }) => [say(`pressed ${data.button_id}`)],
    },
  });
  const server = serve(bot, { port: 0, host: "127.0.0.1", path: "/kolta" });
  stop = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/kolta`;
  const post = async (type: "message.created" | "card.action", patch: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const event = await kolta.event(type, { patch });
    return fetch(url, { method: "POST", headers: event.headers, body: event.body, ...(signal && { signal }) });
  };

  const streamed = await post("message.created", withText("xin chào"));
  expect(streamed.status).toBe(200);
  expect(streamed.headers.get("Content-Type")).toBe("text/event-stream");
  expect(await readBlocks(streamed)).toEqual(['data: {"type":"message.delta","delta":"xin chào"}', 'data: {"type":"message.complete"}']);

  const answered = await post("card.action");
  expect(await answered.json()).toEqual({ events: [say("pressed book")] });

  expect((await fetch(`${url}/other`, { method: "POST" })).status).toBe(404);

  cleanedUp = false;
  const connection = new AbortController();
  const hanging = await post("message.created", withText("hang"), connection.signal);
  if (!hanging.body) throw new Error("no body");
  const reader = hanging.body.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: {"type":"message.delta","delta":"hang"}\n\n');
  connection.abort();
  await until(() => cleanedUp);
  expect(sawAbort).toBe(true);
});
