// The checks of §11, in the order they run, and runConformance.
import { setTimeout as sleep } from "node:timers/promises";
import {
  botTarget,
  checkViewQueryAnswer,
  generateKeyPair,
  matchesCondition,
  validateBotEvent,
  validateEventBatch,
  validateManifest,
  type Answers,
  type Hire,
  type Manifest,
  type PublicJwk,
  type View,
} from "@koltahq/contract";
import { hireAnswers, isoTime, isRecord, MockKolta, newId, pointers, type Exchange, type RawEvent, type Recorded, type SendOptions } from "./kit.js";
import { same, t, type CheckResult, type Failure, type Msg, type Report, type Rule, type Status } from "./report.js";

export interface ConformanceOptions {
  /**
   * Where the bot service listens: the kit POSTs every event here. A function is called once the kit listens, with
   * the kit's URL (the bot's Kolta URL), and answers the bot's URL: a bot started there in-process, on a free port.
   */
  botUrl: string | ((koltaUrl: string) => string | Promise<string>);
  /** The Manifest as parsed JSON; checked first, as Kolta would. */
  manifest: unknown;
  /** The bot's public key, as it would be registered on the bot record (§4). */
  botJwk: PublicJwk;
  /** The kit's port; 0 (default) takes a free one. */
  port?: number;
  /** Default 127.0.0.1. */
  host?: string;
  /** How the bot reaches the kit, when not http://<host>:<port>. */
  publicUrl?: string;
  only?: readonly string[];
  skip?: readonly string[];
  /** How long one check waits for an answer. Default 30 s. */
  timeoutMs?: number;
  /**
   * How long the kit watches for what must not happen (a second answer, a post
   * after ended). Default 3 s; a second answer is watched for at least 1.5
   * times as long as the first one took.
   */
  observeMs?: number;
  /** Setup answers for the kit's hires, over its own (each default, a sample for a required question): an API key, say. */
  answers?: Answers;
  /** Messages sent as extra message.created turns (turn.say), before card.action and actions.ids look for cards and actions. */
  say?: readonly string[];
  /** Called once the kit listens and before the first event: start the bot with its Kolta URL set to `koltaUrl`. */
  ready?: (koltaUrl: string) => void | Promise<void>;
}

// ---------- the protocol's sentences ----------

/** Quoted from protocol/v1.md; test/rules.test.ts checks each against it. Table cells are joined with " | ", skipped text is " … ". */
export const R = {
  manifest: { section: "§3", text: "The JSON Schema in `packages/contract/schema/manifest.schema.json` is the authority; this section is the explanation." },
  answer: {
    section: "§5.2",
    text: "`200` + `application/json` | `{ \"events\": [BotEvent, …] }`, possibly empty | `200` + `text/event-stream` | a stream of bot events | `202` / `204` | accepted; the bot will use the Bot API later",
  },
  later: { section: "§5.2", text: "`202` / `204` | accepted; the bot will use the Bot API later" },
  hire409: { section: "§5.2", text: "`409` | the bot does not know this hire: Kolta sends `hire.sync` and retries" },
  verify: {
    section: "§4",
    text: "The receiver MUST, in this order: find the key by `Kolta-Key-Id`; verify the signature; reject a timestamp more than 300 s from its own clock; check the body hashes to `Kolta-Content-SHA256`; reject a `Kolta-Request-Id` it has already accepted in the last 10 minutes, unless it is a redelivery of an event (§5.3: the same event id with a higher `attempt`), which it answers again without redoing the work.",
  },
  target: {
    section: "§4",
    text: "`target` is `bot:<bot id>` for a request Kolta sends to a bot, and `<METHOD> <path and query>` (e.g. `POST /bot/v1/hires/hire_123/events`) for a request a bot sends to Kolta.",
  },
  digest: { section: "§4", text: "Missing or malformed headers and a body that does not match its digest are `bad_signature`." },
  keyOnBot: {
    section: "§4",
    text: "For a request from a bot, the key found by `Kolta-Key-Id` MUST be registered on the bot named in `Kolta-Bot`; otherwise the answer is `unknown_key`.",
  },
  redelivery: { section: "§5.3", text: "A redelivered event has the same `id` and a higher `attempt`. A bot MUST treat an `id` it already handled as already done." },
  seq: { section: "§5.3", text: "Only the newest state matters: a bot MUST ignore a `hire.sync` whose `hire.seq` is lower than one it has seen." },
  ended: {
    section: "§5.3",
    text: "A bot SHOULD stop working for a hire whose status is not `active`. Kolta refuses whatever a paused or ended hire sends (`409`).",
  },
  stop: { section: "§5.3", text: "When the owner presses Stop, Kolta closes the connection of the running answer; that is the whole signal." },
  inline: {
    section: "§5.2",
    text: "Events returned inline are exactly the events of §6.1 and are treated as if the bot had posted them to the Bot API with `in_reply_to` set to this event.",
  },
  stream: {
    section: "§5.2",
    text: "a stream of bot events, one JSON object per `data:` line. An `event:` line is allowed and ignored; `type` inside the JSON decides. Comment lines (`: keepalive`) keep the stream alive",
  },
  limits: {
    section: "§5.2",
    text: "Time limits: response headers within 10 s; at most 60 s of silence inside a stream (send `progress`, or an SSE comment line, to stay alive); the whole answer within `service.turn_timeout_s` (default 300, maximum 900).",
  },
  deadline: { section: "§5", text: "\"deadline_ms\": 300000, // how long Kolta waits for the whole answer" },
  terminal: { section: "§6.1", text: "A turn (the answer to one `turn` event) has at most one terminal event." },
  nothing: { section: "§6.1", text: "An inline answer that returns no event at all is fine: the bot has nothing to say now." },
  order: {
    section: "§6.1",
    text: "`message.delta` | `message_id?`, `delta` | appends text to a bot message that is being written; the first delta creates it … `message.complete` | … | finishes that message, or creates a whole message in one go. Terminal event of a turn",
  },
  broken: {
    section: "§6.1",
    text: "A stream that wrote deltas and ended without a terminal event is a broken turn: Kolta keeps the text, marks the message interrupted and offers the owner a retry.",
  },
  strict: { section: "§6", text: "Kolta is strict about what a bot sends: an unknown field or event type is `422`, so a typo is found at once." },
  size: { section: "§6", text: "Limits per bot and hire: 20 requests/s, 256 KB per request except file upload." },
  statuses: { section: "§6", text: "Common statuses: `401` signature, `404` not this bot's hire, `409` `hire_paused` or `hire_ended`, `422` invalid body, `429` too fast (`Retry-After`)." },
  eventId: {
    section: "§6.1",
    text: "Each has `type`, and optionally `id` (unique per hire; a repeated `id` is ignored, which makes retries safe; Kolta remembers ids for 30 days) and `in_reply_to` (a Kolta event id).",
  },
  unknown: {
    section: "§10",
    text: "A bot MUST ignore fields it does not know, treat an unknown reason as \"something changed\", and answer `204` to event types it does not know.",
  },
  actionId: { section: "§7.2", text: "\"action\": \"send_invite\", // an id from the Manifest" },
  params: { section: "§3", text: "A param marked `required` must be present or the answer is `invalid_params`." },
  amount: { section: "§7.1", text: "An amount that is not a number of at least 0 is `invalid_params`." },
  viaConnection: { section: "§7.2", text: "For an action declared `via: {connection, tool}` the bot does not call this endpoint (`422` if it does)." },
  idempotency: {
    section: "§7.2",
    text: "The same `idempotency_key` always returns the same action: an action is never created or executed twice. The same key with another action or other params is `409`.",
  },
  askNothing: { section: "§7.2", text: "`ask`: do nothing." },
  result: {
    section: "§7.3",
    text: "`approved` on a `via: \"bot\"` action: execute with `params` exactly as given (the owner may have edited the fields marked `editable`), then post the result.",
  },
  view: { section: "§5.2", text: "`view.query` and `view.action` answer with `200 application/json` only (a bot that does not serve the view answers `404`)" },
  cell: {
    section: "§5.2",
    text: "A cell is `null` or, by the column's `type`: `text` a string; `number` a number; `datetime` an ISO 8601 string; `score` a number from 0 to 100; `badge` `{ \"text\", \"tone\" }` (tones as on a card: `info | good | warn | bad`); `link` `{ \"url\", \"label\" }`; `person` `{ \"name\", \"subtitle\"?, \"avatar\"? }` with the card's avatar shape. A `datetime` carries its offset (RFC 3339). A KPI value is a number or a string.",
  },
  report: { section: "§8", text: "The bot does the run and posts a `report` with the same `run_id`; that closes the run in the history the owner sees." },
  quiet: {
    section: "§8",
    text: "A run with nothing to tell needs no report: an answer of `200` without one (JSON or a stream) closes the run at once as \"nothing new\", and so does an hour of silence after a `202` or `204`.",
  },
} satisfies Record<string, Rule>;

