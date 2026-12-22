// A Kolta for tests, in process: it signs events with its own key through the
// contract, and verifies and records every Bot API call the bot makes.
import { botTarget, generateKeyPair, requestTarget, signRequest, verifyRequest, type VerifyResult } from "@koltahq/contract/signature";
import { botApiFixtures, eventFixtures, hireFixture, hireTokenFixture } from "@koltahq/contract/fixtures";
import type { EventType, Hire, Jwks, PrivateJwk } from "@koltahq/contract";
import type { Clock } from "../src/client.js";

export const BOT_ID = "cally";
export const BOT_URL = "http://bot.test/kolta";
export const KOLTA_URL = "http://kolta.test";

/** Timers fire on advance(), or at once when `auto` (for code that only sleeps). */
export class FakeClock implements Clock {
  current = Date.now();
  auto = false;
  readonly delays: number[] = [];
  readonly #timers = new Map<number, { at: number; fn: () => void }>();
  #next = 0;

  now(): number {
    return this.current;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.#next;
    this.delays.push(ms);
    if (this.auto) {
      setImmediate(() => {
        this.current += ms;
        fn();
      });
    } else {
      this.#timers.set(id, { at: this.current + ms, fn });
    }
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.#timers.delete(handle as number);
  }

  get pending(): number {
    return this.#timers.size;
  }

  advance(ms: number): void {
    this.current += ms;
    const due = [...this.#timers].filter(([, t]) => t.at <= this.current).toSorted((a, b) => a[1].at - b[1].at);
    for (const [id, timer] of due) {
      this.#timers.delete(id);
      timer.fn();
    }
  }
}

/** Waits, on real event-loop turns, until `ready` holds (5 s at most). */
export async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("condition never held");
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export function newEventId(): string {
  return `evt_${crypto.randomUUID().replaceAll("-", "")}`;
}

export interface BotCall {
  method: string;
  /** Path and query as sent. */
  path: string;
  headers: Headers;
  body: Uint8Array;
  check: VerifyResult;
}

export interface SignedEvent {
  id: string;
  body: string;
  headers: Record<string, string>;
  /** A fresh Request each time: a body can be read once. */
  request(init?: { signal?: AbortSignal; url?: string }): Request;
}

export interface EventInput {
  id?: string;
  attempt?: number;
  /** Fields put over the fixture's. */
  patch?: Record<string, unknown>;
  hire?: Partial<Hire>;
  /** Unix seconds; the clock's now by default. */
  timestamp?: number;
  /** Sign for another bot. */
  forBot?: string;
  /** Sign with another key. */
  key?: { privateJwk: PrivateJwk; kid: string };
}

export const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json", ...headers } });

export async function fakeKolta(clock: Clock) {
  const koltaKey = await generateKeyPair();
  const botKey = await generateKeyPair();
  const jwks: Jwks = { keys: [koltaKey.publicJwk] };
  const calls: BotCall[] = [];
  /** Served in order before routing, after the signature check: a status to answer, or a network failure. */
  const queued: Array<Response | "network"> = [];
  let jwksFetches = 0;
  const hires: Hire[] = [hireFixture, { ...hireFixture, id: "hire_01JDZK4R7W2M5Q8T3V6X9B1C4F", seq: 2 }];

  async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/.well-known/jwks.json") {
      jwksFetches += 1;
      return json(jwks);
    }
    const body = new Uint8Array(await request.arrayBuffer());
    const path = `${url.pathname}${url.search}`;
    const check = await verifyRequest({
      headers: request.headers,
      body,
      target: requestTarget(request.method, path),
      resolveKey: (kid, botId) => (botId === BOT_ID && kid === botKey.kid ? botKey.publicJwk : undefined),
      now: new Date(clock.now()),
    });
    calls.push({ method: request.method, path, headers: request.headers, body, check });
    if (!check.ok) return json({ error: check.error }, 401);
    const next = queued.shift();
    if (next === "network") throw new TypeError("fetch failed");
    if (next) return next;
    return route(request.method, url, body);
  }

  function route(method: string, url: URL, body: Uint8Array): Response {
    const p = url.pathname.replace(/^.*?\/bot\/v1/, "");
    const text = new TextDecoder().decode(body);
    if (method === "POST" && /^\/hires\/[^/]+\/events$/.test(p)) return json({ accepted: (JSON.parse(text) as { events: unknown[] }).events.length });
    if (method === "POST" && /^\/hires\/[^/]+\/actions$/.test(p)) return json(botApiFixtures.actionResponseAsk);
    if (method === "POST" && /^\/actions\/[^/]+\/result$/.test(p)) return json({ ok: true });
    if (method === "POST" && /^\/hires\/[^/]+\/token$/.test(p)) return json(hireTokenFixture);
    if (method === "POST" && /^\/hires\/[^/]+\/files$/.test(p)) return json(botApiFixtures.fileUploaded);
    if (method === "GET" && p === "/hires") {
      // Two pages of one hire each.
      const second = url.searchParams.get("cursor") === "page2";
      return json({ hires: [hires[second ? 1 : 0]], next_cursor: second ? null : "page2" });
    }
    if (method === "GET" && /^\/hires\/[^/]+$/.test(p)) return json(hireFixture);
    if (method === "GET" && /^\/files\/[^/]+$/.test(p)) return new Response("file bytes", { headers: { "Content-Type": "text/plain" } });
    if (method === "GET" && p === "/me") return json(botApiFixtures.me);
    return json({ error: "not_found" }, 404);
  }

  /** A signed POST of an event to the bot, built from the contract's fixture of that type. */
  async function event(type: EventType | (string & Record<never, never>), input: EventInput = {}): Promise<SignedEvent> {
    const fixture = (eventFixtures as Record<string, Record<string, unknown>>)[type] ?? eventFixtures.ping;
    const id = input.id ?? newEventId();
    const hire = fixture.hire === null ? null : { ...(fixture.hire as Hire), ...input.hire };
    const value = { ...fixture, type, id, attempt: input.attempt ?? 1, hire, ...input.patch };
    const body = JSON.stringify(value);
    const key = input.key ?? koltaKey;
    const headers = {
      ...(await signRequest({
        privateJwk: key.privateJwk,
        kid: key.kid,
        target: botTarget(input.forBot ?? BOT_ID),
        requestId: id,
        body,
        timestamp: input.timestamp ?? Math.floor(clock.now() / 1000),
      })),
      "Content-Type": "application/json",
    };
    return {
      id,
      body,
      headers,
      request: (init = {}) => new Request(init.url ?? BOT_URL, { method: "POST", headers, body, ...(init.signal && { signal: init.signal }) }),
    };
  }

  return {
    koltaKey,
    botKey,
    jwks,
    calls,
    queued,
    fetch,
    event,
    get jwksFetches() {
      return jwksFetches;
    },
  };
}

export type FakeKolta = Awaited<ReturnType<typeof fakeKolta>>;

/** Reads a whole text/event-stream body into its blocks. */
export async function readBlocks(response: Response): Promise<string[]> {
  return (await response.text()).split("\n\n").filter((block) => block !== "");
}
