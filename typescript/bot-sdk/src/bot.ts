// A bot service as one fetch handler: verifies what Kolta sends (§4), reads it
// leniently (§10), runs the handler at most once per event id (§5.3) and
// answers inline, as JSON or as a stream (§5.2).
import { BOT_ID_PATTERN, botTarget, isPrivateJwk, verifyRequest, type VerifyError } from "@koltahq/contract/signature";
// The readers compile nothing at run time, so the SDK runs where code generation from strings is forbidden.
import { parseEvent, parseJwks } from "@koltahq/contract/receive";
import type {
  BotEvent,
  EventType,
  Hire,
  HireToken,
  Jwks,
  PrivateJwk,
  PublicJwk,
  ReceivedEvent,
  ValidationError,
  ViewActionAnswer,
  ViewQueryAnswer,
} from "@koltahq/contract";
import { KoltaClient, systemClock, type Clock, type FetchLike, type HireClient } from "./client.js";
import { checkOutgoing } from "./events.js";

const MAX_BODY_BYTES = 1024 * 1024;
/** §5.2 allows 60 s of silence; a comment every 15 s keeps proxies and Kolta patient. */
const KEEPALIVE_MS = 15_000;
const SEEN_TTL_MS = 15 * 60_000;
/** §4: refetch Kolta's keys on an unknown kid, at most once a minute, counted from the last fetch that worked. */
const JWKS_REFETCH_MS = 60_000;
/** After a failed fetch: soon enough that Kolta's next attempt of the same event finds the keys. */
const JWKS_RETRY_MS = 5_000;
/** A Kolta that does not answer must not hold every event. */
const JWKS_TIMEOUT_MS = 5_000;

type Awaitable<T> = T | Promise<T>;
type Received<T extends EventType> = Extract<ReceivedEvent, { type: T }>;

/** Every event type but ping: these carry a hire and a token. */
export type HireEventType = Exclude<EventType, "ping">;
export type TurnEventType = "message.created" | "card.action" | "action.resolved" | "schedule.due";

export interface EventContext<T extends HireEventType> {
  event: Received<T>;
  hire: Hire;
  data: Received<T>["data"];
  /** The hire token for the MCP Gateway (§9). */
  token: HireToken;
  /** The Bot API, bound to this hire. */
  kolta: HireClient;
  /** Aborted when Kolta closes the connection: the owner pressed Stop, or Kolta gave up on this attempt. */
  signal: AbortSignal;
}

/** Nothing (204), or bot events answered inline as JSON. */
export type TurnAnswer = void | readonly BotEvent[];
/** An async generator streams its events as they come (text/event-stream). */
export type TurnHandler<T extends TurnEventType> = (context: EventContext<T>) => Awaitable<TurnAnswer> | AsyncIterable<BotEvent>;

export interface Handlers {
  onHireSync?: (context: EventContext<"hire.sync">) => Awaitable<void>;
  onMessage?: TurnHandler<"message.created">;
  onCardAction?: TurnHandler<"card.action">;
  onActionResolved?: TurnHandler<"action.resolved">;
  onScheduleDue?: TurnHandler<"schedule.due">;
  /** null: the bot does not serve this view, answered 404 (§5.2). */
  onViewQuery?: (context: EventContext<"view.query">) => Awaitable<ViewQueryAnswer | null>;
  /** null: the bot does not serve this view, answered 404 (§5.2). */
  onViewAction?: (context: EventContext<"view.action">) => Awaitable<ViewActionAnswer | null>;
}

/** An answer as sent, kept to answer a redelivery with. */
export interface RecordedAnswer {
  status: number;
  /** JSON text. */
  body?: string;
}

export interface SeenRecord {
  /** The highest attempt accepted for this event id. */
  attempt: number;
  /** Set once the event was handled. */
  answer?: RecordedAnswer;
}

/** Event ids already accepted. Keep a record at least 15 minutes. */
export interface SeenStore {
  get(eventId: string): Awaitable<SeenRecord | undefined>;
  set(eventId: string, record: SeenRecord): Awaitable<void>;
}

