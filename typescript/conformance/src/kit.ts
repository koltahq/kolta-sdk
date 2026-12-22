// The kit plays Kolta: its own ML-DSA-65 key and JWKS, a recording Bot API that
// answers as Kolta would (§6, §7), and signed events sent to the bot's URL
// (§4, §5). node:http, because this is a Node tool.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isDeepStrictEqual } from "node:util";
import {
  AUTO_FROM_LEVEL,
  botTarget,
  checkParams,
  effectiveSetup,
  generateKeyPair,
  importPrivateKey,
  importPublicKey,
  matchesCondition,
  requestTarget,
  signRequest,
  validateActionRequest,
  validateActionResult,
  validateAnswers,
  validateBotEvent,
  validateEvent,
  validateEventBatch,
  validateHire,
  verifyRequest,
  type ActionRequest,
  type ActionResponse,
  type Answers,
  type AnswerValue,
  type Hire,
  type HireToken,
  type Manifest,
  type ManifestAction,
  type PrivateJwk,
  type PublicJwk,
  type Question,
  type Result,
  type ValidationError,
  type VerifyError,
} from "@koltahq/contract";
import { same, t, type Msg } from "./report.js";

/** §6: 256 KB per request, except file upload. */
const API_LIMIT = 256 * 1024;
/** §6: an upload is at most 50 MB. */
const UPLOAD_LIMIT = 50 * 1024 * 1024;
/** §4: a request id accepted in the last 10 minutes is a replay. */
const REPLAY_WINDOW_MS = 10 * 60_000;
/** §4: the hire token lives 10 minutes. */
const TOKEN_TTL_S = 600;
const TEXT_LIMIT = 4000;
const utf8 = new TextEncoder();

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

/** An ISO 8601 time without milliseconds, as the protocol's examples write it. */
export function isoTime(ms = Date.now()): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function pointers(errors: readonly ValidationError[], prefix = ""): Msg[] {
  return errors.map((e) => same(`${prefix}${e.at === "" ? "/" : e.at}: ${e.message}`));
}

/** A JSON object as it came: the rules read it by its fields, valid or not. */
export type RawEvent = Record<string, unknown>;

/** A bot event, inline or posted to the Bot API, filed under its hire. */
export interface Recorded {
  at: number;
  hireId: string;
  event: RawEvent;
  via: "inline" | "api";
  /** Kolta's id of the message that holds this event's cards (§5.1 card.action). */
  messageId?: string;
}

export interface ApiCall {
  at: number;
  method: string;
  /** Path and query as sent. */
  path: string;
  hireId?: string;
  requestId?: string;
  /** The §4 check that refused the request; absent when it verified. */
  refused?: VerifyError;
  /** Why a bad_signature, for the report: malformed headers or a body that does not match its digest. */
  refusedDetail?: string;
  status: number;
  /** The error code of a 4xx or 5xx answer. */
  error?: string;
  /** Why the body was refused: 422, or 409 for a reused idempotency key. */
  invalid?: ValidationError[];
  /** A proposal §7.2 refuses: an action declared via a connection (422), an idempotency key reused with another action or other params (409). */
  refusedAs?: "connection_action" | "idempotency_conflict";
  /** What the route was: "events", "actions", "result", … */
  route?: string;
}

export interface Proposal {
  at: number;
  hireId: string;
  request: ActionRequest;
  /** What the kit answered. */
  response: ActionResponse;
  /** The Manifest's action, when it has one of that id. */
  action?: ManifestAction;
  missing?: string[];
  badAmount?: string;
}

export interface ActionRecord {
  id: string;
  hireId: string;
  request: ActionRequest;
  action: ManifestAction;
  status: "pending" | "approved";
  results: Array<{ at: number; body: unknown; whileStatus: "pending" | "approved" }>;
}

