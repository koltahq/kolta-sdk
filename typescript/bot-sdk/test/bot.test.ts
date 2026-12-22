import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { botTarget, generateKeyPair, HEADERS, signingString } from "@koltahq/contract/signature";
import { botApiFixtures, eventFixtures } from "@koltahq/contract/fixtures";
import { createBot, delta, done, fail, InvalidBodyError, progress, say, StatusError, type BotOptions, type Handlers, type SeenRecord, type SeenStore } from "../src/index.js";
import { BOT_ID, BOT_URL, FakeClock, fakeKolta, KOLTA_URL, newEventId, until } from "./fake-kolta.js";

async function setup(handlers: Handlers = {}, extra: Partial<BotOptions> = {}) {
  const clock = new FakeClock();
  const kolta = await fakeKolta(clock);
  const errors: unknown[] = [];
  const bot = createBot({
    botId: BOT_ID,
    key: kolta.botKey.privateJwk,
    kolta: { url: KOLTA_URL, jwks: kolta.jwks, fetch: kolta.fetch },
    handlers,
    clock,
    onError: (error) => errors.push(error),
    ...extra,
  });
  return { clock, kolta, bot, errors };
}

const decode = (chunk: Uint8Array | undefined) => new TextDecoder().decode(chunk);
const message = eventFixtures["message.created"].data.message;

describe("the signature checks of §4", () => {
  it("a good signature passes: ping is answered 204 by the SDK itself", async () => {
    const { bot, kolta } = await setup();
    const res = await bot.fetch((await kolta.event("ping")).request());
    expect(res.status).toBe(204);
  });

  it("bad_signature: a signature that is not Kolta's", async () => {
    const { bot, kolta } = await setup();
    const event = await kolta.event("ping");
    const signature = event.headers[HEADERS.signature] ?? "";
    // Flip one character of the signature; it stays well formed.
    const forged = `${signature.slice(0, 3)}${signature[3] === "A" ? "B" : "A"}${signature.slice(4)}`;
    const res = await bot.fetch(new Request(BOT_URL, { method: "POST", headers: { ...event.headers, [HEADERS.signature]: forged }, body: event.body }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "bad_signature" });
  });

  it("bad_signature: an Ed25519 signature, under the kid of Kolta's key", async () => {
    const { bot, kolta } = await setup();
    const { headers, body } = await kolta.event("ping");
    const text = signingString({
      timestamp: headers[HEADERS.timestamp] ?? "",
      requestId: headers[HEADERS.requestId] ?? "",
      target: botTarget(BOT_ID),
      contentSha256: headers[HEADERS.contentSha256] ?? "",
    });
    const old = `v1=${sign(null, Buffer.from(text), generateKeyPairSync("ed25519").privateKey).toString("base64url")}`;
    const res = await bot.fetch(new Request(BOT_URL, { method: "POST", headers: { ...headers, [HEADERS.signature]: old }, body }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "bad_signature" });
  });

  it("bad_signature: a body that does not hash to its digest", async () => {
    const { bot, kolta } = await setup();
    const event = await kolta.event("ping");
    const res = await bot.fetch(new Request(BOT_URL, { method: "POST", headers: event.headers, body: `${event.body} ` }));
    expect(await res.json()).toEqual({ error: "bad_signature" });
  });

  it("bad_signature: an event Kolta signed for another bot", async () => {
    const { bot, kolta } = await setup();
    const res = await bot.fetch((await kolta.event("ping", { forBot: "remi" })).request());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "bad_signature" });
  });

  it("stale: a timestamp more than 300 s old", async () => {
    const { bot, kolta, clock } = await setup();
    const res = await bot.fetch((await kolta.event("ping", { timestamp: Math.floor(clock.now() / 1000) - 301 })).request());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "stale" });
  });

  it("unknown_key: a kid Kolta's JWKS does not have", async () => {
    const { bot, kolta } = await setup();
    const res = await bot.fetch((await kolta.event("ping", { key: await generateKeyPair() })).request());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unknown_key" });
  });

  it("replayed: the same request twice (the same id and attempt)", async () => {
    const { bot, kolta } = await setup();
    const event = await kolta.event("ping");
    expect((await bot.fetch(event.request())).status).toBe(204);
    const again = await bot.fetch(event.request());
    expect(again.status).toBe(401);
    expect(await again.json()).toEqual({ error: "replayed" });
  });

  it("a body over 1 MB is 413, whether declared or streamed", async () => {
    const { bot } = await setup();
    const big = new Uint8Array(1024 * 1024 + 1);
    const declared = await bot.fetch(new Request(BOT_URL, { method: "POST", headers: { "Content-Length": String(big.length) }, body: big }));
    expect(declared.status).toBe(413);
    const chunked = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(big.subarray(0, 600_000));
        controller.enqueue(big.subarray(600_000));
        controller.close();
      },
    });
    const streamed = await bot.fetch(new Request(BOT_URL, { method: "POST", body: chunked, duplex: "half" }));
    expect(streamed.status).toBe(413);
  });

  it("anything but POST is 405", async () => {
    const { bot } = await setup();
    const res = await bot.fetch(new Request(BOT_URL));
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
  });
});