// ---------- outcomes ----------

interface Outcome {
  status: Status;
  /** Overrides the check's own: actions.ids is required once the bot proposes something. */
  required?: boolean;
  note?: Msg;
  warnings?: Msg[];
  failures?: Failure[];
}

const pass = (note?: Msg, warnings: Msg[] = []): Outcome => ({ status: "pass", warnings, ...(note && { note }) });
const skip = (note: Msg): Outcome => ({ status: "skipped", note });
const fail = (failures: Failure[], warnings: Msg[] = []): Outcome => ({ status: "fail", failures, warnings });

interface Ctx {
  kit: MockKolta;
  manifest: Manifest;
  timeoutMs: number;
  observeMs: number;
  say: readonly string[];
  /** Set when ping found nobody listening: the remaining checks are skipped rather than all failing alike. */
  unreachable?: Msg;
}

const ok2xx = (ex: Exchange) => ex.status >= 200 && ex.status < 300;
const accepted = (ex: Exchange) => ex.status === 200 || ex.status === 202 || ex.status === 204;
const isStream = (ex: Exchange) => ex.status === 200 && ex.contentType.startsWith("text/event-stream");
/** §5: deadline_ms is 30 s for control events, 15 s for query events and the bot's turn_timeout_s for turn events. */
const CONTROL_DEADLINE_MS = 30_000;
const QUERY_DEADLINE_MS = 15_000;
const turnDeadline = (ctx: Ctx) => (ctx.manifest.service?.turn_timeout_s ?? 300) * 1000;

/** Event types in order, a run of one type written once with its count: "message.delta ×18, message.complete". */
function runs(types: readonly string[], separator = ", "): string {
  const out: string[] = [];
  for (let i = 0; i < types.length; ) {
    let j = i;
    while (types[j] === types[i]) j += 1;
    out.push(j - i > 1 ? `${types[i]} ×${j - i}` : String(types[i]));
    i = j;
  }
  return out.join(separator);
}

function excerpt(text: string, max = 300): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function sentOf(ex: Exchange): Msg {
  const e = ex.event;
  const head = `${String(e.type)} ${String(e.id)}, attempt ${String(e.attempt)}`;
  return ex.tamper ? t(`${head}; ${ex.tamper.vi}`, `${head}; ${ex.tamper.en}`) : same(head);
}

function receivedOf(ex: Exchange): Msg {
  if (ex.failure === "timeout") return t(`không có câu trả lời trong ${ex.totalMs} ms`, `no answer within ${ex.totalMs} ms`);
  if (ex.failure !== undefined) return t(`không kết nối được tới bot: ${ex.failure}`, `could not reach the bot: ${ex.failure}`);
  const type = ex.contentType.split(";")[0]?.trim() ?? "";
  const head = `${ex.status}${type === "" ? "" : ` ${type}`}`;
  if (ex.streamed.length > 0) {
    const list = runs(ex.streamed.map((s) => String(s.event.type)));
    const cut = ex.cut ? t("; kit đóng kết nối ở đây", "; the kit closed the connection here") : same("");
    return t(`${head}: ${list}${cut.vi}`, `${head}: ${list}${cut.en}`);
  }
  return ex.text === "" ? t(`${head} (không có nội dung)`, `${head} (no body)`) : same(`${head}: ${excerpt(ex.text)}`);
}

function failure(ex: Exchange, rule: Rule, details: Msg[] = []): Failure {
  return { sent: sentOf(ex), received: receivedOf(ex), rule, details };
}

function messageData(text: string): Record<string, unknown> {
  return { message: { id: newId("msg"), role: "owner", text, channel: "web", time: isoTime() }, history: [] };
}

const HELLO = "Xin chào! Đây là tin nhắn kiểm tra của kolta-conformance. Bạn trả lời ngắn gọn giúp mình nhé.";

/** A new hire, made known to the bot by hire.sync created, as Kolta does on hiring (§5.1). */
async function prepare(ctx: Ctx): Promise<{ hire: Hire } | { outcome: Outcome }> {
  const hire = ctx.kit.newHire();
  const ex = await ctx.kit.send(await ctx.kit.event("hire.sync", hire, { reason: "created" }, { deadlineMs: CONTROL_DEADLINE_MS }), { timeoutMs: ctx.timeoutMs });
  if (ok2xx(ex)) return { hire };
  const step = t("bước chuẩn bị: hire.sync created của một hire mới không được nhận", "setup step: hire.sync created of a new hire was not accepted");
  return { outcome: fail([failure(ex, R.answer, [step])]) };
}

// ---------- turns ----------

const TERMINAL = new Set(["message.complete", "error"]);
/** What counts as answering the owner again. */
const ANSWERS = new Set(["message.delta", "message.complete", "error", "report"]);
const hasTerminal = (events: readonly Recorded[]) => events.some((r) => TERMINAL.has(String(r.event.type)));

interface Turn {
  ex: Exchange;
  /** This turn's events, inline and posted to the Bot API, in the order they arrived. */
  events: Recorded[];
  /** Inline events that are not bot events of §6.1. */
  invalid: Msg[];
  /** Bot API bodies of this hire refused with 422 during the turn. */
  refused: Msg[];
  /** ms from sending until `done` held; absent when it never did. */
  doneMs?: number;
}

interface TurnOptions {
  /** When the turn counts as answered, from its events and the answer itself: a terminal event by default. */
  done?: (events: readonly Recorded[], ex: Exchange) => boolean;
  /** How long to wait for the Bot API when the answer itself is not done; the check's timeout by default. */
  waitMs?: number;
  deadlineMs?: number;
  cutAfterFirst?: boolean;
}

async function turn(ctx: Ctx, hire: Hire, type: string, data: Record<string, unknown>, options: TurnOptions = {}): Promise<Turn> {
  const event = await ctx.kit.event(type, hire, data, { deadlineMs: options.deadlineMs ?? turnDeadline(ctx) });
  const done = options.done ?? hasTerminal;
  // Positions in the kit's append-only records, not times: two events can share a millisecond.
  const logStart = ctx.kit.log.length;
  const callStart = ctx.kit.calls.length;
  const mark = Date.now();
  const ex = await ctx.kit.send(event, { timeoutMs: ctx.timeoutMs, ...(options.cutAfterFirst === true && { cutAfterFirst: true }) });
  const invalid = [...ex.invalid];
  if (ex.status === 200 && ex.json !== undefined) {
    const batch = validateEventBatch(ex.json);
    if (!batch.ok) invalid.push(...pointers(batch.errors));
    const events = isRecord(ex.json) && Array.isArray(ex.json.events) ? ex.json.events.filter(isRecord) : [];
    const at = Date.now();
    ctx.kit.record(hire.id, events.map((e) => ({ event: e, at })), "inline");
  } else if (ex.streamed.length > 0) {
    ctx.kit.record(hire.id, ex.streamed, "inline");
  }
  // A stream is filed when it ends, after what the bot posted meanwhile; arrival time puts them back in order.
  const mine = () => ctx.kit.log.slice(logStart).filter((r) => r.hireId === hire.id).toSorted((a, b) => a.at - b.at);
  let doneMs = done(mine(), ex) ? ex.totalMs : undefined;
  if (doneMs === undefined && accepted(ex) && !ex.cut) {
    const left = (options.waitMs ?? ctx.timeoutMs) - (Date.now() - mark);
    if (await ctx.kit.waitFor(() => done(mine(), ex), Math.max(0, left))) doneMs = Date.now() - mark;
  }
  // A proposal §7.2 refuses is actions.ids' to report, once.
  const refused = ctx.kit.calls
    .slice(callStart)
    .filter((c) => c.hireId === hire.id && c.invalid !== undefined && c.refusedAs === undefined)
    .flatMap((c) => pointers(c.invalid ?? [], `${c.method} ${c.path} `));
  return { ex, events: mine(), invalid, refused, ...(doneMs !== undefined && { doneMs }) };
}