/** The highest hire.seq seen per hire (§5.3). */
export interface HireSeqStore {
  /** Records `seq` and answers true, or answers false when a higher seq was seen for this hire. Atomic in a shared store. */
  advance(hireId: string, seq: number): Awaitable<boolean>;
}

export interface BotOptions {
  botId: string;
  /** The bot's private JWK, with its kid: `kolta-bot keygen` prints one, ML-DSA-65. */
  key: PrivateJwk;
  kolta: {
    /** Kolta's base URL. Its keys are read from <url>/.well-known/jwks.json. */
    url: string;
    /** Kolta's public keys, instead of fetching them (tests). */
    jwks?: Jwks;
    fetch?: FetchLike;
  };
  handlers?: Handlers;
  /** In memory by default: a bot on several instances shares one store. */
  seen?: SeenStore;
  /** In memory by default. */
  hireSeq?: HireSeqStore;
  /** A handler that threw, an invalid answer, a store or JWKS failure. console.error by default. */
  onError?: (error: unknown, event?: ReceivedEvent) => void;
  clock?: Clock;
}

export interface Bot {
  /** The one entry point: give it every request to the bot's URL. Needs no `this`. */
  readonly fetch: (request: Request) => Promise<Response>;
  /** The Bot API, for work outside a handler. */
  readonly kolta: KoltaClient;
}

type Reply = RecordedAnswer | { stream: AsyncIterable<BotEvent> };

interface Run {
  attempt: number;
  /** The answer, or undefined when the handler threw or its stream was cut. Never rejects. */
  outcome: Promise<RecordedAnswer | undefined>;
}

class KeysUnavailable extends Error {}

/**
 * Thrown by a handler to answer Kolta with this status instead of an answer
 * (§5.2): 409 when the bot does not know the hire (Kolta sends hire.sync and
 * retries), 429 or 5xx to be retried (`retryAfterS` is sent as Retry-After),
 * another 4xx for a permanent failure. Nothing is kept, so a redelivery runs
 * the handler again. A generator cannot use it: its 200 went out before it ran.
 */
export class StatusError extends Error {
  override readonly name = "StatusError";
  readonly status: number;
  /** The `error` of the answer's body. */
  readonly code: string;
  /** The `message` of the answer's body, when given. */
  readonly detail: string | undefined;
  readonly retryAfterS: number | undefined;

  constructor(status: number, code: string, options: { message?: string; retryAfterS?: number } = {}) {
    // 401 belongs to the SDK's own signature check.
    if (!(Number.isInteger(status) && status >= 400 && status <= 599 && status !== 401)) throw new RangeError(`status must be a 4xx or 5xx other than 401, got ${status}`);
    const after = options.retryAfterS;
    if (after !== undefined && !(Number.isSafeInteger(after) && after >= 0)) throw new RangeError(`retryAfterS must be whole seconds, got ${after}`);
    super(options.message ?? `${status} ${code}`);
    this.status = status;
    this.code = code;
    this.detail = options.message;
    this.retryAfterS = after;
  }
}

const NO_CONTENT: RecordedAnswer = { status: 204 };
const JSON_HEADERS = { "Content-Type": "application/json" };
const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  // nginx would otherwise buffer the stream.
  "X-Accel-Buffering": "no",
};
const utf8 = new TextEncoder();

function ok(value: unknown): RecordedAnswer {
  return { status: 200, body: JSON.stringify(value) };
}

function failure(status: number, error: string, message?: string): RecordedAnswer {
  return { status, body: JSON.stringify(message === undefined ? { error } : { error, message }) };
}

/** §5.2: a bot that does not serve the view answers 404. */
const NO_SUCH_VIEW = failure(404, "unknown_view");

function toResponse(answer: RecordedAnswer, headers: Record<string, string> = {}): Response {
  return new Response(answer.body ?? null, { status: answer.status, headers: answer.body === undefined ? headers : { ...JSON_HEADERS, ...headers } });
}

function unauthorized(error: VerifyError): Response {
  return toResponse(failure(401, error));
}

function describe(errors: readonly ValidationError[]): string {
  return errors.map((e) => `${e.at} ${e.message}`).join("; ");
}

function isAsyncIterable(value: unknown): value is AsyncIterable<BotEvent> {
  return typeof value === "object" && value !== null && typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function";
}