describe("answers (§5.2)", () => {
  it("an array of events is a 200 JSON answer", async () => {
    const { bot, kolta } = await setup({ onMessage: ({ data, hire }) => [say(`${hire.owner.display_name}: ${data.message.text}`)] });
    const res = await bot.fetch((await kolta.event("message.created")).request());
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(await res.json()).toEqual({ events: [{ type: "message.complete", text: `Lan: ${message.text}` }] });
  });

  it("a handler that returns nothing, and an event with no handler, answer 204", async () => {
    const { bot, kolta } = await setup({ onCardAction: () => {} });
    expect((await bot.fetch((await kolta.event("card.action")).request())).status).toBe(204);
    expect((await bot.fetch((await kolta.event("action.resolved")).request())).status).toBe(204);
  });

  it("an async generator streams: events in order, a keepalive after 15 s of silence, then the stream closes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { bot, kolta, clock } = await setup({
      async *onMessage() {
        yield delta("Xin ");
        yield delta("chào");
        await gate;
        yield done({ finish_reason: "stop" });
      },
    });
    const res = await bot.fetch((await kolta.event("message.created")).request());
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    if (!res.body) throw new Error("no body");
    const reader = res.body.getReader();
    expect(decode((await reader.read()).value)).toBe('data: {"type":"message.delta","delta":"Xin "}\n\n');
    expect(decode((await reader.read()).value)).toBe('data: {"type":"message.delta","delta":"chào"}\n\n');

    const silent = reader.read();
    await until(() => clock.pending === 1);
    clock.advance(14_999);
    expect(clock.pending).toBe(1);
    clock.advance(1);
    expect(decode((await silent).value)).toBe(": keepalive\n\n");

    const last = reader.read();
    await until(() => clock.pending === 1);
    release();
    expect(decode((await last).value)).toBe('data: {"type":"message.complete","finish_reason":"stop"}\n\n');
    expect((await reader.read()).done).toBe(true);
    expect(clock.pending).toBe(0);
  });

  it("a client disconnect mid-stream fires the signal and returns the generator", async () => {
    let sawAbort = false;
    let cleanedUp = false;
    let working = false;
    const { bot, kolta } = await setup({
      async *onMessage({ signal }) {
        try {
          yield progress("Đang xem lịch");
          working = true;
          await new Promise((resolve) => signal.addEventListener("abort", resolve));
          sawAbort = signal.aborted;
          yield delta("never sent");
        } finally {
          cleanedUp = true;
        }
      },
    });
    const res = await bot.fetch((await kolta.event("message.created")).request());
    if (!res.body) throw new Error("no body");
    const reader = res.body.getReader();
    await reader.read();
    const waiting = reader.read();
    // Cancelled while the generator is mid-step, not parked at a yield (that would only run its finally).
    await until(() => working);
    await reader.cancel();
    expect((await waiting).done).toBe(true);
    await until(() => cleanedUp);
    expect(sawAbort).toBe(true);
  });

  it("in a JSON answer the request's signal is the handler's; a handler that stops because of it throws, keeps nothing, and a redelivery runs again", async () => {
    let calls = 0;
    const { bot, kolta, errors } = await setup({
      onMessage: async ({ signal }) => {
        calls += 1;
        if (calls === 1) {
          await new Promise((resolve) => signal.addEventListener("abort", resolve));
          signal.throwIfAborted();
        }
        return [say(`run ${calls}`)];
      },
    });
    const id = newEventId();
    const connection = new AbortController();
    const first = bot.fetch((await kolta.event("message.created", { id })).request({ signal: connection.signal }));
    await until(() => calls === 1);
    connection.abort();
    await first;
    const again = await bot.fetch((await kolta.event("message.created", { id, attempt: 2 })).request());
    expect(await again.json()).toEqual({ events: [say("run 2")] });
    expect(calls).toBe(2);
    // Throwing because of Stop is not an error to report.
    expect(errors).toEqual([]);
  });

  it("a JSON handler that finishes after its connection was cut keeps its answer: the redelivery waiting for it gets it, and the work is done once", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { bot, kolta } = await setup({
      onCardAction: async ({ data }) => {
        calls += 1;
        await gate;
        return [say(`pressed ${data.button_id} #${calls}`)];
      },
    });
    const id = newEventId();
    const connection = new AbortController();
    const first = bot.fetch((await kolta.event("card.action", { id })).request({ signal: connection.signal }));
    await until(() => calls === 1);
    // Kolta gave up on attempt 1 (no headers within 10 s) and sends attempt 2 while the handler still works.
    connection.abort();
    const second = bot.fetch((await kolta.event("card.action", { id, attempt: 2 })).request());
    await new Promise((resolve) => setImmediate(resolve));
    release();
    await first;
    expect(await (await second).json()).toEqual({ events: [say("pressed book #1")] });
    const third = await bot.fetch((await kolta.event("card.action", { id, attempt: 3 })).request());
    expect(await third.json()).toEqual({ events: [say("pressed book #1")] });
    expect(calls).toBe(1);
  });

  it("a handler throws StatusError to answer 409 or 429 (with Retry-After) instead; nothing is kept", async () => {
    let calls = 0;
    const { bot, kolta, errors } = await setup({
      onMessage: () => {
        calls += 1;
        if (calls === 1) throw new StatusError(409, "unknown_hire");
        throw new StatusError(429, "busy", { message: "too many turns at once", retryAfterS: 7 });
      },
    });
    const id = newEventId();
    const unknown = await bot.fetch((await kolta.event("message.created", { id })).request());
    expect(unknown.status).toBe(409);
    expect(await unknown.json()).toEqual({ error: "unknown_hire" });
    const busy = await bot.fetch((await kolta.event("message.created", { id, attempt: 2 })).request());
    expect([busy.status, busy.headers.get("Retry-After"), await busy.json()]).toEqual([429, "7", { error: "busy", message: "too many turns at once" }]);
    expect(calls).toBe(2);
    expect(errors).toEqual([]);
    expect(() => new StatusError(401, "x")).toThrow(RangeError);
    expect(() => new StatusError(200, "x")).toThrow(RangeError);
  });

  it("view.query and view.action without a handler are answered 404 (§5.2: the bot does not serve the view), and reported", async () => {
    const { bot, kolta, errors } = await setup();
    const query = await bot.fetch((await kolta.event("view.query")).request());
    expect([query.status, query.headers.get("Content-Type"), await query.json()]).toEqual([404, "application/json", { error: "unknown_view" }]);
    const action = await bot.fetch((await kolta.event("view.action")).request());
    expect([action.status, await action.json()]).toEqual([404, { error: "unknown_view" }]);
    expect(errors).toHaveLength(2);
  });

  it("a view handler returns null for a view the bot does not serve: 404, and nothing is reported", async () => {
    const { bot, kolta, errors } = await setup({ onViewQuery: () => null, onViewAction: async () => null });
    const query = await bot.fetch((await kolta.event("view.query")).request());
    expect([query.status, await query.json()]).toEqual([404, { error: "unknown_view" }]);
    const action = await bot.fetch((await kolta.event("view.action")).request());
    expect([action.status, await action.json()]).toEqual([404, { error: "unknown_view" }]);
    expect(errors).toEqual([]);
  });

  it("action.resolved answered as JSON loses no decision: a failed post is a 500 that keeps nothing, and the redelivery runs the handler again", async () => {
    const posted: string[] = [];
    const { bot, kolta, clock, errors } = await setup({
      async onActionResolved({ data, kolta: api }) {
        await api.actionResult(data.action.id, { status: "done", summary: "Đã gửi lời mời." });
        posted.push(data.action.id);
        return [say("Đã gửi lời mời.")];
      },
    });
    // The client's backoff only sleeps: let it pass at once. Kolta is down for all four attempts of the first run.
    clock.auto = true;
    for (let i = 0; i < 4; i += 1) kolta.queued.push(new Response(JSON.stringify({ error: "unavailable" }), { status: 503 }));
    const id = newEventId();
    const first = await bot.fetch((await kolta.event("action.resolved", { id })).request());
    expect([first.status, await first.json()]).toEqual([500, { error: "internal" }]);
    expect(errors).toHaveLength(1);
    const again = await bot.fetch((await kolta.event("action.resolved", { id, attempt: 2 })).request());
    expect([again.status, await again.json()]).toEqual([200, { events: [say("Đã gửi lời mời.")] }]);
    expect(posted).toEqual([eventFixtures["action.resolved"].data.action.id]);
  });

  it("action.resolved failed (§7.3): the handler reads the result's outcome; a failed result without one is a bad event", async () => {
    const outcomes: unknown[] = [];
    const { bot, kolta } = await setup({
      onActionResolved({ data }) {
        outcomes.push(data.action.result);
      },
    });
    const failed = botApiFixtures.actionFailed;
    const ok = await bot.fetch((await kolta.event("action.resolved", { patch: { data: { action: failed } } })).request());
    expect(ok.status).toBe(204);
    expect(outcomes).toEqual([{ error: "upstream_error", outcome: "unknown", detail: "tools/call: no answer within 60 s" }]);
    const bad = await bot.fetch((await kolta.event("action.resolved", { patch: { data: { action: { ...failed, result: { error: "outcome unknown" } } } } })).request());
    expect([bad.status, await bad.json()]).toEqual([400, { error: "bad_event", message: "/data/action/result/outcome is required" }]);
    expect(outcomes).toHaveLength(1);
  });

  it("view.query answers the handler's JSON", async () => {
    const { bot, kolta } = await setup({
      onViewQuery: ({ data }) => (data.view === "events" ? botApiFixtures.viewQueryAnswer : { rows: [] }),
    });
    const res = await bot.fetch((await kolta.event("view.query")).request());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(botApiFixtures.viewQueryAnswer);
  });

  it("an event type v1 does not know is answered 204 (§10)", async () => {
    const { bot, kolta } = await setup();
    const res = await bot.fetch((await kolta.event("hire.renamed")).request());
    expect(res.status).toBe(204);
  });

  it("development mode: an invalid answer is not sent, and the error names the field", async () => {
    const { bot, kolta, errors } = await setup({ onMessage: () => [say("ok"), fail("Calendar-Down", "Lịch không trả lời")] });
    const res = await bot.fetch((await kolta.event("message.created")).request());
    expect(res.status).toBe(500);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(InvalidBodyError);
    expect((errors[0] as Error).message).toBe(
      "the answer to message.created would be refused by Kolta (422): /events/1/code must be a snake_case code: a lowercase letter, then up to 63 lowercase letters, digits or _",
    );
  });

  it("development mode: an invalid streamed event ends the stream without sending it", async () => {
    const { bot, kolta, errors } = await setup({
      async *onMessage() {
        yield delta("a");
        yield { type: "progress", text: "" };
      },
    });
    const res = await bot.fetch((await kolta.event("message.created")).request());
    await expect(res.text()).rejects.toThrow("streamed event 1 of the answer to message.created would be refused by Kolta (422): /text must NOT have fewer than 1 characters");
    expect(errors).toHaveLength(1);
  });
});