function receivedTurn(tn: Turn): Msg {
  const r = receivedOf(tn.ex);
  const posted = runs(tn.events.filter((e) => e.via === "api").map((e) => String(e.event.type)));
  if (posted === "") return r;
  return t(`${r.vi}; rồi qua Bot API: ${posted}`, `${r.en}; then through the Bot API: ${posted}`);
}

/** §5.2 and §6.1: how a turn is answered, whichever way it came. */
function turnFailures(tn: Turn): Failure[] {
  const { ex } = tn;
  const f = (rule: Rule, details: Msg[] = []): Failure => ({ sent: sentOf(ex), received: receivedTurn(tn), rule, details });
  if (!accepted(ex)) {
    if (ex.status === 409) return [f(R.hire409, [t("bot không biết hire này dù đã nhận hire.sync created", "the bot does not know this hire although it accepted hire.sync created")])];
    return [f(R.answer)];
  }
  const out: Failure[] = [];
  if (ex.status === 200 && !isStream(ex) && ex.json === undefined) {
    out.push(f(R.answer, [t("câu trả lời 200 phải là application/json hoặc text/event-stream", "a 200 answer is application/json or text/event-stream"), ...ex.problems]));
  } else if (ex.problems.length > 0) {
    out.push(f(R.stream, ex.problems));
  }
  if ((ex.headersMs ?? 0) > 10_000) out.push(f(R.limits, [t(`tiêu đề trả lời đến sau ${ex.headersMs} ms`, `the response headers came after ${ex.headersMs} ms`)]));
  if (ex.maxGapMs > 60_000) out.push(f(R.limits, [t(`stream im lặng ${ex.maxGapMs} ms`, `the stream was silent for ${ex.maxGapMs} ms`)]));
  if (tn.invalid.length > 0) out.push(f(R.inline, tn.invalid));
  if (tn.refused.length > 0) out.push(f(R.strict, tn.refused));
  const types = tn.events.map((r) => String(r.event.type));
  const sequence = same(runs(types, " → "));
  if (types.filter((x) => TERMINAL.has(x)).length > 1) out.push(f(R.terminal, [sequence]));
  const end = types.findIndex((x) => TERMINAL.has(x));
  if (end !== -1 && types.slice(end + 1).includes("message.delta")) out.push(f(R.order, [t(`message.delta sau sự kiện kết thúc: ${sequence.vi}`, `message.delta after the terminal event: ${sequence.en}`)]));
  if (end === -1 && types.includes("message.delta")) out.push(f(R.broken, [sequence]));
  return out;
}

function answerMode(tn: Turn): Msg {
  const types = runs(tn.events.map((r) => String(r.event.type)));
  const how = isStream(tn.ex) ? t("stream", "stream") : tn.ex.json !== undefined && tn.events.some((e) => e.via === "inline") ? t("JSON", "JSON") : t(`${tn.ex.status} rồi Bot API`, `${tn.ex.status}, then the Bot API`);
  const time = tn.doneMs === undefined ? "" : `, ${tn.doneMs} ms`;
  return t(`trả lời bằng ${how.vi}: ${types}${time}`, `answered by ${how.en}: ${types}${time}`);
}

/** The events an answer carried inline, a stream's or a JSON answer's; undefined when it carried none. */
function inlineEvents(ex: Exchange): unknown[] | undefined {
  if (ex.streamed.length > 0) return ex.streamed.map((s) => s.event);
  return isRecord(ex.json) && Array.isArray(ex.json.events) && ex.json.events.length > 0 ? ex.json.events : undefined;
}

/** Two answers that carry the same events, however they came (a stream is answered again as JSON). */
const sameEvents = (a: unknown[] | undefined, b: unknown[] | undefined) => a !== undefined && JSON.stringify(a) === JSON.stringify(b);

/** How long to watch for a second answer: a bot may post later through the Bot API, as late as the first answer came. */
const watchMs = (ctx: Ctx, first: Turn) => Math.max(ctx.observeMs, Math.ceil(1.5 * (first.doneMs ?? 0)));

/** What the bot posted for `hire` from position `since` of the kit's log on that answers the owner. */
function answersPosted(ctx: Ctx, hire: Hire, since: number): Recorded[] {
  return ctx.kit.log.slice(since).filter((r) => r.hireId === hire.id && r.via === "api" && ANSWERS.has(String(r.event.type)));
}

// ---------- the checks ----------

/** §4: a request that must be refused with 401 and `expected`. */
function judge401(ex: Exchange, expected: string, rule: Rule): Outcome {
  if (ex.status === 401) {
    const code = isRecord(ex.json) ? ex.json.error : undefined;
    if (code === expected) return pass();
    const got = JSON.stringify(code ?? null);
    return pass(undefined, [t(`trả lời 401 đúng, nhưng mã lỗi là ${got}; §4 cần "${expected}"`, `401 is right, but the error code is ${got}; §4 wants "${expected}"`)]);
  }
  const why = ok2xx(ex)
    ? t("bot đã nhận một yêu cầu lẽ ra phải bị từ chối", "the bot accepted a request it must refuse")
    : t(`phải trả lời 401 {"error": "${expected}"}`, `the answer must be 401 {"error": "${expected}"}`);
  return fail([failure(ex, rule, [why])]);
}

async function refusedPing(ctx: Ctx, expected: string, rule: Rule, build: (event: RawEvent) => Promise<{ event?: RawEvent; options: Partial<SendOptions> }>): Promise<Outcome> {
  const event = await ctx.kit.event("ping", null, {}, { deadlineMs: QUERY_DEADLINE_MS });
  const built = await build(event);
  const ex = await ctx.kit.send(built.event ?? event, { timeoutMs: ctx.timeoutMs, ...built.options });
  return judge401(ex, expected, rule);
}

/** A well-formed signature that does not verify: one base64url character in the middle changed. */
function flip(signature: string): string {
  const i = 13;
  return `${signature.slice(0, i)}${signature[i] === "A" ? "B" : "A"}${signature.slice(i + 1)}`;
}

async function checkPing(ctx: Ctx): Promise<Outcome> {
  const ex = await ctx.kit.send(await ctx.kit.event("ping", null, {}, { deadlineMs: QUERY_DEADLINE_MS }), { timeoutMs: ctx.timeoutMs });
  if (ok2xx(ex)) return pass();
  if (ex.status === 0 && ex.failure !== "timeout") ctx.unreachable = receivedOf(ex);
  return fail([failure(ex, R.answer)]);
}

async function checkReplay(ctx: Ctx): Promise<Outcome> {
  const prep = await prepare(ctx);
  if ("outcome" in prep) return prep.outcome;
  const first = await turn(ctx, prep.hire, "message.created", messageData(HELLO));
  if (!accepted(first.ex)) return skip(t("lần gửi đầu không được nhận (xem turn.message)", "the first delivery was not accepted (see turn.message)"));
  const again: RawEvent = { ...first.ex.event, time: isoTime(), data: messageData("Một tin khác, gửi với cùng id sự kiện.") };
  const since = ctx.kit.log.length;
  const second = await ctx.kit.send(again, {
    timeoutMs: ctx.timeoutMs,
    tamper: t("cùng Kolta-Request-Id và attempt với yêu cầu trước, thân khác", "the same Kolta-Request-Id and attempt as the request before, another body"),
  });
  const window = watchMs(ctx, first);
  await sleep(window);
  const posted = answersPosted(ctx, prep.hire, since);
  if (second.status === 401 && posted.length === 0) return judge401(second, "replayed", R.verify);
  const events = inlineEvents(second);
  // Accepted instead of refused: only passes when nothing shows the bot did the work again.
  const accepts = t(`trả lời ${second.status}; §4 từ chối một yêu cầu lặp lại bằng 401 replayed`, `answered ${second.status}; §4 refuses a replayed request with 401 replayed`);
  if (ok2xx(second) && posted.length === 0) {
    if (events === undefined) {
      return pass(t(`không có sự kiện inline, và không có gì qua Bot API trong ${window} ms`, `no event inline, and nothing through the Bot API within ${window} ms`), [accepts]);
    }
    if (sameEvents(events, inlineEvents(first.ex))) {
      return pass(t("bot trả lời lại y hệt lần đầu; kit không thấy được bot có làm lại việc hay không", "the bot answered again exactly as the first time; the kit cannot see whether it did the work again"), [accepts]);
    }
  }
  const details = [
    ...(second.status === 401 || (ok2xx(second) && events === undefined) ? [] : [t("phải là 401 replayed, hoặc đúng câu trả lời lần đầu", "must be 401 replayed, or exactly the first answer")]),
    ...posted.map((r) => t(`rồi gửi qua Bot API: ${String(r.event.type)}`, `then posted through the Bot API: ${String(r.event.type)}`)),
  ];
  return fail([failure(second, R.verify, details)]);
}