export interface Exchange {
  /** The event as sent (before any deliberate tampering of the body). */
  event: RawEvent;
  /** What the kit did wrong on purpose. */
  tamper?: Msg;
  startedAt: number;
  /** 0 when nothing came back. */
  status: number;
  /** "timeout", or why the connection failed. */
  failure?: string;
  contentType: string;
  headersMs?: number;
  totalMs?: number;
  /** The answer's text, cut for the report. */
  text: string;
  /** A JSON answer, parsed. */
  json?: unknown;
  /** Events of a stream, with the time each arrived. */
  streamed: Array<{ event: RawEvent; at: number }>;
  /** What breaks the wire form of §5.2: a line of a stream, a JSON answer that is not JSON. */
  problems: Msg[];
  /** Streamed events that are not bot events of §6.1, as pointers. */
  invalid: Msg[];
  /** Lines that §5.2 does not name but SSE allows. */
  warnings: Msg[];
  /** The longest silence inside a stream. */
  maxGapMs: number;
  /** The kit closed the stream after its first event, on purpose. */
  cut: boolean;
}

export interface SendOptions {
  timeoutMs: number;
  /** Close the connection after the first event of a stream (turn.cancel). */
  cutAfterFirst?: boolean;
  /** Sign the event but send these bytes (sig.tampered-body). */
  sendBody?: string;
  /** Change the signed headers (sig.bad). */
  headers?: (signed: Record<string, string>) => Record<string, string>;
  key?: { privateJwk: PrivateJwk; kid: string };
  target?: string;
  timestamp?: number;
  tamper?: Msg;
}

export interface KitOptions {
  manifest: Manifest;
  botJwk: PublicJwk;
  /** Where the bot listens. Left out, set `kit.botUrl` before the first send: a bot started with the kit's URL may only know its own port then. */
  botUrl?: string;
  port?: number;
  host?: string;
  publicUrl?: string;
  /** The provider's setup answers, over the kit's own. */
  answers?: Answers;
}

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;
// lib has no DOM, so WebCrypto's key type is named through the function that makes one.
type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

interface Answer {
  status: number;
  json?: unknown;
  bytes?: { body: Uint8Array; type: string };
}

const answer = (status: number, json: unknown): Answer => ({ status, json });
const refuse = (status: number, error: string, message?: string, at?: string): Answer =>
  answer(status, { error, ...(message !== undefined && { message }), ...(at !== undefined && { at }) });

/** GET /me's service_url until botUrl is set. */
const UNSET_BOT_URL ="http://bot-url-not-set.invalid/";

/** Kolta's 422 (§6): Kolta names every refused body invalid_input. */
function invalidBody(errors: ValidationError[]): Answer {
  const first = errors[0];
  return refuse(422, "invalid_input", first?.message ?? "invalid body", first?.at);
}

function parseJson(body: Uint8Array): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) };
  } catch {
    return { ok: false };
  }
}

async function readBody(req: IncomingMessage, limit: number): Promise<Uint8Array | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Read to the end even past the limit, so the 413 reaches a client still sending.
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= limit) chunks.push(chunk);
  }
  return size > limit ? undefined : new Uint8Array(Buffer.concat(chunks));
}

/**
 * A hire's setup answers as Kolta would store them: the provider's `answers`
 * over the kit's own (each default, and a plausible answer to a required
 * question without one), checked against the Manifest.
 */
export function hireAnswers(manifest: Manifest, answers: Answers = {}): Result<Answers> {
  const raw: Record<string, AnswerValue> = {};
  for (const q of manifest.setup?.questions ?? []) {
    const value = sampleAnswer(q);
    if (value !== undefined) raw[q.id] = value;
  }
  return validateAnswers(manifest, { ...raw, ...answers });
}