describe("redelivery (§5.3)", () => {
  it("a redelivered event that was handled gets the same answer, and the handler does not run again", async () => {
    let calls = 0;
    const { bot, kolta } = await setup({
      onMessage: () => {
        calls += 1;
        return [say(`run ${calls}`)];
      },
    });
    const id = newEventId();
    const first = await bot.fetch((await kolta.event("message.created", { id })).request());
    const again = await bot.fetch((await kolta.event("message.created", { id, attempt: 2 })).request());
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(await first.json());
    expect(calls).toBe(1);
  });

  it("a redelivery of a streamed answer gets its events as JSON", async () => {
    let calls = 0;
    const { bot, kolta } = await setup({
      async *onScheduleDue({ data }) {
        calls += 1;
        yield progress("Đang quét");
        yield done({ text: `run ${data.run_id}` });
      },
    });
    const id = newEventId();
    await (await bot.fetch((await kolta.event("schedule.due", { id })).request())).text();
    const again = await bot.fetch((await kolta.event("schedule.due", { id, attempt: 2 })).request());
    expect(await again.json()).toEqual({ events: [progress("Đang quét"), done({ text: "run run_01JF3A00000000000000000001" })] });
    expect(calls).toBe(1);
  });

  it("a redelivery while the first run is still going waits for that run's answer instead of starting another", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const records = new Map<string, SeenRecord>();
    let reads = 0;
    const seen: SeenStore = {
      get: (id) => {
        reads += 1;
        return records.get(id);
      },
      set: (id, record) => {
        records.set(id, record);
      },
    };
    const { bot, kolta } = await setup(
      {
        onMessage: async () => {
          calls += 1;
          await gate;
          return [say("once")];
        },
      },
      { seen },
    );
    const id = newEventId();
    const first = bot.fetch((await kolta.event("message.created", { id })).request());
    await until(() => calls === 1);
    const second = bot.fetch((await kolta.event("message.created", { id, attempt: 2 })).request());
    await until(() => reads === 2);
    await new Promise((resolve) => setImmediate(resolve));
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(await a.json()).toEqual({ events: [say("once")] });
    expect(await b.json()).toEqual({ events: [say("once")] });
    expect(calls).toBe(1);
    expect(records.get(id)?.attempt).toBe(2);
  });

  it("a run that ends while a slow store still reads the record from before it is not repeated", async () => {
    let calls = 0;
    let release!: () => void;
    let read!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = new Promise<void>((resolve) => (read = resolve));
    const records = new Map<string, SeenRecord>();
    let reads = 0;
    const seen: SeenStore = {
      get: async (id) => {
        const record = records.get(id);
        reads += 1;
        if (record) await slow;
        return record;
      },
      set: (id, record) => {
        records.set(id, record);
      },
    };
    const onMessage = async () => {
      calls += 1;
      await gate;
      return [say("once")];
    };
    const { bot, kolta } = await setup({ onMessage }, { seen });
    const id = newEventId();
    const first = bot.fetch((await kolta.event("message.created", { id })).request());
    await until(() => calls === 1);
    const second = bot.fetch((await kolta.event("message.created", { id, attempt: 2 })).request());
    await until(() => reads === 2);
    release();
    await first;
    read();
    expect(await (await second).json()).toEqual({ events: [say("once")] });
    expect(calls).toBe(1);
  });

  it("hire.sync: one whose seq is lower than any seen for the hire is answered 204 and dropped", async () => {
    const seqs: number[] = [];
    const { bot, kolta } = await setup({
      onHireSync: ({ hire }) => {
        seqs.push(hire.seq);
      },
    });
    for (const seq of [8, 7, 8, 9]) {
      expect((await bot.fetch((await kolta.event("hire.sync", { hire: { seq } })).request())).status).toBe(204);
    }
    expect(seqs).toEqual([8, 8, 9]);
    // Every event carries the hire, so a message showing seq 11 makes a later sync of 10 stale.
    await bot.fetch((await kolta.event("message.created", { hire: { seq: 11 } })).request());
    expect((await bot.fetch((await kolta.event("hire.sync", { hire: { seq: 10 } })).request())).status).toBe(204);
    expect(seqs).toEqual([8, 8, 9]);
  });

  it("hire.sync: onHireSync runs of one hire never overlap, and one that a newer seq overtook while it waited is dropped", async () => {
    const started: number[] = [];
    let running = 0;
    let overlapped = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The default store's rule, counting its calls: one on arrival, one when the run's turn comes.
    const highest = new Map<string, number>();
    let advances = 0;
    const hireSeq = {
      advance: (hireId: string, seq: number) => {
        advances += 1;
        const seen = highest.get(hireId);
        if (seen !== undefined && seq < seen) return false;
        highest.set(hireId, seq);
        return true;
      },
    };
    const { bot, kolta } = await setup(
      {
        onHireSync: async ({ hire }) => {
          started.push(hire.seq);
          running += 1;
          overlapped ||= running > 1;
          if (hire.seq === 5) await gate;
          running -= 1;
        },
      },
      { hireSeq },
    );
    const send = async (seq: number) => bot.fetch((await kolta.event("hire.sync", { hire: { seq } })).request());
    const five = send(5);
    await until(() => started.length === 1);
    // Both arrive while seq 5 runs: 6 waits its turn, then 7 arrives, so 6 is stale by the time its turn comes.
    const six = send(6);
    await until(() => advances === 3);
    const seven = send(7);
    await until(() => advances === 4);
    expect(started).toEqual([5]);
    release();
    expect((await Promise.all([five, six, seven])).map((r) => r.status)).toEqual([204, 204, 204]);
    expect(started).toEqual([5, 7]);
    expect(overlapped).toBe(false);
  });
});