async function checkSyncCreated(ctx: Ctx): Promise<Outcome> {
  const hire = ctx.kit.newHire();
  const ex = await ctx.kit.send(await ctx.kit.event("hire.sync", hire, { reason: "created" }, { deadlineMs: CONTROL_DEADLINE_MS }), { timeoutMs: ctx.timeoutMs });
  return ok2xx(ex) ? pass() : fail([failure(ex, ex.status === 409 ? R.hire409 : R.answer)]);
}

const MARK = "kolta-conformance-seq-";

async function checkSyncOrder(ctx: Ctx): Promise<Outcome> {
  const prep = await prepare(ctx);
  if ("outcome" in prep) return prep.outcome;
  const { config } = prep.hire;
  // A text answer can carry a marker the bot might show back; nothing else in a hire can.
  const marker = ctx.manifest.setup?.questions?.find((q) => q.type === "text" && (!q.show_if || matchesCondition(q.show_if, config)));
  const at = (seq: number): Hire => ({ ...prep.hire, seq, config: marker ? { ...config, [marker.id]: `${MARK}${seq}` } : config });
  const newer = at(5);
  ctx.kit.setHire(newer);
  for (const hire of [newer, at(3)]) {
    const ex = await ctx.kit.send(await ctx.kit.event("hire.sync", hire, { reason: "config" }, { deadlineMs: CONTROL_DEADLINE_MS }), {
      timeoutMs: ctx.timeoutMs,
      ...(hire.seq === 3 && { tamper: t("seq 3, sau khi bot đã nhận seq 5", "seq 3, after the bot accepted seq 5") }),
    });
    const why = t("bot bỏ qua hire.sync cũ bằng cách nhận (2xx) rồi không dùng nó", "a bot ignores an older hire.sync by accepting it (2xx) and not using it");
    if (!ok2xx(ex)) return fail([failure(ex, hire.seq === 3 ? R.seq : R.answer, hire.seq === 3 ? [why] : [])]);
  }
  const views = ctx.manifest.ui?.views ?? [];
  const blind = t(
    "đã nhận, không quan sát được: kit chỉ thấy hai câu trả lời 2xx, không thấy bot dùng trạng thái nào",
    "accepted, cannot observe: the kit only sees two 2xx answers, not which state the bot uses",
  );
  if (!marker || views.length === 0) {
    const why = t(
      "Để thấy, kit cần một câu hỏi text (kit ghi seq vào câu trả lời) và một view hiển thị câu trả lời đó",
      "To see it, the kit needs a text question (it writes the seq into the answer) and a view that shows that answer",
    );
    return pass(t(`${blind.vi}. ${why.vi}.`, `${blind.en}. ${why.en}.`));
  }
  for (const view of views) {
    const ex = await ctx.kit.send(await ctx.kit.event("view.query", newer, viewQuery(view.id, {}, null), { deadlineMs: QUERY_DEADLINE_MS }), { timeoutMs: ctx.timeoutMs });
    if (ex.text.includes(`${MARK}3`)) {
      const why = t(`view "${view.id}" hiển thị câu trả lời của seq 3 (cũ hơn seq 5)`, `view "${view.id}" shows the answer of seq 3 (older than seq 5)`);
      return fail([failure(ex, R.seq, [why])]);
    }
    if (ex.text.includes(`${MARK}5`)) return pass(t(`quan sát qua view "${view.id}": bot dùng trạng thái của seq 5`, `observed through view "${view.id}": the bot uses the state of seq 5`));
  }
  const why = t(`Không view nào hiển thị câu trả lời "${marker.id}"`, `No view shows the answer to "${marker.id}"`);
  return pass(t(`${blind.vi}. ${why.vi}.`, `${blind.en}. ${why.en}.`));
}

async function checkSyncEnded(ctx: Ctx): Promise<Outcome> {
  const prep = await prepare(ctx);
  if ("outcome" in prep) return prep.outcome;
  const ended: Hire = { ...prep.hire, seq: 2, status: "ended" };
  ctx.kit.setHire(ended);
  const since = ctx.kit.calls.length;
  const ex = await ctx.kit.send(await ctx.kit.event("hire.sync", ended, { reason: "ended" }, { deadlineMs: CONTROL_DEADLINE_MS }), { timeoutMs: ctx.timeoutMs });
  if (!ok2xx(ex)) return fail([failure(ex, R.answer)]);
  await sleep(ctx.observeMs);
  const posts = ctx.kit.calls.slice(since).filter((c) => c.hireId === ended.id && c.method === "POST");
  if (posts.length === 0) return pass();
  // §5.3 says SHOULD, and Kolta refuses what such a hire sends: a warning, not a failure.
  const list = posts.map((c) => `${c.method} ${c.path} → ${c.status}`).join("; ");
  return pass(undefined, [
    t(
      `${posts.length} yêu cầu POST cho hire đã kết thúc (${list}). ${R.ended.section}: "${R.ended.text}"`,
      `${posts.length} POST requests for the ended hire (${list}). ${R.ended.section}: "${R.ended.text}"`,
    ),
  ]);
}

async function checkUnknownEvent(ctx: Ctx): Promise<Outcome> {
  const prep = await prepare(ctx);
  if ("outcome" in prep) return prep.outcome;
  // Built as a valid event, then given a type v1 does not have.
  const base = await ctx.kit.event("hire.sync", prep.hire, { reason: "config" }, { deadlineMs: CONTROL_DEADLINE_MS });
  const ex = await ctx.kit.send(
    { ...base, type: "conformance.probe", data: { note: "an event type kolta.bot/v1 does not define" } },
    { timeoutMs: ctx.timeoutMs, tamper: t('loại sự kiện "conformance.probe" không có trong v1', 'the event type "conformance.probe", which v1 does not have') },
  );
  if (!ok2xx(ex)) return fail([failure(ex, R.unknown)]);
  return ex.status === 204 ? pass() : pass(undefined, [t(`được nhận với ${ex.status}; §10 nói 204`, `accepted with ${ex.status}; §10 says 204`)]);
}

async function checkUnknownField(ctx: Ctx): Promise<Outcome> {
  const prep = await prepare(ctx);
  if ("outcome" in prep) return prep.outcome;
  const newer: Hire = { ...prep.hire, seq: 2 };
  ctx.kit.setHire(newer);
  const base = await ctx.kit.event("hire.sync", newer, { reason: "config" }, { deadlineMs: CONTROL_DEADLINE_MS });
  const event: RawEvent = { ...base, conformance_extra: { added_in: "v1.x" }, hire: { ...newer, conformance_extra: true }, data: { reason: "config", conformance_extra: 1 } };
  const ex = await ctx.kit.send(event, {
    timeoutMs: ctx.timeoutMs,
    tamper: t('thêm trường lạ "conformance_extra" ở gốc, trong hire và trong data', 'an unknown field "conformance_extra" at the top, in hire and in data'),
  });
  return ok2xx(ex) ? pass() : fail([failure(ex, R.unknown)]);
}

async function checkUnknownReason(ctx: Ctx): Promise<Outcome> {
  const prep = await prepare(ctx);
  if ("outcome" in prep) return prep.outcome;
  const newer: Hire = { ...prep.hire, seq: 2 };
  ctx.kit.setHire(newer);
  // Built as a valid event, then given a reason v1 does not list.
  const base = await ctx.kit.event("hire.sync", newer, { reason: "config" }, { deadlineMs: CONTROL_DEADLINE_MS });
  const ex = await ctx.kit.send(
    { ...base, data: { reason: "conformance_probe" } },
    { timeoutMs: ctx.timeoutMs, tamper: t('lý do hire.sync "conformance_probe" không có trong v1', 'the hire.sync reason "conformance_probe", which v1 does not list') },
  );
  return ok2xx(ex) ? pass() : fail([failure(ex, R.unknown)]);
}