/** What a hire's setup form would hold: each default, and a plausible answer to a required question without one. */
function sampleAnswer(q: Question): AnswerValue | undefined {
  const empty = q.default === undefined || (Array.isArray(q.default) && q.default.length === 0) || (typeof q.default === "string" && q.default.trim() === "");
  if (!empty || !q.required) return q.default;
  switch (q.type) {
    case "single":
      return q.options[0]?.value;
    case "multi":
      return q.options[0] ? [q.options[0].value] : undefined;
    case "text":
      return "kolta-conformance";
    case "number":
      return q.min ?? (q.max !== undefined && q.max < 1 ? q.max : 1);
    case "toggle":
      return false;
  }
}

/** One part of a JWT. */
function jwtPart(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function describeError(error: unknown): string {
  const cause = error instanceof Error ? (error.cause as { code?: string; message?: string } | undefined) : undefined;
  return cause?.code ?? cause?.message ?? (error instanceof Error ? error.message : String(error));
}

export class MockKolta {
  readonly manifest: Manifest;
  readonly botId: string;
  /** Where events go; settable after start, for a bot that needs the kit's URL to start. */
  botUrl: string;
  /** How the bot reaches the kit: its Kolta URL. */
  url = "";
  readonly calls: ApiCall[] = [];
  readonly log: Recorded[] = [];
  readonly proposals: Proposal[] = [];
  readonly actions = new Map<string, ActionRecord>();
  readonly kitErrors: string[] = [];

  readonly #botJwk: PublicJwk;
  readonly #answers: Answers;
  readonly #key: KeyPair;
  readonly #signingKey: CryptoKey;
  readonly #server: Server;
  readonly #hires = new Map<string, Hire>();
  readonly #requestIds = new Map<string, number>();
  readonly #idempotency = new Map<string, { request: ActionRequest; response: ActionResponse }>();
  readonly #eventIds = new Set<string>();
  readonly #files = new Map<string, { hireId: string; name: string; type: string; body: Uint8Array }>();
  readonly #waiters = new Set<() => void>();
  readonly #owner = { id: newId("own"), display_name: "Kolta Conformance", locale: "vi" as const, timezone: "Asia/Ho_Chi_Minh" };

  private constructor(options: KitOptions, key: KeyPair, signingKey: CryptoKey) {
    this.manifest = options.manifest;
    this.botId = options.manifest.bot.id;
    this.botUrl = options.botUrl ?? "";
    this.#botJwk = options.botJwk;
    this.#answers = options.answers ?? {};
    this.#key = key;
    this.#signingKey = signingKey;
    this.#server = createServer((req, res) => {
      this.#handle(req, res).catch((error: unknown) => {
        this.kitErrors.push(`${req.method} ${req.url}: ${describeError(error)}`);
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal" }));
      });
    });
  }

  static async start(options: KitOptions): Promise<MockKolta> {
    // A key WebCrypto cannot import would otherwise fail every Bot API call as a kit error.
    await importPublicKey(options.botJwk).catch((error: unknown) => {
      throw new Error(`the bot's public JWK is not a usable ML-DSA-65 key: ${describeError(error)}`);
    });
    const key = await generateKeyPair();
    const signingKey = await importPrivateKey(key.privateJwk);
    const kit = new MockKolta(options, key, signingKey);
    const host = options.host ?? "127.0.0.1";
    await new Promise<void>((resolve, reject) => {
      kit.#server.once("error", reject);
      kit.#server.listen(options.port ?? 0, host, () => resolve());
    });
    const { port } = kit.#server.address() as AddressInfo;
    const shown = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host;
    kit.url = (options.publicUrl ?? `http://${shown}:${port}`).replace(/\/+$/, "");
    return kit;
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  // ---------- hires ----------

  /** A new active hire at seq 1, as Kolta would create it from the Manifest's setup. */
  newHire(): Hire {
    const m = this.manifest;
    const answers = hireAnswers(m, this.#answers);
    if (!answers.ok) throw new Error(`the kit could not fill the setup form: ${answers.errors.map((e) => `${e.at} ${e.message}`).join("; ")}`);
    const config = answers.value;
    const setup = effectiveSetup(m, config);
    const connections: Hire["connections"] = {};
    for (const c of m.connections ?? []) {
      const connector = c.connectors[0];
      if (connector !== undefined && (!c.show_if || matchesCondition(c.show_if, config))) connections[c.id] = { connector, status: "connected" };
    }
    const options = m.schedule?.trigger === "schedule" ? (m.schedule.options ?? []) : [];
    const option = options.length > 0 ? (m.schedule?.default ?? options[0]?.id) : undefined;
    const hire: Hire = {
      id: newId("hire"),
      seq: 1,
      status: "active",
      version: m.bot.version,
      autonomy: setup.autonomy,
      config,
      schedule: option === undefined ? null : { option, timezone: this.#owner.timezone },
      limits: setup.limits.map((l) => ({ action: l.action, per: l.per, max: l.max, used: 0 })),
      connections,
      owner: this.#owner,
      created_at: isoTime(),
    };
    const valid = validateHire(hire);
    if (!valid.ok) throw new Error(`the kit built an invalid hire: ${valid.errors.map((e) => `${e.at} ${e.message}`).join("; ")}`);
    this.#hires.set(hire.id, hire);
    return hire;
  }

  /** Kolta's current state of the hire: what GET /hires/{id} answers. */
  setHire(hire: Hire): void {
    this.#hires.set(hire.id, hire);
  }

  hire(id: string): Hire | undefined {
    return this.#hires.get(id);
  }

  // ---------- events to the bot ----------

  async token(hireId: string): Promise<HireToken> {
    const now = Math.floor(Date.now() / 1000);
    const head = jwtPart({ alg: "ML-DSA-65", typ: "JWT", kid: this.#key.kid });
    const claims = jwtPart({ iss: "kolta", aud: "kolta-mcp-gateway", sub: hireId, bot: this.botId, iat: now, exp: now + TOKEN_TTL_S, jti: crypto.randomUUID() });
    const signature = await crypto.subtle.sign({ name: "ML-DSA-65" }, this.#signingKey, utf8.encode(`${head}.${claims}`));
    return { value: `${head}.${claims}.${Buffer.from(signature).toString("base64url")}`, expires_at: isoTime((now + TOKEN_TTL_S) * 1000) };
  }

  /** An event as Kolta sends it (§5), checked against the schema: the kit must not send what Kolta never would. Checks that break it on purpose change the copy this returns. */
  async event(type: string, hire: Hire | null, data: Record<string, unknown>, options: { deadlineMs: number }): Promise<RawEvent> {
    const event: RawEvent = {
      protocol: "kolta.bot/v1",
      id: newId("evt"),
      type,
      time: isoTime(),
      attempt: 1,
      deadline_ms: Math.max(1, Math.min(900_000, Math.round(options.deadlineMs))),
      bot: { id: this.botId, version: this.manifest.bot.version },
      hire,
      token: hire === null ? null : await this.token(hire.id),
      data,
    };
    const valid = validateEvent(event);
    if (!valid.ok) throw new Error(`the kit built an invalid ${type} event: ${valid.errors.map((e) => `${e.at} ${e.message}`).join("; ")}`);
    return event;
  }

  /** POSTs a signed event to the bot and reads the whole answer (§5.2). Never throws for what the bot does. */
  async send(event: RawEvent, options: SendOptions): Promise<Exchange> {
    if (this.botUrl === "") throw new Error("botUrl is not set: give it to MockKolta.start, or set kit.botUrl once the bot listens");
    const body = JSON.stringify(event);
    const key = options.key ?? this.#key;
    const signed = await signRequest({
      privateJwk: key.privateJwk,
      kid: key.kid,
      target: options.target ?? botTarget(this.botId),
      requestId: String(event.id),
      body,
      ...(options.timestamp !== undefined && { timestamp: options.timestamp }),
    });
    const ex: Exchange = {
      event,
      ...(options.tamper && { tamper: options.tamper }),
      startedAt: Date.now(),
      status: 0,
      contentType: "",
      text: "",
      streamed: [],
      problems: [],
      invalid: [],
      warnings: [],
      maxGapMs: 0,
      cut: false,
    };
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs);
    try {
      const response = await fetch(this.botUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(options.headers ? options.headers(signed) : signed) },
        body: options.sendBody ?? body,
        signal: controller.signal,
        redirect: "manual",
      });
      ex.headersMs = Date.now() - ex.startedAt;
      ex.status = response.status;
      ex.contentType = response.headers.get("content-type") ?? "";
      if (response.status === 200 && ex.contentType.startsWith("text/event-stream") && response.body) {
        await this.#readStream(response.body, ex, options.cutAfterFirst === true ? () => controller.abort() : undefined);
      } else {
        const text = await response.text();
        ex.text = text.slice(0, TEXT_LIMIT);
        if (text !== "" && ex.contentType.startsWith("application/json")) {
          try {
            ex.json = JSON.parse(text);
          } catch {
            ex.problems.push(t("câu trả lời ghi application/json nhưng không phải JSON", "the answer says application/json but is not JSON"));
          }
        }
      }
    } catch (error) {
      if (!ex.cut) ex.failure = timedOut ? "timeout" : describeError(error);
    } finally {
      clearTimeout(timer);
      ex.totalMs = Date.now() - ex.startedAt;
    }
    return ex;
  }

  async #readStream(body: ReadableStream<Uint8Array>, ex: Exchange, cut: (() => void) | undefined): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let last = Date.now();
    let line = 0;
    const take = (text: string) => {
      line += 1;
      if (text === "" || text.startsWith(":")) return;
      const colon = text.indexOf(":");
      const field = colon === -1 ? text : text.slice(0, colon);
      const value = colon === -1 ? "" : text.slice(colon + 1).replace(/^ /, "");
      if (field === "event") return;
      if (field !== "data") {
        ex.warnings.push(t(`dòng ${line}: "${field}:" không có trong §5.2 (chỉ data:, event: và dòng chú thích)`, `line ${line}: "${field}:" is not in §5.2 (only data:, event: and comment lines)`));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        ex.problems.push(t(`dòng ${line}: data không phải JSON: ${value.slice(0, 120)}`, `line ${line}: data is not JSON: ${value.slice(0, 120)}`));
        return;
      }
      if (!isRecord(parsed)) {
        ex.problems.push(t(`dòng ${line}: data không phải một đối tượng JSON`, `line ${line}: data is not a JSON object`));
        return;
      }
      const valid = validateBotEvent(parsed);
      if (!valid.ok) ex.invalid.push(...pointers(valid.errors, `stream #${ex.streamed.length} `));
      ex.streamed.push({ event: parsed, at: Date.now() });
    };
    for (;;) {
      const { done, value } = await reader.read();
      const now = Date.now();
      ex.maxGapMs = Math.max(ex.maxGapMs, now - last);
      last = now;
      if (done) {
        buffer += decoder.decode();
        if (buffer !== "") {
          ex.warnings.push(t("stream kết thúc giữa một dòng", "the stream ended in the middle of a line"));
          take(buffer);
        }
        return;
      }
      const chunk = decoder.decode(value, { stream: true });
      if (ex.text.length < TEXT_LIMIT) ex.text += chunk.slice(0, TEXT_LIMIT - ex.text.length);
      buffer += chunk;
      const lines = buffer.split(/\r\n|\r|\n/);
      buffer = lines.pop() ?? "";
      for (const text of lines) {
        take(text);
        if (cut && ex.streamed.length > 0) {
          ex.cut = true;
          cut();
          await reader.cancel().catch(() => {});
          return;
        }
      }
    }
  }

  // ---------- what the bot said ----------

  /** Files inline events under their hire, as Kolta treats them like posted ones (§5.2). */
  record(hireId: string, events: ReadonlyArray<{ event: RawEvent; at: number }>, via: Recorded["via"]): void {
    for (const { event, at } of events) {
      const cards = event.cards;
      const holdsCards = (event.type === "message.complete" || event.type === "report") && Array.isArray(cards) && cards.length > 0;
      this.log.push({ at, hireId, event, via, ...(holdsCards && { messageId: newId("msg") }) });
    }
    this.#changed();
  }

  /** Resolves true once `ready` holds, false after `ms`. Checked again whenever the bot posts or calls. */
  async waitFor(ready: () => boolean, ms: number): Promise<boolean> {
    const end = Date.now() + ms;
    while (!ready()) {
      const left = end - Date.now();
      if (left <= 0) return false;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.#waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, left);
        this.#waiters.add(wake);
      });
    }
    return true;
  }

  #changed(): void {
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const wake of waiters) wake();
  }

  // ---------- the Bot API ----------

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const path = req.url ?? "/";
    const url = new URL(path, "http://kit.invalid");
    if (method === "GET" && url.pathname === "/.well-known/jwks.json") {
      reply(res, answer(200, { keys: [this.#key.publicJwk] }));
      return;
    }
    if (!url.pathname.startsWith("/bot/v1/")) {
      reply(res, refuse(404, "not_found"));
      return;
    }
    const route = url.pathname.slice("/bot/v1".length);
    const call: ApiCall = { at: Date.now(), method, path, status: 0 };
    this.calls.push(call);
    const done = (a: Answer) => {
      call.status = a.status;
      if (a.status >= 400 && isRecord(a.json) && typeof a.json.error === "string") call.error = a.json.error;
      reply(res, a);
      this.#changed();
    };

    const upload = method === "POST" && /^\/hires\/[^/]+\/files$/.test(route);
    const body = await readBody(req, upload ? UPLOAD_LIMIT : API_LIMIT);
    if (body === undefined) {
      done(refuse(413, "too_large", `at most ${upload ? UPLOAD_LIMIT : API_LIMIT} bytes`));
      return;
    }
    let target: string;
    try {
      target = requestTarget(method, path);
    } catch {
      call.refused = "bad_signature";
      done(refuse(401, "bad_signature"));
      return;
    }
    const check = await verifyRequest({
      headers: req.headersDistinct,
      body,
      target,
      // §4: the key must be registered on the bot named in Kolta-Bot.
      resolveKey: (kid, botId) => (botId === this.botId && kid === this.#botJwk.kid ? this.#botJwk : undefined),
    });
    const requestId = req.headersDistinct["kolta-request-id"]?.[0];
    if (requestId !== undefined) call.requestId = requestId;
    if (!check.ok) {
      call.refused = check.error;
      if (check.detail) call.refusedDetail = check.detail;
      done(refuse(401, check.error));
      return;
    }
    const now = Date.now();
    const seenAt = this.#requestIds.get(check.requestId);
    if (seenAt !== undefined && now - seenAt < REPLAY_WINDOW_MS) {
      call.refused = "replayed";
      done(refuse(401, "replayed"));
      return;
    }
    this.#requestIds.set(check.requestId, now);
    done(await this.#route(method, route, url, body, req, call));
  }

  async #route(method: string, route: string, url: URL, body: Uint8Array, req: IncomingMessage, call: ApiCall): Promise<Answer> {
    let segments: string[];
    try {
      segments = route.split("/").slice(1).map((p) => decodeURIComponent(p));
    } catch {
      return refuse(404, "not_found");
    }
    if (segments.length > 3) return refuse(404, "not_found");
    const [first, id, verb] = segments;
    const hireRoute = first === "hires" && id !== undefined;
    if (hireRoute) call.hireId = id;
    const hire = hireRoute ? this.#hires.get(id) : undefined;
    const notHers = refuse(404, "not_found", "not this bot's hire");
    const key = `${method} ${first}${id === undefined ? "" : "/:id"}${verb === undefined ? "" : `/${verb}`}`;
    call.route = key;
    switch (key) {
      case "POST hires/:id/events":
        return hire ? this.#postEvents(hire, body, call) : notHers;
      case "POST hires/:id/actions":
        return hire ? this.#postAction(hire, body, call) : notHers;
      case "POST actions/:id/result":
        return this.#postResult(id ?? "", body, call);
      case "GET hires/:id":
        return hire ? answer(200, hire) : notHers;
      case "GET hires": {
        const status = url.searchParams.get("status");
        const hires = [...this.#hires.values()].filter((h) => status === null || h.status === status);
        return answer(200, { hires, next_cursor: null });
      }
      case "POST hires/:id/token":
        return hire ? answer(200, await this.token(hire.id)) : notHers;
      case "POST hires/:id/files": {
        if (!hire) return notHers;
        const inactive = this.#inactive(hire);
        if (inactive) return inactive;
        const type = req.headers["content-type"];
        const name = req.headers["kolta-file-name"];
        if (typeof type !== "string" || type === "" || typeof name !== "string" || name === "") {
          return refuse(422, "invalid_input", "Content-Type and Kolta-File-Name are required");
        }
        const fileId = newId("file");
        this.#files.set(fileId, { hireId: hire.id, name, type, body });
        return answer(200, { file_id: fileId });
      }
      case "GET files/:id": {
        const file = this.#files.get(id ?? "");
        return file ? { status: 200, bytes: { body: file.body, type: file.type } } : refuse(404, "not_found");
      }
      case "GET me":
        // A bot started inside runConformance's botUrl function may ask before its URL is known: a valid body that
        // cannot be mistaken for a real address (.invalid is reserved) rather than "", which no Me parses.
        return answer(200, { id: this.botId, service_url: this.botUrl || UNSET_BOT_URL, versions: [{ version: this.manifest.bot.version, state: "draft" }] });
      default:
        return refuse(404, "not_found");
    }
  }

  #inactive(hire: Hire): Answer | undefined {
    // §6: 409 hire ended or paused. Kolta drops what such a hire sends (§5.3).
    return hire.status === "active" ? undefined : refuse(409, `hire_${hire.status}`, `the hire is ${hire.status}`);
  }

  #postEvents(hire: Hire, body: Uint8Array, call: ApiCall): Answer {
    const inactive = this.#inactive(hire);
    if (inactive) return inactive;
    const parsed = parseJson(body);
    if (!parsed.ok) return refuse(422, "invalid_input", "the body is not JSON");
    const valid = validateEventBatch(parsed.value);
    if (!valid.ok) {
      call.invalid = valid.errors;
      return invalidBody(valid.errors);
    }
    const at = Date.now();
    const fresh = valid.value.events.filter((event) => {
      // §6.1: a repeated id is ignored.
      if (event.id === undefined) return true;
      const key = `${hire.id}\n${event.id}`;
      if (this.#eventIds.has(key)) return false;
      this.#eventIds.add(key);
      return true;
    });
    this.record(
      hire.id,
      fresh.map((event) => ({ event: event as unknown as RawEvent, at })),
      "api",
    );
    return answer(200, { accepted: fresh.length });
  }

  #postAction(hire: Hire, body: Uint8Array, call: ApiCall): Answer {
    const parsed = parseJson(body);
    if (!parsed.ok) return refuse(422, "invalid_input", "the body is not JSON");
    const valid = validateActionRequest(parsed.value);
    if (!valid.ok) {
      call.invalid = valid.errors;
      return invalidBody(valid.errors);
    }
    const request = valid.value;
    // §7.2: an action declared via a connection is asked at the MCP Gateway, by calling its tool, never here.
    const declared = this.manifest.actions?.find((a) => a.id === request.action);
    if (declared !== undefined && declared.via !== "bot") {
      const why = { at: "/action", message: `"${declared.id}" is declared via a connection: call its tool at the MCP Gateway (§9)` };
      call.invalid = [why];
      call.refusedAs = "connection_action";
      return refuse(422, "invalid_input", why.message, why.at);
    }
    // Kolta's order: the params first. unknown_action and invalid_params record nothing (§7.2: action_id null), so
    // they neither meet a key already used nor bind one: the corrected call is decided afresh.
    const check = checkParams(this.manifest, request.action, request.params);
    // §7.2: the same idempotency_key always returns the same action; with another action or other params it is 409.
    const idempotency = `${hire.id}\n${request.idempotency_key}`;
    const earlier = check.ok ? this.#idempotency.get(idempotency) : undefined;
    if (earlier) {
      if (earlier.request.action === request.action && isDeepStrictEqual(earlier.request.params, request.params)) return answer(200, earlier.response);
      const other = earlier.request.action === request.action ? "other params" : `action "${earlier.request.action}"`;
      const why = { at: "/idempotency_key", message: `was already used with ${other}` };
      call.invalid = [why];
      call.refusedAs = "idempotency_conflict";
      return refuse(409, "conflict", why.message, why.at);
    }
    let response: ActionResponse;
    if (!check.ok) {
      response = { action_id: null, decision: "deny", reason: check.reason, expires_at: null };
    } else if (hire.status !== "active") {
      response = { action_id: newId("act"), decision: "deny", reason: hire.status === "ended" ? "hire_ended" : "hire_paused", expires_at: null };
    } else {
      // The kit always asks, so the bot shows that it waits for action.resolved. The reason is the one Kolta gives
      // when the hire's level is too low; an action the level would let run is asked as if the owner always wanted to.
      const from = AUTO_FROM_LEVEL[check.action.class];
      // from > autonomy >= 1, so from is 2 to 5.
      const reason = from !== null && from > hire.autonomy ? (`needs_level_${from as 2 | 3 | 4 | 5}` as const) : "always_ask";
      const actionId = newId("act");
      const expiresIn = check.action.expires_in_s ?? 86_400;
      response = { action_id: actionId, decision: "ask", reason, expires_at: isoTime(Date.now() + expiresIn * 1000) };
      this.actions.set(actionId, { id: actionId, hireId: hire.id, request, action: check.action, status: "pending", results: [] });
    }
    this.proposals.push({
      at: Date.now(),
      hireId: hire.id,
      request,
      response,
      ...(check.ok && { action: check.action }),
      ...(!check.ok && check.reason === "invalid_params" && { missing: check.missing, ...(check.badAmount !== undefined && { badAmount: check.badAmount }) }),
    });
    if (response.action_id !== null) this.#idempotency.set(idempotency, { request, response });
    return answer(200, response);
  }

  #postResult(actionId: string, body: Uint8Array, call: ApiCall): Answer {
    const action = this.actions.get(actionId);
    if (!action) return refuse(404, "not_found", "no such action");
    call.hireId = action.hireId;
    const parsed = parseJson(body);
    if (!parsed.ok) return refuse(422, "invalid_input", "the body is not JSON");
    const valid = validateActionResult(parsed.value);
    if (!valid.ok) {
      call.invalid = valid.errors;
      return invalidBody(valid.errors);
    }
    action.results.push({ at: Date.now(), body: valid.value, whileStatus: action.status });
    return answer(200, { ok: true });
  }
}

function reply(res: ServerResponse, a: Answer): void {
  if (a.bytes) {
    res.writeHead(a.status, { "Content-Type": a.bytes.type, "Content-Length": a.bytes.body.byteLength });
    res.end(a.bytes.body);
    return;
  }
  const text = JSON.stringify(a.json ?? null);
  res.writeHead(a.status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}
