// What a bot on an edge runtime does, bundled by edge.test.ts and run where
// code generation from strings is forbidden: Kolta signs a ping and a message,
// the bot answers both. Prints [[status, body], …].
import { botTarget, generateKeyPair, signRequest } from "@koltahq/contract/signature";
import { eventFixtures } from "@koltahq/contract/fixtures";
import { createBot, say } from "../src/index.js";

const kolta = await generateKeyPair();
const own = await generateKeyPair();
const bot = createBot({
  botId: "cally",
  key: own.privateJwk,
  kolta: { url: "http://kolta.invalid", jwks: { keys: [kolta.publicJwk] } },
  handlers: { onMessage: ({ data }) => [say(`Bạn viết: ${data.message.text}`)] },
});
const answers: Array<[number, string]> = [];
for (const event of [eventFixtures.ping, eventFixtures["message.created"]]) {
  const body = JSON.stringify(event);
  const headers = await signRequest({ privateJwk: kolta.privateJwk, kid: kolta.kid, target: botTarget("cally"), requestId: event.id, body });
  const response = await bot.fetch(new Request("http://bot.invalid/kolta", { method: "POST", headers, body }));
  answers.push([response.status, await response.text()]);
}
process.stdout.write(JSON.stringify(answers));