async function checkMessage(ctx: Ctx): Promise<Outcome> {
  const prep = await prepare(ctx);
  if ("outcome" in prep) return prep.outcome;
  const tn = await turn(ctx, prep.hire, "message.created", messageData(HELLO));
  const failures = turnFailures(tn);
  if (failures.length > 0) return fail(failures, tn.ex.warnings);
  if (tn.events.length === 0) {
    const none = t(`không có sự kiện nào, inline hay qua Bot API, trong ${ctx.timeoutMs} ms`, `no event, inline or through the Bot API, within ${ctx.timeoutMs} ms`);
    // A 200 with no event is allowed (§6.1); 202 and 204 promise the Bot API (§5.2).
    if (tn.ex.status !== 200) return fail([{ sent: sentOf(tn.ex), received: receivedTurn(tn), rule: R.later, details: [none] }], tn.ex.warnings);
    const quiet = t(`${none.vi}, nên kit không kiểm tra được gì của lượt này. ${R.nothing.section}: "${R.nothing.text}"`, `${none.en}, so the kit could check nothing of this turn. ${R.nothing.section}: "${R.nothing.text}"`);
    return pass(t("200 không có sự kiện", "200 with no event"), [...tn.ex.warnings, quiet]);
  }
  return pass(answerMode(tn), tn.ex.warnings);
}

async function checkSay(ctx: Ctx): Promise<Outcome> {
  if (ctx.say.length === 0) return skip(t("không có tin nhắn --say nào", "no --say message given"));
  const prep = await prepare(ctx);
  if ("outcome" in prep) return prep.outcome;
  const failures: Failure[] = [];
  const warnings: Msg[] = [];
  const modes: Msg[] = [];
  for (const text of ctx.say) {
    const tn = await turn(ctx, prep.hire, "message.created", messageData(text));
    failures.push(...turnFailures(tn));
    warnings.push(...tn.ex.warnings);
    const mode = answerMode(tn);
    modes.push(t(`"${excerpt(text, 40)}": ${mode.vi}`, `"${excerpt(text, 40)}": ${mode.en}`));
  }
  return failures.length > 0 ? fail(failures, warnings) : pass(t(modes.map((m) => m.vi).join("; "), modes.map((m) => m.en).join("; ")), warnings);
}

async function checkRedelivery(ctx: Ctx): Promise<Outcome> {
  const prep = await prepare(ctx);
  if ("outcome" in prep) return prep.outcome;
  const first = await turn(ctx, prep.hire, "message.created", messageData(HELLO));
  if (first.doneMs === undefined) return skip(t("lần gửi đầu không có câu trả lời trọn vẹn (xem turn.message)", "the first delivery got no complete answer (see turn.message)"));
  const since = ctx.kit.log.length;
  const ex = await ctx.kit.send({ ...first.ex.event, attempt: 2 }, { timeoutMs: ctx.timeoutMs, tamper: t("gửi lại cùng sự kiện với attempt 2", "the same event sent again with attempt 2") });
  const window = watchMs(ctx, first);
  await sleep(window);
  const posted = answersPosted(ctx, prep.hire, since);
  const before = inlineEvents(first.ex);
  const again = inlineEvents(ex);
  const failures: Failure[] = [];
  if (!ok2xx(ex)) failures.push(failure(ex, R.redelivery, [t("lần gửi lại được trả lời 2xx, không làm lại việc", "a redelivery is answered 2xx, without redoing the work")]));
  else if (again !== undefined && !sameEvents(again, before)) {
    failures.push(failure(ex, R.redelivery, [t("câu trả lời lần hai khác lần đầu: bot đã làm lại việc", "the second answer differs from the first: the bot did the work again")]));
  }
  if (posted.length > 0) {
    const types = posted.map((r) => String(r.event.type)).join(", ");
    failures.push({
      sent: sentOf(ex),
      received: t(`${receivedOf(ex).vi}; rồi qua Bot API: ${types}`, `${receivedOf(ex).en}; then through the Bot API: ${types}`),
      rule: R.redelivery,
      details: [t(`bot trả lời lần thứ hai qua Bot API (kit theo dõi ${window} ms)`, `the bot answered a second time through the Bot API (the kit watched ${window} ms)`)],
    });
  }
  if (failures.length > 0) return fail(failures);
  if (again !== undefined) return pass(t("bot trả lời lại y hệt lần đầu; kit không thấy được bot có chạy lại việc hay không", "the bot answered again exactly as the first time; the kit cannot see whether it did the work again"));
  if (before === undefined) return pass(t(`không có gì qua Bot API trong ${window} ms`, `nothing through the Bot API within ${window} ms`));
  // Kolta redelivers because it did not get the first answer: answering without it leaves the owner with nothing.
  return pass(undefined, [
    t(`trả lời ${ex.status} không kèm câu trả lời lần đầu. ${R.verify.section}: lần gửi lại được "answers again without redoing the work"`, `answered ${ex.status} without the first answer. ${R.verify.section}: a redelivery is one "it answers again without redoing the work"`),
  ]);
}

async function checkCancel(ctx: Ctx): Promise<Outcome> {
  const prep = await prepare(ctx);
  if ("outcome" in prep) return prep.outcome;
  const tn = await turn(ctx, prep.hire, "message.created", messageData("Kể cho mình nghe một câu chuyện dài nhé."), { cutAfterFirst: true });
  if (!isStream(tn.ex)) return skip(t("bot không trả lời bằng stream", "the bot does not stream its answer"));
  if (!tn.ex.cut) return skip(t("stream đã xong trước khi kit kịp đóng kết nối", "the stream ended before the kit could close the connection"));
  // "Within a few seconds": what arrives during the first window is let go.
  await sleep(ctx.observeMs);
  const after = ctx.kit.log.length;
  await sleep(ctx.observeMs);
  const late = ctx.kit.log.slice(after).filter((r) => r.hireId === prep.hire.id && r.via === "api");
  if (late.length === 0) {
    return pass(
      t(
        `không có gì tới qua Bot API sau khi đóng kết nối; kit không thấy được bot có còn làm việc mà không gửi gì hay không`,
        "nothing came through the Bot API after the cut; the kit cannot see whether the bot kept working without posting",
      ),
    );
  }
  return fail([
    {
      sent: sentOf(tn.ex),
      received: t(
        `${receivedOf(tn.ex).vi}; ${late.length} sự kiện vẫn đến qua Bot API hơn ${ctx.observeMs} ms sau đó`,
        `${receivedOf(tn.ex).en}; ${late.length} events still came through the Bot API more than ${ctx.observeMs} ms later`,
      ),
      rule: R.stop,
      details: late.map((r) => same(String(r.event.type))),
    },
  ]);
}

async function checkDeadline(ctx: Ctx): Promise<Outcome> {
  const turnTimeoutMs = (ctx.manifest.service?.turn_timeout_s ?? 300) * 1000;
  const deadline = Math.min(turnTimeoutMs, Math.max(1000, Math.floor(ctx.timeoutMs / 2)));
  const prep = await prepare(ctx);
  if ("outcome" in prep) return prep.outcome;
  const tn = await turn(ctx, prep.hire, "message.created", messageData(HELLO), { deadlineMs: deadline });
  if (!accepted(tn.ex)) return fail([failure(tn.ex, R.answer)]);
  if (tn.doneMs === undefined || tn.doneMs > deadline) {
    const when = tn.doneMs === undefined ? t(`chưa xong sau ${ctx.timeoutMs} ms`, `not complete after ${ctx.timeoutMs} ms`) : t(`xong sau ${tn.doneMs} ms`, `complete after ${tn.doneMs} ms`);
    return fail([{ sent: sentOf(tn.ex), received: receivedTurn(tn), rule: R.deadline, details: [t(`${when.vi}; deadline_ms là ${deadline}`, `${when.en}; deadline_ms was ${deadline}`)] }]);
  }
  return pass(t(`xong sau ${tn.doneMs} ms, deadline_ms là ${deadline}`, `complete after ${tn.doneMs} ms, deadline_ms was ${deadline}`));
}

function viewQuery(view: string, filters: Record<string, string>, cursor: string | null): Record<string, unknown> {
  return { view, filters, search: "", sort: null, cursor, limit: 50 };
}