describe("Kolta's keys", () => {
  it("are read from <url>/.well-known/jwks.json once, and again on an unknown kid at most once a minute", async () => {
    const clock = new FakeClock();
    const kolta = await fakeKolta(clock);
    const bot = createBot({ botId: BOT_ID, key: kolta.botKey.privateJwk, kolta: { url: `${KOLTA_URL}/`, fetch: kolta.fetch }, clock, onError: () => {} });
    const send = async (input: Parameters<typeof kolta.event>[1] = {}) => (await bot.fetch((await kolta.event("ping", input)).request())).status;

    expect(await send()).toBe(204);
    expect(await send()).toBe(204);
    expect(kolta.jwksFetches).toBe(1);

    // Kolta rotates: the new key is published, but the bot asked less than a minute ago.
    const rotated = await generateKeyPair();
    kolta.jwks.keys.push(rotated.publicJwk);
    clock.advance(59_000);
    expect(await send({ key: rotated })).toBe(401);
    expect(kolta.jwksFetches).toBe(1);

    clock.advance(1_000);
    expect(await send({ key: rotated })).toBe(204);
    expect(kolta.jwksFetches).toBe(2);
  });

  it("the bot's own key is a private ML-DSA-65 JWK, not a public one and not an Ed25519 one", async () => {
    const { privateJwk, publicJwk } = await generateKeyPair();
    const old = { ...generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }), kid: "old" };
    const make = (key: unknown) => () => createBot({ botId: BOT_ID, key: key as BotOptions["key"], kolta: { url: KOLTA_URL } });
    expect(make(privateJwk)).not.toThrow();
    for (const bad of [publicJwk, old, {}]) expect(make(bad)).toThrow(/private ML-DSA-65 JWK with its kid/);
  });

  it("after a failed fetch, are fetched again after 5 s, not a minute, and a Kolta that hangs is given up after 5 s", async () => {
    const clock = new FakeClock();
    const kolta = await fakeKolta(clock);
    const plan: Array<"fail" | "hang"> = ["fail", "hang"];
    let fetches = 0;
    const fetchFn = (request: Request): Promise<Response> => {
      if (new URL(request.url).pathname !== "/.well-known/jwks.json") return kolta.fetch(request);
      fetches += 1;
      const step = plan.shift();
      if (step === "fail") return Promise.resolve(new Response("down", { status: 500 }));
      // A Kolta that never answers, and a fetch that ignores its signal.
      if (step === "hang") return new Promise<Response>(() => {});
      return kolta.fetch(request);
    };
    const errors: unknown[] = [];
    const bot = createBot({ botId: BOT_ID, key: kolta.botKey.privateJwk, kolta: { url: KOLTA_URL, fetch: fetchFn }, clock, onError: (e) => errors.push(e) });
    const send = async () => (await bot.fetch((await kolta.event("ping")).request())).status;

    expect(await send()).toBe(503);
    clock.advance(4_999);
    expect(await send()).toBe(503);
    expect(fetches).toBe(1);
    clock.advance(1);
    // The second fetch hangs: the event waits for it, at most 5 s.
    const waiting = send();
    await until(() => fetches === 2 && clock.pending === 1);
    clock.advance(5_000);
    expect(await waiting).toBe(503);
    clock.advance(5_000);
    expect(await send()).toBe(204);
    expect(fetches).toBe(3);
    // Once the keys are read, the minute counts again.
    expect(await send()).toBe(204);
    expect(fetches).toBe(3);
    expect(errors).toHaveLength(3);
  });
});
