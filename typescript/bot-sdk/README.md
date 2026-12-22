# @koltahq/bot-sdk

```sh
npm install @koltahq/bot-sdk
```

What a bot provider uses to make a bot service speak `kolta.bot/v1`
([the protocol](https://github.com/koltahq/kolta-sdk/blob/main/protocol/v1.md)). Kolta runs no agent: your agent runs at your side, in
your code, and this SDK does the protocol around it. It checks Kolta's
signature on every event, reads the event leniently, runs your handler at most
once per event id, and sends the answer as JSON or as a stream. A signed client
covers the Bot API.

It depends only on `@koltahq/contract` and on web-standard APIs (`fetch`,
`Request`, `Response`, `ReadableStream`, WebCrypto). `bot.fetch` is a plain
`(Request) => Promise<Response>`, so it plugs into Node (through
`@koltahq/bot-sdk/node`), Bun, Deno and edge workers as it is.

## The echo bot

```sh
npx kolta-bot keygen   # in the folder where @koltahq/bot-sdk is installed
```

`keygen` prints a private ML-DSA-65 JWK and its public JWK. The public one is what you
register on the bot in Kolta. The private one stays with your service: it is
`createBot`'s `key`.

[`examples/echo-bot.ts`](https://github.com/koltahq/kolta-sdk/blob/main/typescript/bot-sdk/examples/echo-bot.ts) streams a message back word by
word, shows a card when it reads "card", proposes an action when it reads
"act", and on `schedule.due` reports how many messages it repeated since the
last run, or answers `[]` when there were none (a quiet run, below):

```ts
const echoed = new Map<string, number>();
const bot = createBot({
  botId: "echo",
  key: JSON.parse(process.env.BOT_KEY ?? "{}"),
  kolta: { url: process.env.KOLTA_URL ?? "http://localhost:4700" },
  handlers: {
    async *onMessage({ data, hire, signal }) {
      echoed.set(hire.id, (echoed.get(hire.id) ?? 0) + 1);
      for (const word of data.message.text.split(/\s+/)) {
        if (signal.aborted) return;
        yield delta(`${word} `);
      }
      yield done({ finish_reason: "stop" });
    },
    onScheduleDue({ data, hire }) {
      const count = echoed.get(hire.id) ?? 0;
      echoed.delete(hire.id);
      return count === 0 ? [] : [report({ title: "Báo cáo", summary: `Đã nhắc lại ${count} tin nhắn.`, run_id: data.run_id })];
    },
  },
});
serve(bot, { port: 4730, path: "/echo" });
```

Start it with the private JWK, Kolta's URL and a port (Node 24 runs the .ts file as it is):

```sh
BOT_KEY='{"kty":"AKP",…,"priv":"…"}' KOLTA_URL=http://127.0.0.1:4700 PORT=4730 \
  node echo-bot.ts
```

Its Manifest is [`examples/echo.manifest.json`](https://github.com/koltahq/kolta-sdk/blob/main/typescript/bot-sdk/examples/echo.manifest.json)
(`send_echo` is the action "act" proposes). The conformance kit, [`@koltahq/conformance`](https://www.npmjs.com/package/@koltahq/conformance),
tests it.

## Handlers

Every handler is optional, and an event with no handler is answered `204`,
except `view.query` and `view.action`, which §5.2 answers with `200` JSON
only, or `404` when the bot does not serve the view: without a handler they get
`404`, and `onError` is told. A view handler returns `null` for a view the bot
does not serve (`404`, nothing reported). The SDK answers `ping` itself
(`204`).

| handler | event | returns |
|---------|-------|---------|
| `onHireSync` | `hire.sync` | nothing (`204`) |
| `onMessage` | `message.created` | a turn answer (below) |
| `onCardAction` | `card.action` | a turn answer |
| `onActionResolved` | `action.resolved` | a turn answer |
| `onScheduleDue` | `schedule.due` | a turn answer |
| `onViewQuery` | `view.query` | `{ kpis?, rows, next_cursor?, total?, as_of? }` (§5.2), sent as `200` JSON; `null`: `404` |
| `onViewAction` | `view.action` | `{ refresh?, toast?, events? }`, sent as `200` JSON; `null`: `404` |

`action.resolved` brings `approved` only for a `via: "bot"` action, which the
handler then executes and reports with `actionResult`. A connection action
never arrives as `approved`: Kolta runs it at the MCP Gateway, and the bot
hears of it when it is `done`, with the tool's `result`, or `failed`, with a
`result` of `{ error, outcome, detail?, result? }` (§7.3, the type
`ActionFailure` of `@koltahq/contract`; `result` is the tool's own explanation,
when the tool itself reported the error). `outcome` is `not_sent`, `sent` (the service refused) or
`unknown`: then nobody can tell whether the call reached the service, and the
bot says so instead of claiming either way. A failed result without `outcome`
is not v1: the SDK answers it `400 bad_event`.

**A quiet run.** A `schedule.due` run with nothing to tell returns `[]`:
Kolta gets `200` without a report and closes the run at once as "nothing new"
(§8). Returning nothing (`204`) says a `report` with the event's `run_id` will
follow through the Bot API, and Kolta keeps the run open for up to an hour.

A **turn answer** is one of:

- nothing: `204`. The bot has nothing to say now, or will use the Bot API later.
- an array of bot events: `200 application/json` `{ "events": [...] }`.
- an async generator (`async *onMessage(...)`): `200 text/event-stream`, one
  `data: <json>` block per yielded event as it is yielded, and a
  `: keepalive` comment after every 15 s of silence. The stream closes when
  the generator ends. End a streamed message with `done()`, its terminal event.

Every handler gets `{ event, hire, data, token, kolta, signal }`: the parsed
event, its hire (the whole current state), its `data`, the hire token for the
MCP Gateway, the Bot API bound to this hire, and an `AbortSignal`.

**Answering with a status.** A handler that returns (not a generator, whose
`200` has gone out before it runs) can throw `StatusError` instead:
`throw new StatusError(409, "unknown_hire")` when the bot does not know the
hire (Kolta sends `hire.sync`, then retries), `new StatusError(429, "busy",
{ retryAfterS: 30 })` to be retried later (sent as `Retry-After`), another 4xx
for a failure Kolta does not retry. Nothing is kept, so the next attempt runs
the handler again.

Builders for the common events: `say(text, extras?)` (a whole message),
`delta(text)`, `done(extras?)`, `progress(text)`,
`fail(code, message, retryable?)`, `report({ title, summary, … })`,
`stats(items)`, `attention({ code, title, detail, severity, resolve? })`,
`clearAttention(code)`.

**Development mode.** When `NODE_ENV` is not `production`, everything the SDK
sends (inline answers, streamed events, view answers, Bot API bodies) is first
checked against the contract's schema, because Kolta answers `422` to an
invalid body. The error names each field:

```
the answer to message.created would be refused by Kolta (422): /events/1/code must be a snake_case code: …
```

An invalid inline answer is not sent: `onError` gets the error and Kolta gets
`500`. In a stream the invalid event is not sent and the stream ends there. The
client rejects before it calls Kolta.

## Deciding how to answer

Answer `action.resolved` as JSON (return the events), not as a stream, when the
handler must not lose the decision: a JSON answer goes out only after the
handler returned, so a Bot API post that fails inside it (`actionResult`, say)
throws, the SDK answers `500`, keeps nothing, and Kolta retries the event for
24 h (§5.3) until the handler gets through. A stream's `200` has gone out
before the handler runs, so a failure in it cannot become a status Kolta
retries.

A JSON answer must start within 10 s (§5.2: Kolta waits that long for the
response headers). Work that takes longer streams (the headers go out at
once, and `progress` events keep the owner informed), or answers nothing and
posts through the Bot API when it is done.

## Stop and redelivery

**Stop.** When the owner presses Stop, Kolta closes the connection of the
running answer, and that is the whole signal (§5.3). Pausing or ending the
hire also closes it, and then sends a `hire.sync`. The SDK turns the closed
connection into the handler's `signal`: it fires, and a generator is also
returned, so its `finally` blocks run at its next `yield`. Pass `signal` to
whatever you await (`fetch(url, { signal })`, your model client) to stop at
once. Kolta also closes the connection when it gives up on an attempt (no
response headers within 10 s) and may then send the event again.

What is kept when the connection was cut: a JSON answer once its handler
returned, because the work is done, and a redelivery gets that answer instead
of a second run. A handler that stops early because of the signal therefore
throws (`signal.throwIfAborted()`), so that nothing is kept and the next
attempt does the work. A stream cut before its end keeps nothing.

**Redelivery.** Kolta redelivers an event with the same `id` and a higher
`attempt`. The SDK keeps every event id it handled, with its answer, for 15
minutes (in memory by default: 10,000 events and 16 MB at most). A
redelivered event is answered with the kept answer, and the handler does not
run again. A streamed answer is kept as its events and is answered again as
JSON. If the first run is still going, the redelivery waits for its answer and
does not start a second run. A run that threw, or a stream that was cut,
keeps nothing, so the next attempt does the work. The same request a second
time (same id, same attempt) is a replay: `401 {"error":"replayed"}`.

**hire.sync order.** A `hire.sync` whose `hire.seq` is lower than one the bot
has seen for that hire (in any event, since every event carries the hire) is
answered `204` and does not reach `onHireSync`. The `onHireSync` runs of one
hire never overlap: each waits for the one before, and is dropped if a newer
`seq` arrived while it waited.

**Several instances.** The defaults live in one process. A bot running on
several instances passes `seen` (`get`/`set` of `{ attempt, answer? }` by event
id, kept at least 15 minutes) and `hireSeq` (`advance(hireId, seq)`, atomic)
backed by shared storage. The wait for a run that is still going only works
inside one instance.

## The order of checks

Exactly as §4 requires: only `POST` (`405`), a body of at most 1 MB (`413`),
then the key by `Kolta-Key-Id`, the signature, the timestamp (300 s), the
body digest, then the redelivery check. A failed check is `401` with
`{"error": "bad_signature" | "stale" | "replayed" | "unknown_key"}`. Kolta's
keys are read from `<kolta.url>/.well-known/jwks.json`, cached, and read again
on an unknown kid at most once a minute after the last read that worked. If
Kolta cannot be reached for them (an error, or no answer within 5 s), the
answer is `503`, so Kolta retries, instead of `unknown_key`, which it would
not; the next event 5 s later asks again. Tests pass `kolta.jwks` instead.

## The Bot API

`bot.kolta` (or `new KoltaClient({ botId, key, url })` on its own) signs every
call with the bot's key:

```ts
await kolta.postEvents(hireId, [progress("Đang quét LinkedIn")]);
const answer = await kolta.proposeAction(hireId, { idempotencyKey: "invite-an-123", action: "send_invite", params: { to: "an@example.com" } });
await kolta.actionResult(actionId, { status: "done", summary: "Đã gửi lời mời." });
const hire = await kolta.getHire(hireId);
for await (const hire of kolta.allHires({ status: "active" })) rebuild(hire);
const token = await kolta.hireToken(hireId);
const { file_id } = await kolta.uploadFile(hireId, { name: "báo cáo.pdf", mime: "application/pdf", body: bytes });
const file = await kolta.downloadFile(fileId); // a Response
const me = await kolta.me();
```

`proposeAction` throws a `KoltaApiError` with `status` `409` when its
idempotency key was already used with another action or other params, and
`422` (at `/action`) for an action declared via a connection, which the bot
calls as a tool at the MCP Gateway instead (§7.2). The gateway call's types
are in `@koltahq/contract`: `GatewayCallRequest`, `GatewayCallAnswer` and
`parseGatewayCallAnswer`.

Calls that are safe to repeat are retried with backoff and jitter, at most 4
attempts, on a network error, `429` (waiting out `Retry-After`; one longer than
a minute is thrown back) and `5xx`. Those calls are events (each gets an `id`
if it has none, so a retry cannot post it twice), actions (they carry an
idempotency key), results, tokens and reads. An upload is not retried. Any
other failure is a `KoltaApiError` with `status`, `code` (Kolta's `error`),
`message` and `at`.

## Runtimes

- Node: `serve(bot, { port, path })` from `@koltahq/bot-sdk/node` returns a
  listening `http.Server`. `toNodeListener(bot)` gives a
  `(req, res)` listener for a server of your own. The adapter streams both ways
  and wires a closed connection to the handler's `signal`.
- Bun: `Bun.serve({ fetch: bot.fetch })`. Deno: `Deno.serve(bot.fetch)`.
- Edge workers (Cloudflare Workers, Vercel Edge): `export default { fetch:
  bot.fetch }`. The SDK reads events with `@koltahq/contract/receive`, which
  compiles nothing at run time, so it runs where code generation from strings
  is forbidden. The development-mode check (above) needs code generation:
  there it is off, with one warning; Kolta still answers `422` to an invalid
  body. Set `NODE_ENV=production` in the bundle to leave the validators
  unloaded.

## Behind a reverse proxy

- Do not buffer the stream. The SDK sends `X-Accel-Buffering: no`, which nginx
  honours. Elsewhere, turn response buffering off for the bot's path
  (`proxy_buffering off;`), and use HTTP/1.1 to the upstream
  (`proxy_http_version 1.1;`).
- Allow the whole answer: a read timeout of at least the Manifest's
  `service.turn_timeout_s` (900 s at most), more than the 15 s between
  keepalives.
- Pass the body through untouched (no re-encoding or decompression), and allow
  1 MB of request body (`client_max_body_size 1m;`). The signature covers the
  exact bytes.
- Pass the `Kolta-*` headers as they are, each once.
- Close the upstream connection when Kolta closes its own (nginx does so by
  default: leave `proxy_ignore_client_abort` off). That close is how Stop
  reaches the handler.
- The path and host may be rewritten freely: an event's signature names the
  bot (`bot:<id>`), not the URL.