async function checkViews(ctx: Ctx): Promise<Outcome> {
  const views = ctx.manifest.ui?.views ?? [];
  if (views.length === 0) return skip(t("Manifest không có view", "the Manifest has no view"));
  const prep = await prepare(ctx);
  if ("outcome" in prep) return prep.outcome;
  const failures: Failure[] = [];
  let queries = 0;
  const query = async (view: View, filters: Record<string, string>, cursor: string | null, what: Msg) => {
    queries += 1;
    const ex = await ctx.kit.send(await ctx.kit.event("view.query", prep.hire, viewQuery(view.id, filters, cursor), { deadlineMs: QUERY_DEADLINE_MS }), {
      timeoutMs: ctx.timeoutMs,
      tamper: what,
    });
    if (ex.status !== 200 || ex.json === undefined) {
      // Kolta asks only for the Manifest's views, so a 404 (the bot does not serve it) breaks the Manifest's promise.
      const unserved = ex.status === 404 ? [t(`404: bot nói không phục vụ view "${view.id}", nhưng Manifest của nó khai báo view này`, `404: the bot says it does not serve view "${view.id}", which its Manifest declares`)] : [];
      failures.push(failure(ex, R.view, [...unserved, ...ex.problems]));
      return undefined;
    }
    const checked = checkViewQueryAnswer(ctx.manifest, view.id, ex.json);
    if (!checked.ok) {
      failures.push(failure(ex, R.cell, pointers(checked.errors)));
      return undefined;
    }
    return checked.value;
  };
  for (const view of views) {
    const first = await query(view, {}, null, t(`view "${view.id}", không lọc`, `view "${view.id}", no filter`));
    const filter = view.filters?.[0];
    const option = filter?.options[0];
    if (filter && option) {
      await query(view, { [filter.id]: option.value }, null, t(`view "${view.id}", lọc ${filter.id}=${option.value}`, `view "${view.id}", filter ${filter.id}=${option.value}`));
    }
    const next = first?.next_cursor;
    if (typeof next === "string") await query(view, {}, next, t(`view "${view.id}", cursor ${JSON.stringify(next)}`, `view "${view.id}", cursor ${JSON.stringify(next)}`));
  }
  return failures.length > 0 ? fail(failures) : pass(t(`${views.length} view, ${queries} truy vấn`, `${views.length} views, ${queries} queries`));
}

const isReport = (r: Recorded) => r.event.type === "report";

async function checkSchedule(ctx: Ctx): Promise<Outcome> {
  if (ctx.manifest.schedule?.trigger !== "schedule") return skip(t('Manifest không có schedule.trigger "schedule"', 'the Manifest\'s schedule.trigger is not "schedule"'));
  const prep = await prepare(ctx);
  if ("outcome" in prep) return prep.outcome;
  const runId = newId("run");
  const due = new Date();
  due.setUTCSeconds(0, 0);
  const data = { run_id: runId, option: prep.hire.schedule?.option ?? null, due_at: isoTime(due.getTime()), manual: false, missed: 0 };
  // §8: a report closes the run, and so does a 200 without one (a quiet run). After 202 or 204 the report is awaited.
  const logStart = ctx.kit.log.length;
  const tn = await turn(ctx, prep.hire, "schedule.due", data, { done: (events, ex) => ex.status === 200 || events.some(isReport) });
  const failures = turnFailures(tn);
  if (failures.length > 0) return fail(failures, tn.ex.warnings);
  // Inline and through the Bot API: the turn files both in the kit's log.
  const reportsSoFar = () => ctx.kit.log.slice(logStart).filter((r) => r.hireId === prep.hire.id && isReport(r));
  // A 200 closes the run at once, but a report posted after it still reaches the owner: watched for a while.
  if (tn.ex.status === 200 && reportsSoFar().length === 0) await ctx.kit.waitFor(() => reportsSoFar().length > 0, ctx.observeMs);
  const reports = reportsSoFar();
  const others = reports.filter((r) => r.event.run_id !== runId);
  if (others.length > 0) {
    const details = others.map((r) =>
      r.event.run_id === undefined
        ? t(`một report không có run_id; schedule.due mang run_id ${runId}`, `a report without run_id; schedule.due carried run_id ${runId}`)
        : t(`một report với run_id ${JSON.stringify(r.event.run_id)}; schedule.due mang run_id ${runId}`, `a report with run_id ${JSON.stringify(r.event.run_id)}; schedule.due carried run_id ${runId}`),
    );
    return fail([{ sent: sentOf(tn.ex), received: receivedTurn(tn), rule: R.report, details }], tn.ex.warnings);
  }
  if (reports.length > 0) return pass(t(`report cùng run_id sau ${tn.doneMs} ms`, `a report with the same run_id after ${tn.doneMs} ms`), tn.ex.warnings);
  if (tn.ex.status === 200) {
    return pass(t('quiet run: 200 không có report, Kolta đóng lượt chạy ngay là "không có gì mới"', 'quiet run: 200 without a report, which closes the run at once as "nothing new"'), tn.ex.warnings);
  }
  // §8 lets an hour of silence after 202/204 close the run as "nothing new" too, so this is no failure; the kit
  // cannot wait the hour, and cannot tell it from a report that never comes.
  const silent = t(
    `không có report nào với run_id ${runId} trong ${ctx.timeoutMs} ms ("no report"); kit không chờ được một giờ như Kolta. Lượt chạy không có gì để báo thì trả lời 200 không kèm report để Kolta đóng ngay. ${R.quiet.section}: "${R.quiet.text}"`,
    `no report with run_id ${runId} within ${ctx.timeoutMs} ms ("no report"); the kit cannot wait the hour Kolta does. A run with nothing to tell answers 200 without a report, which closes it at once. ${R.quiet.section}: "${R.quiet.text}"`,
  );
  return pass(t(`${tn.ex.status} rồi im lặng: Kolta đóng lượt chạy sau một giờ là "không có gì mới"`, `${tn.ex.status}, then silence: Kolta closes the run after an hour as "nothing new"`), [...tn.ex.warnings, silent]);
}

function cardsOf(event: RawEvent): Array<Record<string, unknown>> {
  return Array.isArray(event.cards) ? event.cards.filter(isRecord) : [];
}

function firstButton(card: Record<string, unknown>): Record<string, unknown> | undefined {
  return Array.isArray(card.buttons) ? card.buttons.find(isRecord) : undefined;
}

async function checkCardAction(ctx: Ctx): Promise<Outcome> {
  // A card from an event that does not validate could carry ids Kolta never sends back.
  const holder = ctx.kit.log.find(
    (r) => r.messageId !== undefined && ctx.kit.hire(r.hireId)?.status === "active" && cardsOf(r.event).some((c) => firstButton(c)) && validateBotEvent(r.event).ok,
  );
  const hire = holder && ctx.kit.hire(holder.hireId);
  const card = holder && cardsOf(holder.event).find((c) => firstButton(c));
  const button = card && firstButton(card);
  if (!holder?.messageId || !hire || !card || !button) return skip(t("chưa có câu trả lời nào có thẻ kèm nút", "no earlier answer had a card with buttons"));
  const data = { message_id: holder.messageId, card_id: card.id, button_id: button.id, ...(typeof button.value === "string" && { value: button.value }) };
  const tn = await turn(ctx, hire, "card.action", data, { waitMs: ctx.observeMs });
  const failures = turnFailures(tn);
  return failures.length > 0 ? fail(failures, tn.ex.warnings) : pass(t(`bấm "${String(button.id)}" của thẻ "${String(card.id)}"`, `pressed "${String(button.id)}" of card "${String(card.id)}"`), tn.ex.warnings);
}