async function turn<T extends TurnEventType>(handler: TurnHandler<T> | undefined, context: EventContext<T>): Promise<Reply> {
  if (!handler) return NO_CONTENT;
  const out = handler(context);
  if (isAsyncIterable(out)) return { stream: out };
  const events = await out;
  if (!events) return NO_CONTENT;
  if (!Array.isArray(events)) throw new TypeError("a turn handler returns nothing, an array of bot events, or an async generator of them");
  const event: ReceivedEvent = context.event;
  await checkOutgoing("validateEventBatch", { events }, `the answer to ${event.type}`);
  return ok({ events });
}

/** The body, or undefined when it is over the limit. */
async function readBody(request: Request): Promise<Uint8Array | undefined> {
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY_BYTES) return undefined;
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

// ponytail: bounded by count and bytes, so under heavy load an id can be forgotten before 15 minutes and a redelivery
// runs the handler again; a bot that cannot afford that plugs in a shared store.
function memorySeen(clock: Clock, maxEntries = 10_000, maxBytes = 16 * 1024 * 1024): SeenStore {
  const entries = new Map<string, { record: SeenRecord; at: number; bytes: number }>();
  let bytes = 0;
  const drop = (id: string) => {
    const entry = entries.get(id);
    if (entry === undefined) return;
    bytes -= entry.bytes;
    entries.delete(id);
  };
  return {
    get(id) {
      const entry = entries.get(id);
      if (entry !== undefined && clock.now() - entry.at > SEEN_TTL_MS) {
        drop(id);
        return undefined;
      }
      return entry?.record;
    },
    set(id, record) {
      drop(id);
      const size = record.answer?.body?.length ?? 0;
      entries.set(id, { record, at: clock.now(), bytes: size });
      bytes += size;
      // A Map iterates in insertion order and set() re-inserts, so the first entries are the oldest.
      for (const [oldest, entry] of entries) {
        const expired = clock.now() - entry.at > SEEN_TTL_MS;
        if (oldest === id || (!expired && entries.size <= maxEntries && bytes <= maxBytes)) break;
        drop(oldest);
      }
    },
  };
}

// ponytail: the oldest hires are forgotten past 100k, after which a stale hire.sync of one of them would pass.
function memoryHireSeq(maxHires = 100_000): HireSeqStore {
  const highest = new Map<string, number>();
  return {
    advance(hireId, seq) {
      const seen = highest.get(hireId);
      if (seen !== undefined && seq < seen) return false;
      highest.delete(hireId);
      highest.set(hireId, seq);
      for (const oldest of highest.keys()) {
        if (highest.size <= maxHires) break;
        highest.delete(oldest);
      }
      return true;
    },
  };
}

function koltaKeys(base: string, fetchFn: FetchLike, clock: Clock, jwks: Jwks | undefined): (kid: string) => Promise<PublicJwk | undefined> {
  if (jwks !== undefined) return async (kid) => jwks.keys.find((k) => k.kid === kid);
  const url = `${base}/.well-known/jwks.json`;
  let keys = new Map<string, PublicJwk>();
  let fetchedAt = Number.NEGATIVE_INFINITY;
  let failedAt = Number.NEGATIVE_INFINITY;
  let lastFailure: unknown;
  let loading: Promise<void> | undefined;
  const read = async (signal: AbortSignal) => {
    const response = await fetchFn(new Request(url, { headers: { Accept: "application/json" }, signal }));
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    const parsed = parseJwks(await response.json());
    if (!parsed.ok) throw new Error(`${url} does not parse: ${describe(parsed.errors)}`);
    return new Map(parsed.value.keys.map((k) => [k.kid, k]));
  };
  const load = async () => {
    const abort = new AbortController();
    let timer: unknown;
    // Raced as well as aborted, so a fetch that ignores its signal cannot hold the events either.
    const timeout = new Promise<never>((_, reject) => {
      timer = clock.setTimeout(() => {
        reject(new Error(`${url} did not answer within ${JWKS_TIMEOUT_MS} ms`));
        abort.abort();
      }, JWKS_TIMEOUT_MS);
    });
    try {
      keys = await Promise.race([read(abort.signal), timeout]);
      fetchedAt = clock.now();
      lastFailure = undefined;
    } catch (error) {
      lastFailure = error;
      failedAt = clock.now();
    } finally {
      clock.clearTimeout(timer);
    }
  };
  return async (kid) => {
    if (!keys.has(kid)) {
      const now = clock.now();
      const due = lastFailure === undefined ? now - fetchedAt >= JWKS_REFETCH_MS : now - failedAt >= JWKS_RETRY_MS;
      if (loading === undefined && due) {
        loading = load().finally(() => {
          loading = undefined;
        });
      }
      await loading;
    }
    const key = keys.get(kid);
    // Kolta could not be asked: a 503 lets it retry, where unknown_key would lose the event.
    if (key === undefined && lastFailure !== undefined) throw new KeysUnavailable("Kolta's JWKS could not be read", { cause: lastFailure });
    return key;
  };
}

