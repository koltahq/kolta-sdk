# @koltahq/contract

`kolta.bot/v1` ([the protocol](https://github.com/koltahq/kolta-sdk/blob/main/protocol/v1.md)) in machine-readable form, with no I/O:

- `schema/*.schema.json`: JSON Schemas (draft 2020-12) for the Manifest, events, bot events and Bot API bodies. They are the authority.
- `src/types.ts`: the same shapes as TypeScript types.
- `validateManifest` (schema and cross-reference checks, among them at most one action per `{connection, tool}` pair and a `show_if` that names an earlier question) and one validator per body, each returning `{ ok: true, value } | { ok: false, errors: [{ at, message }] }` with `at` a JSON Pointer. They check a body exactly as v1 defines it: what Kolta sends, what a provider submits. The validators of bot events also check that a card's button ids are unique.
- The caps of §3 "Lengths", in the schemas: per language, in characters (code points), `name` 40, `role` 80, `tagline` 160, `description` 4,000, an FAQ answer 2,000, a help text 400, every other text of the Manifest 200 (`must NOT have more than 40 characters` at `/listing/name`, or at `/listing/name/vi` in the `{vi, en}` form); a view at most 8 columns, 6 KPIs and 4 filters; a card at most 12 fields, 8 tags and 4 buttons (`must NOT have more than 4 items`). A `number` question may say `integer: true` (`validateAnswers` then answers a fraction with `must be a whole number`), a view column `sortable: true`. A `text` or `list` param may carry `options`, 1 to 200 `{ value, label }` the owner picks from on the approval card.
- `ActionFailure`: the `result` of a connection action that `action.resolved` brings as `failed`, `{ error, outcome: "not_sent" | "sent" | "unknown", detail?, result? }` (§7.3; `result` is the tool's own explanation, when the tool itself reported the error, any JSON). `validateEvent` and `parseEvent` refuse a failed result without its `outcome` (a `null` result stays allowed: Kolta fills none for a `via: "bot"` action). Example: `actionFailedFixture`.
- `checkViewQueryAnswer(manifest, viewId, answer)`: a bot's `view.query` answer against the Manifest's view (unknown columns and kpis, each cell's shape by its column type, `as_of` an RFC 3339 time), for the conformance kit and Kolta.
- The MCP Gateway call of §9: `GatewayCallRequest` (`validateGatewayCallRequest`, with the gateway's own limits: a key of 1 to 128 characters, none of them a control character, a note of at most 2,000 with no control characters but line breaks and tabs) and its answers `GatewayCallAnswer` by `status` (`done`, `failed` with its `outcome`, and `detail` on an upstream error or the tool's `result` on `tool_error`, `pending_approval`, `denied`), which a bot reads with `parseGatewayCallAnswer` (the gateway checks what it sends with `validateGatewayCallAnswer`). A `409` from the gateway is an `ErrorBody` (`parseErrorBody`). Examples: `fixtures/gateway.json`.
- `parseEvent`, `parseHire`, `parseActionResponse`, `parseJwks`, `parseGatewayCallAnswer` and the other `parse*`: for a bot reading what Kolta and its gateway sent. They drop fields v1 does not know from a copy and accept a `hire.sync` reason, a decision reason or a version state v1 does not list yet, as §10 requires (the strict validators refuse them); `parseEvent` reports an unknown event type with `unknownType: true` (answer 204). They compile nothing at run time: `src/receive.gen.ts` is ajv's standalone code for the schemas, which `test/receive.test.ts` generates and checks against them. Also importable on their own as `@koltahq/contract/receive`.
- `signRequest` / `verifyRequest`: the scheme of §4 on WebCrypto, ML-DSA-65 (`generateKeyPair` makes a key; it needs Node 24.7 or later, or a runtime whose WebCrypto has it). `fixtures/signature-vectors.json` holds known answers for other languages, accepted and rejected.
- `decide`, `effectiveSetup`, `validateAnswers`, `checkParams`, `periodStart`: the gate of §7.1 and `setup.rules`. `decide` takes every limit of the action (one per period) and asks when any would be exceeded; `checkParams` answers `invalid_params` with the required params that are missing, or an amount that is not a number of at least 0.
- `cronError`, `isValidCron`, `nextCronRun`, `minCronGap`: the owner's own cron evaluator. 5 fields (numbers, 3-letter names, `*`, ranges, lists, steps; no `?`, `L`, `W`, `#`, no seconds), IANA time zones through `Intl`, day of month and day of week combined with OR when both are restricted. A wall time the spring-forward skips does not run that day; one the fall-back repeats runs once. `nextCronRun` takes one expression or an option's list and answers the earliest. `minCronGap` is exact: it walks 28 years of days, which hold every kind of day the calendar has, and `validateManifest` uses it to refuse an option that runs more often than every 5 minutes, naming the two runs. Pure code, also importable as `@koltahq/contract/cron`.
- `fixtures/*.json` and `src/fixtures.ts`: valid examples of every shape. `manifest.cally.json` is a calendar assistant that works when asked (`on_demand`); `manifest.remi.json` is a recruiting bot on a clock (`schedule`, two options) with a view of every column type. After changing `src/fixtures.ts`, run `pnpm --filter @koltahq/contract test -u` to rewrite the JSON.

The `validate*` validators compile code with `new Function` on first use, so they need a runtime that allows it. The readers, signatures, the gate and cron do not: import them from `@koltahq/contract/receive`, `@koltahq/contract/signature`, `@koltahq/contract/gate` and `@koltahq/contract/cron`, which do not load ajv's compiler (the main entry does). After changing a schema, run `pnpm --filter @koltahq/contract test -u`: it rewrites the generated readers and the JSON fixtures. The schemas and fixture files are importable as `@koltahq/contract/schema/<name>.json` and `@koltahq/contract/fixtures/<name>.json`.

```ts
import { botTarget, parseEvent, requestTarget, signRequest, validateManifest, verifyRequest } from "@koltahq/contract";

// A provider checks its Manifest before submitting it.
const result = validateManifest(JSON.parse(manifestText));
if (!result.ok) for (const e of result.errors) console.error(`${e.at}: ${e.message}`);

// A bot signs a call to the Bot API (keys come from generateKeyPair(), once).
const path = `/bot/v1/hires/${hireId}/events`;
const body = JSON.stringify({ events: [{ type: "progress", text: "Đang xem lịch" }] });
const headers = await signRequest({
  privateJwk, kid, botId: "cally", requestId: crypto.randomUUID(), body,
  target: requestTarget("POST", path),
});
await fetch(`${kolta}${path}`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body });

// A bot verifies an event from Kolta, then reads it. Replay tracking is up to the caller.
const check = await verifyRequest({
  headers: req.headers, body: rawBody, target: botTarget("cally"),
  resolveKey: (kid) => koltaJwks.keys.find((k) => k.kid === kid),
});
if (!check.ok) return reply(401, { error: check.error }); // check.detail is for your logs
const event = parseEvent(JSON.parse(rawBody));
if (!event.ok) return event.unknownType ? reply(204) : reply(400, { error: "bad_event" });

// Kolta verifies a bot's call. Kolta-Bot is not signed: the key must be one of that bot's.
const call = await verifyRequest({
  headers: req.headers, body: rawBody, target: requestTarget(req.method, req.url),
  resolveKey: (kid, botId) => activeBotKey(db, botId, kid),
});
if (call.ok) console.log(call.botId);
```