async function checkActions(ctx: Ctx): Promise<Outcome> {
  const { kit } = ctx;
  const badBodies = kit.calls.filter((c) => (c.route === "POST hires/:id/actions" || c.route === "POST actions/:id/result") && (c.status === 422 || c.status === 409));
  if (kit.proposals.length === 0 && badBodies.length === 0) return skip(t("bot không đề xuất hành động nào trong lần chạy", "the bot proposed no action during the run"));
  const failures: Failure[] = badBodies.map((c) => ({
    sent: same(`${c.method} ${c.path}`),
    received: same(`${c.status} ${c.error ?? ""}`),
    rule: c.refusedAs === "connection_action" ? R.viaConnection : c.refusedAs === "idempotency_conflict" ? R.idempotency : R.strict,
    details: c.invalid ? pointers(c.invalid) : [same("the body is not JSON")],
  }));
  for (const p of kit.proposals) {
    const sent = same(`POST /bot/v1/hires/${p.hireId}/actions ${excerpt(JSON.stringify(p.request), 200)}`);
    const received = same(`200 ${JSON.stringify(p.response)}`);
    if (p.response.reason === "unknown_action") {
      failures.push({ sent, received, rule: R.actionId, details: [t(`"${p.request.action}" không phải id của hành động nào trong Manifest`, `"${p.request.action}" is not the id of an action in the Manifest`)] });
    } else if (p.response.reason === "invalid_params") {
      const details = [
        ...(p.missing ?? []).map((m) => t(`thiếu tham số bắt buộc "${m}"`, `the required param "${m}" is missing`)),
        ...(p.badAmount === undefined ? [] : [t(`"${p.badAmount}" không phải số ≥ 0`, `"${p.badAmount}" is not a number of at least 0`)]),
      ];
      failures.push({ sent, received, rule: p.badAmount === undefined ? R.params : R.amount, details });
    }
  }
  let note: Msg | undefined;
  // Only via "bot" actions are recorded (a connection action is refused with 422), so `approved` goes to one of them (§7.3).
  const asked = kit.proposals.find((p) => p.response.decision === "ask" && p.response.action_id !== null);
  const record = asked?.response.action_id ? kit.actions.get(asked.response.action_id) : undefined;
  const hire = record && kit.hire(record.hireId);
  if (record && hire?.status === "active") {
    record.status = "approved";
    const action = { id: record.id, action: record.action.id, status: "approved", params: record.request.params, edited: [], decided_by: "owner", decided_at: isoTime(), result: null };
    const tn = await turn(ctx, hire, "action.resolved", { action }, { done: () => record.results.length > 0 });
    failures.push(...turnFailures(tn));
    if (record.results.length === 0 && accepted(tn.ex)) {
      const why = t(`không có POST /actions/${record.id}/result trong ${ctx.timeoutMs} ms`, `no POST /actions/${record.id}/result within ${ctx.timeoutMs} ms`);
      failures.push({ sent: sentOf(tn.ex), received: receivedTurn(tn), rule: R.result, details: [why] });
    }
    note = t(`kit trả lời "ask" cho "${record.action.id}", rồi gửi action.resolved approved`, `the kit answered "ask" to "${record.action.id}", then sent action.resolved approved`);
  }
  for (const a of kit.actions.values()) {
    for (const r of a.results) {
      if (r.whileStatus === "pending") {
        failures.push({ sent: same(`POST /bot/v1/actions/${a.id}/result ${excerpt(JSON.stringify(r.body), 200)}`), received: t("hành động vẫn đang chờ chủ duyệt", "the action was still waiting for the owner"), rule: R.askNothing, details: [] });
      }
    }
  }
  const outcome = failures.length > 0 ? fail(failures) : pass(note);
  return { ...outcome, required: true };
}

async function checkApiSignature(ctx: Ctx): Promise<Outcome> {
  const { calls } = ctx.kit;
  if (calls.length === 0) return pass(t("bot không gọi Bot API lần nào", "the bot made no Bot API call"));
  const bad = calls.filter((c) => c.refused !== undefined);
  if (bad.length === 0) return pass(t(`${calls.length} lời gọi, tất cả xác minh được`, `${calls.length} calls, all verified`));
  return fail(
    bad.map((c) => ({
      sent: same(`${c.method} ${c.path} (Kolta-Request-Id ${c.requestId ?? "?"})`),
      received: same(`401 {"error":"${c.refused}"}${c.refusedDetail ? ` (${c.refusedDetail})` : ""}`),
      rule: c.refused === "unknown_key" ? R.keyOnBot : R.verify,
      details: c.refused === "replayed" ? [t("request id này đã được dùng", "this request id was used before")] : [],
    })),
  );
}

async function checkApiEvents(ctx: Ctx): Promise<Outcome> {
  const posts = ctx.kit.calls.filter((c) => c.route === "POST hires/:id/events" && c.refused === undefined);
  // Refused before its route was read, so it has none.
  const oversized = ctx.kit.calls.filter((c) => c.status === 413);
  if (posts.length === 0 && oversized.length === 0) return pass(t("bot không gửi sự kiện nào qua Bot API", "the bot posted no event through the Bot API"));
  const failures: Failure[] = oversized.map((c) => ({ sent: same(`${c.method} ${c.path}`), received: same("413 too_large"), rule: R.size, details: [] }));
  for (const c of posts) {
    if (c.status === 422) failures.push({ sent: same(`${c.method} ${c.path}`), received: same(`422 ${c.error ?? ""}`), rule: R.strict, details: c.invalid ? pointers(c.invalid) : [same("the body is not JSON")] });
    if (c.status === 404) failures.push({ sent: same(`${c.method} ${c.path}`), received: same("404 not_found"), rule: R.statuses, details: [t("không phải hire của bot này", "not this bot's hire")] });
  }
  const missing = ctx.kit.log.filter((r) => r.via === "api" && r.event.id === undefined).length;
  const warnings = missing === 0 ? [] : [t(`${missing} sự kiện không có id (nên có: ${R.eventId.section})`, `${missing} events without an id (recommended: ${R.eventId.section})`)];
  return failures.length > 0 ? fail(failures, warnings) : pass(t(`${posts.length} lần gửi`, `${posts.length} posts`), warnings);
}

// ---------- the list ----------

export interface CheckInfo {
  id: string;
  section: string;
  /** Default; actions.ids becomes required once the bot proposes an action. */
  required: boolean;
  title: Msg;
}

interface CheckDef extends CheckInfo {
  run: (ctx: Ctx) => Promise<Outcome>;
}

const DEFS: CheckDef[] = [
  { id: "manifest.valid", section: "§3", required: true, title: t("Manifest qua validateManifest", "the Manifest passes validateManifest"), run: async () => pass() },
  { id: "ping", section: "§5.1", required: true, title: t("ping có chữ ký được trả lời 2xx", "a signed ping is answered 2xx"), run: checkPing },
  {
    id: "sig.bad",
    section: "§4",
    required: true,
    title: t("chữ ký sai → 401 bad_signature", "a wrong signature → 401 bad_signature"),
    run: (ctx) =>
      refusedPing(ctx, "bad_signature", R.verify, async () => ({
        options: {
          headers: (h) => ({ ...h, "Kolta-Signature": flip(h["Kolta-Signature"] ?? "") }),
          tamper: t("một ký tự của chữ ký bị đổi", "one character of the signature changed"),
        },
      })),
  },
  {
    id: "sig.stale",
    section: "§4",
    required: true,
    title: t("Kolta-Timestamp lệch 600 s, quá khứ hay tương lai → 401 stale", "a Kolta-Timestamp 600 s off, past or future → 401 stale"),
    run: async (ctx) => {
      const outcomes: Outcome[] = [];
      for (const [offset, vi, en] of [
        [-600, "Kolta-Timestamp cũ 600 s (giới hạn 300 s)", "Kolta-Timestamp 600 s old (the limit is 300 s)"],
        [600, "Kolta-Timestamp sớm 600 s (giới hạn 300 s)", "Kolta-Timestamp 600 s ahead (the limit is 300 s)"],
      ] as const) {
        outcomes.push(await refusedPing(ctx, "stale", R.verify, async () => ({ options: { timestamp: Math.floor(Date.now() / 1000) + offset, tamper: t(vi, en) } })));
      }
      const failures = outcomes.flatMap((o) => o.failures ?? []);
      const warnings = outcomes.flatMap((o) => o.warnings ?? []);
      return failures.length > 0 ? fail(failures, warnings) : pass(undefined, warnings);
    },
  },
  {
    id: "sig.unknown-key",
    section: "§4",
    required: true,
    title: t("khoá không có trong JWKS → 401 unknown_key", "a key not in the JWKS → 401 unknown_key"),
    run: (ctx) =>
      refusedPing(ctx, "unknown_key", R.verify, async () => ({
        options: { key: await generateKeyPair(), tamper: t("ký bằng một khoá không có trong JWKS của Kolta", "signed with a key that is not in Kolta's JWKS") },
      })),
  },
  {
    id: "sig.wrong-target",
    section: "§4",
    required: true,
    title: t("ký đúng cho bot khác → 401 bad_signature", "correctly signed for another bot → 401 bad_signature"),
    run: (ctx) => {
      const other = ctx.kit.botId === "conformance-other" ? "conformance-another" : "conformance-other";
      return refusedPing(ctx, "bad_signature", R.target, async (event) => ({
        event: { ...event, bot: { id: other, version: ctx.manifest.bot.version } },
        options: { target: botTarget(other), tamper: t(`ký đúng nhưng cho bot "${other}" (target bot:${other})`, `correctly signed, but for bot "${other}" (target bot:${other})`) },
      }));
    },
  },
  {
    id: "sig.tampered-body",
    section: "§4",
    required: true,
    title: t("thân bị sửa sau khi ký → 401 bad_signature", "a body changed after signing → 401 bad_signature"),
    run: (ctx) =>
      refusedPing(ctx, "bad_signature", R.digest, async (event) => ({
        options: {
          sendBody: JSON.stringify({ ...event, time: isoTime(Date.now() - 60_000) }),
          tamper: t("trường time bị sửa sau khi ký", "the time field changed after signing"),
        },
      })),
  },
  { id: "sig.replay", section: "§4", required: true, title: t("cùng request id, thân khác: không xử lý hai lần", "the same request id on another body is not processed twice"), run: checkReplay },
  { id: "hire.sync.created", section: "§5.1", required: true, title: t("hire.sync created được nhận", "hire.sync created is accepted"), run: checkSyncCreated },
  { id: "hire.sync.order", section: "§5.3", required: true, title: t("seq 5 rồi seq 3: không dùng trạng thái cũ", "seq 5 then seq 3: the older state is not used"), run: checkSyncOrder },
  {
    id: "hire.sync.ended",
    section: "§5.3",
    required: true,
    title: t("hire.sync ended được nhận; gửi gì sau đó là cảnh báo", "hire.sync ended is accepted; posting after it is a warning"),
    run: checkSyncEnded,
  },
  { id: "unknown.event", section: "§10", required: true, title: t("loại sự kiện lạ → 204 (hoặc 2xx)", "an unknown event type → 204 (or any 2xx)"), run: checkUnknownEvent },
  { id: "unknown.field", section: "§10", required: true, title: t("trường lạ: vẫn xử lý bình thường", "an unknown field: processed normally"), run: checkUnknownField },
  { id: "unknown.reason", section: "§10", required: true, title: t("lý do hire.sync lạ → 2xx", "an unknown hire.sync reason → 2xx"), run: checkUnknownReason },
  { id: "turn.message", section: "§5.2", required: true, title: t("message.created được trả lời đúng luật", "message.created is answered by the rules"), run: checkMessage },
  { id: "turn.redelivery", section: "§5.3", required: true, title: t("gửi lại với attempt 2: không trả lời lần hai", "redelivered with attempt 2: no second answer"), run: checkRedelivery },
  { id: "turn.cancel", section: "§5.3", required: false, title: t("đóng stream giữa chừng: bot dừng", "closing a stream mid-way stops the bot"), run: checkCancel },
  { id: "turn.deadline", section: "§5", required: false, title: t("trả lời xong trong deadline_ms", "the answer completes within deadline_ms"), run: checkDeadline },
  { id: "views", section: "§5.2", required: true, title: t("view.query khớp view trong Manifest", "view.query answers match the Manifest's views"), run: checkViews },
  { id: "schedule.due", section: "§8", required: false, title: t("schedule.due → report cùng run_id, hoặc lượt chạy im lặng", "schedule.due → a report with the same run_id, or a quiet run"), run: checkSchedule },
  { id: "turn.say", section: "§5.2", required: true, title: t("mỗi tin nhắn --say được trả lời đúng luật", "every --say message is answered by the rules"), run: checkSay },
  { id: "card.action", section: "§5.1", required: false, title: t("bấm nút đầu tiên của một thẻ: được nhận", "pressing a card's first button is accepted"), run: checkCardAction },
  { id: "actions.ids", section: "§7.2", required: false, title: t("hành động đề xuất có trong Manifest, params hợp lệ", "proposed actions exist in the Manifest, with valid params"), run: checkActions },
  { id: "botapi.signature", section: "§4", required: true, title: t("mọi lời gọi Bot API ký đúng, không lặp request id", "every Bot API call is signed right, no request id reused"), run: checkApiSignature },
  { id: "botapi.events", section: "§6.1", required: true, title: t("mọi sự kiện gửi qua Bot API đều hợp lệ", "every event posted to the Bot API is valid"), run: checkApiEvents },
];

