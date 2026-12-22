# @koltahq/conformance

Tests a bot service against `kolta.bot/v1`
([the protocol](https://github.com/koltahq/kolta-sdk/blob/main/protocol/v1.md), section 11). Run it before you submit a
Manifest. The bot may be written in any language, with an SDK or without; the kit itself needs Node 24.7 or later.

The kit **stands in for Kolta**:

- it makes an ML-DSA-65 key and serves its JWKS at `<kit>/.well-known/jwks.json`;
- it runs a Bot API (`<kit>/bot/v1/...`) that answers in the shape Kolta answers (sections 6 and 7), and records every call;
- it sends signed events to the bot's URL, right ones and wrong ones: a bad signature, an old one, an unknown key, one signed
  for another bot, a changed body, a replay, an unknown event type.

Your bot runs as it really does. Only its Kolta URL points at the kit.

## Test a bot on your machine

1. Make the bot's key with an SDK's `kolta-bot keygen` and keep the public half in a file:

   ```sh
   kolta-bot keygen > bot.key.txt
   sed -n 4p bot.key.txt > bot.jwk.json
   # line 2 of bot.key.txt: the private JWK, for the bot (BOT_KEY)
   # line 4: the public JWK, now in bot.jwk.json
   ```

2. Run the kit. It prints the address the bot must use as its Kolta URL, then waits:

   ```sh
   npx @koltahq/conformance --lang en --manifest manifest.json --bot-jwk bot.jwk.json --bot-url http://127.0.0.1:4730/echo
   ```

3. Start the bot with that Kolta URL and press a key. The kit runs its checks and prints a report.

To run it unattended, in CI say, give the kit a fixed port, so the bot knows its Kolta URL beforehand, and an address that shows
when the bot is ready:

```sh
BOT_KEY="$(sed -n 2p bot.key.txt)" KOLTA_URL=http://127.0.0.1:47100 PORT=4730 node echo-bot.ts &
npx @koltahq/conformance --lang en --listen 47100 --manifest echo.manifest.json --bot-jwk bot.jwk.json \
  --bot-url http://127.0.0.1:4730/echo --ready-url http://127.0.0.1:4730/echo --say card --say act --json report.json
```

The bot's own URL will do for `--ready-url`: it answers a `GET` with `405`, and any status below 500 means ready.

| Option | Meaning |
| --- | --- |
| `--bot-url <url>` | where the bot receives events (required) |
| `--manifest <file>` | the Manifest you will submit (required) |
| `--bot-jwk <file>` | the bot's **public** JWK, as registered in Kolta (required). A file with `priv` is taken too, with a warning; only the public half is used |
| `--listen <port \| host:port>` | where the kit listens; by default `127.0.0.1` and any free port. A bot in Docker on Linux needs `0.0.0.0:<port>` |
| `--public-url <url>` | how the bot reaches the kit, when that is not `http://127.0.0.1:<port>` (Docker, a tunnel) |
| `--answers <file>` | answers to the Manifest's setup questions, `{ "<question id>": <answer> }`, in place of the kit's own (the default, or a sample value). For a bot that needs real settings, such as an API key |
| `--say <text>` | also sends a `message.created` with this text, before `card.action` and `actions.ids` look for cards and actions. Repeatable |
| `--ready-url <url>` | waits until this URL answers below 500 (120 s at most) instead of waiting for a key |
| `--only <ids>` / `--skip <ids>` | runs only these checks, or leaves them out. Repeatable, or separated by commas |
| `--json <file>` | writes the whole report as JSON |
| `--timeout-ms <ms>` | how long each check waits for an answer; 30000 by default |
| `--lang vi \| en` | the report's language; `vi` by default |

Exit code: `0` no required check failed; `1` one did, or the kit itself had an error; `2` a wrong option, an unreadable file,
answers that do not fit the Manifest, or `--ready-url` never came up; `130` Ctrl+C while waiting.

## Read the report

One line per check: the result, its id, the protocol's section, required or optional, and what it checks. Under a failed one:
what was sent, what came back, the details (often a JSON Pointer to the wrong field), and the sentence of the protocol that was
broken. A **skipped** check does not apply (the Manifest has no view, the bot does not stream) or was not chosen. A **warning**
fails nothing. A **note** says what the kit saw, and what it could not see.

## The checks

In this order. A check that needs a hire uses a new one, announced first with a `hire.sync` `created`, as Kolta does.

| id | Section | | What is sent, what is expected |
| --- | --- | --- | --- |
| `manifest.valid` | 3 | required | the Manifest passes `validateManifest` of `@koltahq/contract`. If not, the kit stops here |
| `ping` | 5.1 | required | a signed `ping` is answered 2xx |
| `sig.bad` | 4 | required | a wrong signature: `401 bad_signature` |
| `sig.stale` | 4 | required | a `Kolta-Timestamp` 600 s old, then 600 s early: `401 stale` |
| `sig.unknown-key` | 4 | required | a key that is not in the JWKS: `401 unknown_key` |
| `sig.wrong-target` | 4 | required | signed right, for another bot: `401 bad_signature` |
| `sig.tampered-body` | 4 | required | a body changed after signing: `401 bad_signature` |
| `sig.replay` | 4 | required | the same request id and attempt with another body is not processed a second time |
| `hire.sync.created` | 5.1 | required | `hire.sync` `created` is accepted |
| `hire.sync.order` | 5.3 | required | `seq` 5, then `seq` 3: both accepted, and the older state is not used |
| `hire.sync.ended` | 5.3 | required | `hire.sync` `ended` is accepted; posting for that hire afterwards is a warning |
| `unknown.event` | 10 | required | an event type v1 does not have: 2xx, and a warning when it is not `204` |
| `unknown.field` | 10 | required | unknown fields in the event, the hire and the data: accepted |
| `unknown.reason` | 10 | required | an unknown `hire.sync` reason: accepted |
| `turn.message` | 5.2 | required | `message.created` is answered as JSON, as a stream, or with `202`/`204` and events through the Bot API. Every event is valid, at most one is terminal, and the headers come within 10 s |
| `turn.redelivery` | 5.3 | required | the same event with `attempt: 2`: the same answer or none, and no second one through the Bot API |
| `turn.cancel` | 5.3 | optional | the kit closes a stream after its first event: nothing more comes through the Bot API |
| `turn.deadline` | 5 | optional | a short `deadline_ms`: the answer completes in time |
| `views` | 5.2 | required with a view | every view of the Manifest answers `view.query` with rows that match it; also with a filter and a cursor when there are any |
| `schedule.due` | 8 | optional | a `report` with the same `run_id`, or `200` without one (a quiet run). `202`/`204` and then silence is a warning |
| `turn.say` | 5.2 | required with `--say` | each `--say` message is answered by the rules of `turn.message` |
| `card.action` | 5.1 | optional | pressing the first button of a card seen earlier is accepted |
| `actions.ids` | 7.2 | required when the bot proposes one | each proposed action is in the Manifest with valid params, and no idempotency key is reused for another. The kit answers `ask`, then approves the first; the bot must report its result |
| `botapi.signature` | 4 | required | every Bot API call of the run is signed right, with no request id used twice |
| `botapi.events` | 6.1 | required | every event posted through the Bot API is valid; one without an `id` is a warning |

What the kit cannot see, the report says:

- `hire.sync.order`: it sees two 2xx answers, not which state the bot uses. It can tell when the Manifest has a `text` question
  and a view that shows the answer.
- `turn.cancel`: whether the bot went on computing without posting.
- `sig.replay`, `turn.redelivery`: whether an identical answer was kept or worked out again.
- It limits no request rate (section 6) and has no MCP Gateway (section 9).

## As a library

```ts
import { formatReport, runConformance } from "@koltahq/conformance";

const report = await runConformance({
  botUrl: "http://127.0.0.1:4730/echo", // or a function from the kit's URL to the bot's
  manifest, // the parsed JSON
  botJwk, // the bot's public JWK
  ready: async (koltaUrl) => startBot({ koltaUrl }), // the kit is listening: start the bot
});
process.stdout.write(formatReport(report, "en"));
if (!report.ok) process.exitCode = 1;
```

It throws for a wrong option (an unknown id in `only` or `skip`, answers that do not fit), never because of the bot. `timeoutMs`
is `--timeout-ms`; `observeMs` (3 s) is how long it watches for what must not happen.

## A Kolta for your own tests

`@koltahq/conformance/kit` exports `MockKolta`, the stand-in the kit uses. It signs the events it sends, serves its JWKS, answers
the Bot API as Kolta does (also the `409` and `422` of section 7.2) and records every call:

```ts
import { createBot, generateKeyPair, say } from "@koltahq/bot-sdk";
import { serve } from "@koltahq/bot-sdk/node";
import { isoTime, MockKolta, newId } from "@koltahq/conformance/kit";

const key = await generateKeyPair();
const kit = await MockKolta.start({ manifest, botJwk: key.publicJwk });
const bot = createBot({
  botId: manifest.bot.id,
  key: key.privateJwk,
  kolta: { url: kit.url },
  handlers: { onMessage: () => [say("Done.")] },
});
const server = serve(bot, { port: 0, host: "127.0.0.1", path: "/bot" });
await new Promise((resolve) => server.once("listening", resolve));
kit.botUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/bot`;

const message = { id: newId("msg"), role: "owner", text: "hello", channel: "web", time: isoTime() };
const event = await kit.event("message.created", kit.newHire(), { message, history: [] }, { deadlineMs: 60_000 });
const answer = await kit.send(event, { timeoutMs: 5_000 }); // answer.json: { events: [say("Done.")] }
// kit.calls: every Bot API call, its signature checked. kit.waitFor(() => condition, ms) waits for one.
await kit.close();
server.close();
```