export function createBot(options: BotOptions): Bot {
  const { botId, key } = options;
  if (!BOT_ID_PATTERN.test(botId)) throw new Error(`botId "${botId}" is not a bot id (${BOT_ID_PATTERN.source})`);
  if (!isPrivateJwk(key)) {
    throw new Error("key must be the bot's private ML-DSA-65 JWK with its kid (kolta-bot keygen prints one)");
  }
  const clock = options.clock ?? systemClock;
  const fetchFn = options.kolta.fetch ?? ((request: Request) => fetch(request));
  const base = options.kolta.url.replace(/\/+$/, "");
  const kolta = new KoltaClient({ botId, key, url: base, fetch: fetchFn, clock });
  const handlers = options.handlers ?? {};
  const seen = options.seen ?? memorySeen(clock);
  const hireSeq = options.hireSeq ?? memoryHireSeq();
  const resolveKey = koltaKeys(base, fetchFn, clock, options.kolta.jwks);
  const target = botTarget(botId);
  const runs = new Map<string, Run>();
  /** The end of the last onHireSync run queued per hire. */
  const syncs = new Map<string, Promise<void>>();

  /** onHireSync runs of one hire, one after the other, in the order they arrived. */
  function inOrder(hireId: string, work: () => Promise<void>): Promise<void> {
    const run = (syncs.get(hireId) ?? Promise.resolve()).then(work);
    const tail = run.catch(() => {});
    syncs.set(hireId, tail);
    void tail.then(() => {
      if (syncs.get(hireId) === tail) syncs.delete(hireId);
    });
    return run;
  }

  const reportError = (error: unknown, event?: ReceivedEvent) => {
    try {
      if (options.onError) options.onError(error, event);
      else console.error("kolta bot:", error);
    } catch {
      // The hook itself failed; nothing is left to tell.
    }
  };

  async function handle(request: Request): Promise<Response> {
    if (request.method !== "POST") return toResponse(failure(405, "method_not_allowed"), { Allow: "POST" });
    const body = await readBody(request);
    if (body === undefined) return toResponse(failure(413, "too_large", `the limit is ${MAX_BODY_BYTES} bytes`));

    // §4, in its order: key, signature, timestamp, digest.
    let check: Awaited<ReturnType<typeof verifyRequest>>;
    try {
      check = await verifyRequest({ headers: request.headers, body, target, resolveKey, now: new Date(clock.now()) });
    } catch (error) {
      reportError(error);
      return toResponse(error instanceof KeysUnavailable ? failure(503, "unavailable") : failure(500, "internal"));
    }
    if (!check.ok) return unauthorized(check.error);

    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      return toResponse(failure(400, "bad_event", "the body is not JSON"));
    }
    const { id, attempt } = (typeof raw === "object" && raw !== null ? raw : {}) as { id?: unknown; attempt?: unknown };
    if (id !== check.requestId) return toResponse(failure(400, "bad_event", "Kolta-Request-Id is not the event id"));
    if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1) return toResponse(failure(400, "bad_event", "/attempt must be an integer >= 1"));
    return deliver(check.requestId, attempt, raw, request.signal);
  }

  /** §4 and §5.3: a redelivery has the same id and a higher attempt; the same attempt again is a replay. */
  async function deliver(id: string, attempt: number, raw: unknown, connection: AbortSignal): Promise<Response> {
    // A run may end while a slow store still reads the record from before it: its outcome counts, not that record.
    const before = runs.get(id);
    let prior: SeenRecord | undefined;
    try {
      prior = await seen.get(id);
    } catch (error) {
      reportError(error);
      return toResponse(failure(503, "unavailable"));
    }
    // No await from here until a run is registered, so two copies of one request cannot both pass.
    const running = runs.get(id) ?? before;
    if (attempt <= Math.max(prior?.attempt ?? 0, running?.attempt ?? 0)) return unauthorized("replayed");
    if (prior?.answer !== undefined) {
      try {
        await seen.set(id, { attempt, answer: prior.answer });
      } catch (error) {
        reportError(error);
      }
      return toResponse(prior.answer);
    }
    for (let run = running; run !== undefined; run = runs.get(id)) {
      run.attempt = Math.max(run.attempt, attempt);
      const answer = await run.outcome;
      if (answer !== undefined) return toResponse(answer);
      // That run failed or lost its connection: this attempt does the work.
    }
    return start(id, attempt, raw, connection);
  }

  function start(id: string, attempt: number, raw: unknown, connection: AbortSignal): Promise<Response> {
    const abort = new AbortController();
    const cut = () => abort.abort(connection.reason);
    if (connection.aborted) cut();
    else connection.addEventListener("abort", cut, { once: true });
    let settle!: (answer: RecordedAnswer | undefined) => void;
    const run: Run = {
      attempt,
      outcome: new Promise((resolve) => {
        settle = resolve;
      }),
    };
    runs.set(id, run);

    let event: ReceivedEvent | undefined;
    let finished = false;
    const finish = async (answer: RecordedAnswer | undefined) => {
      if (finished) return;
      finished = true;
      connection.removeEventListener("abort", cut);
      // A JSON answer is kept once its handler returned, even if the connection was cut meanwhile: the work is
      // done, and a redelivery is answered with it (§5.3). A handler that threw, and a stream that was cut before
      // its end, keep nothing, so the next attempt does the work.
      if (answer !== undefined) {
        try {
          await seen.set(id, { attempt: run.attempt, answer });
        } catch (error) {
          reportError(error, event);
        }
      }
      if (runs.get(id) === run) runs.delete(id);
      settle(answer);
    };

    return (async () => {
      try {
        await seen.set(id, { attempt });
        const parsed = parseEvent(raw);
        if (!parsed.ok) {
          // §10: an event type this version does not know is answered 204.
          const answer = parsed.unknownType ? NO_CONTENT : failure(400, "bad_event", describe(parsed.errors));
          await finish(answer);
          return toResponse(answer);
        }
        event = parsed.value;
        const reply = await dispatch(event, abort.signal);
        if ("stream" in reply) return stream(reply.stream, abort, finish, event);
        await finish(reply);
        return toResponse(reply);
      } catch (error) {
        await finish(undefined);
        if (error instanceof StatusError) {
          const headers: Record<string, string> = error.retryAfterS === undefined ? {} : { "Retry-After": String(error.retryAfterS) };
          return toResponse(failure(error.status, error.code, error.detail), headers);
        }
        // A handler that throws after Stop is only noticing it.
        if (!abort.signal.aborted) reportError(error, event);
        return toResponse(failure(500, "internal"));
      }
    })();
  }

  async function dispatch(event: ReceivedEvent, signal: AbortSignal): Promise<Reply> {
    if (event.type === "ping") return NO_CONTENT;
    // §5.3: every event carries the whole hire, so any of them shows the hire's seq.
    const fresh = await hireSeq.advance(event.hire.id, event.hire.seq);
    const common = { hire: event.hire, token: event.token, kolta: kolta.forHire(event.hire.id), signal };
    switch (event.type) {
      case "hire.sync": {
        const onHireSync = handlers.onHireSync;
        // Only the newest state matters: a lower seq is answered 204 and dropped.
        if (fresh && onHireSync) {
          await inOrder(event.hire.id, async () => {
            // A newer hire.sync may have arrived while this one waited for its turn.
            if (await hireSeq.advance(event.hire.id, event.hire.seq)) await onHireSync({ ...common, event, data: event.data });
          });
        }
        return NO_CONTENT;
      }
      case "message.created":
        return turn(handlers.onMessage, { ...common, event, data: event.data });
      case "card.action":
        return turn(handlers.onCardAction, { ...common, event, data: event.data });
      case "action.resolved":
        return turn(handlers.onActionResolved, { ...common, event, data: event.data });
      case "schedule.due":
        return turn(handlers.onScheduleDue, { ...common, event, data: event.data });
      // §5.2: a view is answered 200 JSON only, and 404 by a bot that does not serve it. Kolta asks only for the
      // Manifest's views, so a missing handler is the bot's bug: answered 404 and reported.
      case "view.query": {
        if (!handlers.onViewQuery) {
          reportError(new Error(`view.query for view "${event.data.view}", but the bot has no onViewQuery: answered 404`), event);
          return NO_SUCH_VIEW;
        }
        const answer = await handlers.onViewQuery({ ...common, event, data: event.data });
        if (answer === null) return NO_SUCH_VIEW;
        await checkOutgoing("validateViewQueryAnswer", answer, "the view.query answer");
        return ok(answer);
      }
      case "view.action": {
        if (!handlers.onViewAction) {
          reportError(new Error(`view.action "${event.data.action_id}" of view "${event.data.view}", but the bot has no onViewAction: answered 404`), event);
          return NO_SUCH_VIEW;
        }
        const answer = await handlers.onViewAction({ ...common, event, data: event.data });
        if (answer === null) return NO_SUCH_VIEW;
        await checkOutgoing("validateViewActionAnswer", answer, "the view.action answer");
        return ok(answer);
      }
    }
  }

  function stream(
    events: AsyncIterable<BotEvent>,
    abort: AbortController,
    finish: (answer: RecordedAnswer | undefined) => Promise<void>,
    event: ReceivedEvent,
  ): Response {
    const iterator = events[Symbol.asyncIterator]();
    const sent: BotEvent[] = [];
    let pending: Promise<IteratorResult<BotEvent>> | undefined;
    let stopped = false;
    let cancelled = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      abort.abort();
      // Queued behind a step still running: the generator gets it at its next yield; the signal reaches it sooner.
      // The run ends when the generator has, so a redelivery waiting on it never overlaps it.
      void Promise.resolve(iterator.return?.())
        .catch(() => {})
        .finally(() => finish(undefined));
    };
    abort.signal.addEventListener("abort", stop, { once: true });

    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (pending === undefined) {
            pending = iterator.next();
            // Awaited below; this only keeps a rejection after a cancel from going unhandled.
            pending.catch(() => {});
          }
          let timer: unknown;
          const tick = new Promise<"tick">((resolve) => {
            timer = clock.setTimeout(() => resolve("tick"), KEEPALIVE_MS);
          });
          try {
            const step = await Promise.race([pending, tick]).finally(() => clock.clearTimeout(timer));
            if (cancelled) return;
            if (step === "tick") {
              controller.enqueue(utf8.encode(": keepalive\n\n"));
              return;
            }
            pending = undefined;
            if (step.done) {
              controller.close();
              await finish(ok({ events: sent }));
              return;
            }
            await checkOutgoing("validateBotEvent", step.value, `streamed event ${sent.length} of the answer to ${event.type}`);
            sent.push(step.value);
            controller.enqueue(utf8.encode(`data: ${JSON.stringify(step.value)}\n\n`));
          } catch (error) {
            if (!abort.signal.aborted) reportError(error, event);
            stop();
            // No terminal event follows: Kolta keeps what arrived and marks the turn broken (§6.1).
            if (!cancelled) controller.error(error);
          }
        },
        cancel() {
          // The runtime cancels the body when the client disconnects.
          cancelled = true;
          stop();
        },
      },
      // Pull only while someone reads: the generator runs no further ahead than the connection.
      { highWaterMark: 0 },
    );
    return new Response(body, { status: 200, headers: SSE_HEADERS });
  }

  return { fetch: handle, kolta };
}