export const CHECKS: readonly CheckInfo[] = DEFS.map(({ id, section, required, title }) => ({ id, section, required, title }));

function selection(only: readonly string[] | undefined, skipped: readonly string[] | undefined): (id: string) => boolean {
  const ids = new Set(DEFS.map((d) => d.id));
  for (const id of [...(only ?? []), ...(skipped ?? [])]) if (!ids.has(id)) throw new Error(`unknown check id "${id}"; known: ${[...ids].join(", ")}`);
  return (id) => (only === undefined || only.length === 0 || only.includes(id)) && !(skipped ?? []).includes(id);
}

function result(def: CheckInfo, outcome: Outcome, durationMs: number): CheckResult {
  return {
    id: def.id,
    section: def.section,
    required: outcome.required ?? def.required,
    title: def.title,
    status: outcome.status,
    ...(outcome.note && { note: outcome.note }),
    warnings: outcome.warnings ?? [],
    failures: outcome.failures ?? [],
    durationMs,
  };
}

function botOf(manifest: unknown): Report["bot"] {
  const bot = isRecord(manifest) ? manifest.bot : undefined;
  return isRecord(bot) && typeof bot.id === "string" && typeof bot.version === "string" ? { id: bot.id, version: bot.version } : null;
}

/**
 * Plays Kolta against the bot at `botUrl`: validates the Manifest, starts the
 * mock (JWKS and Bot API), calls `ready`, runs every selected check in order
 * and closes the mock. manifest.valid always runs: the kit cannot play a hire
 * of a Manifest Kolta would refuse. Throws only on an unknown check id,
 * `answers` the Manifest's setup refuses, a bot key the kit cannot use, or a
 * `botUrl` function that throws.
 */
export async function runConformance(options: ConformanceOptions): Promise<Report> {
  const started = Date.now();
  const selected = selection(options.only, options.skip);
  // Known at once, or once the botUrl function answered.
  let botUrl = typeof options.botUrl === "string" ? options.botUrl : "";
  const report = (results: CheckResult[], koltaUrl: string, kitErrors: string[]): Report => ({
    protocol: "kolta.bot/v1",
    bot: botOf(options.manifest),
    botUrl,
    koltaUrl,
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    results,
    // A check the kit itself broke proves nothing, so the run cannot count as passed.
    ok: !results.some((r) => r.status === "fail" && r.required) && kitErrors.length === 0,
    kitErrors,
  });
  const [manifestDef, ...rest] = DEFS;
  if (!manifestDef) throw new Error("no checks");
  const valid = validateManifest(options.manifest);
  if (!valid.ok) {
    const failed = result(
      manifestDef,
      fail([{ sent: t("Manifest đọc từ tệp", "the Manifest read from the file"), received: same(`${valid.errors.length} errors`), rule: R.manifest, details: pointers(valid.errors) }]),
      Date.now() - started,
    );
    const why = t("Manifest không hợp lệ: Kolta sẽ từ chối nó, nên kit không chạy tiếp", "the Manifest is not valid: Kolta would refuse it, so the kit goes no further");
    return report([failed, ...rest.map((def) => result(def, skip(why), 0))], "", []);
  }
  const manifest = valid.value;
  const answers = hireAnswers(manifest, options.answers);
  if (!answers.ok) throw new Error(`answers: the Manifest's setup refuses them: ${answers.errors.map((e) => `${e.at || "/"} ${e.message}`).join("; ")}`);
  const kit = await MockKolta.start({
    manifest,
    botJwk: options.botJwk,
    ...(botUrl !== "" && { botUrl }),
    ...(options.answers !== undefined && { answers: options.answers }),
    ...(options.port !== undefined && { port: options.port }),
    ...(options.host !== undefined && { host: options.host }),
    ...(options.publicUrl !== undefined && { publicUrl: options.publicUrl }),
  });
  const results: CheckResult[] = [result(manifestDef, pass(), Date.now() - started)];
  try {
    if (typeof options.botUrl === "function") {
      botUrl = await options.botUrl(kit.url);
      kit.botUrl = botUrl;
    }
    await options.ready?.(kit.url);
    const ctx: Ctx = { kit, manifest, timeoutMs: options.timeoutMs ?? 30_000, observeMs: options.observeMs ?? 3_000, say: options.say ?? [] };
    for (const def of rest) {
      const t0 = Date.now();
      let outcome: Outcome;
      if (!selected(def.id)) {
        outcome = skip(t("không được chọn (--only / --skip)", "not selected (--only / --skip)"));
      } else if (ctx.unreachable) {
        outcome = skip(t(`bot không trả lời ping: ${ctx.unreachable.vi}`, `the bot did not answer ping: ${ctx.unreachable.en}`));
      } else {
        try {
          outcome = await def.run(ctx);
        } catch (error) {
          kit.kitErrors.push(`${def.id}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
          outcome = skip(t("bộ kiểm tra gặp lỗi, xem cuối báo cáo", "the kit itself failed, see the end of the report"));
        }
      }
      results.push(result(def, outcome, Date.now() - t0));
    }
  } finally {
    await kit.close();
  }
  return report(results, kit.url, kit.kitErrors);
}
