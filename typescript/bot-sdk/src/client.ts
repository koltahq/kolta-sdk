// The Bot API (§6) as a bot calls it: every request signed with the bot's key (§4).
import { requestTarget, signRequest } from "@koltahq/contract/signature";
import {
  parseActionResponse,
  parseActionResultAccepted,
  parseErrorBody,
  parseEventsAccepted,
  parseFileUploaded,
  parseHire,
  parseHireList,
  parseHireToken,
  parseMe,
} from "@koltahq/contract/receive";
import type {
  ActionResult,
  ActionResultAccepted,
  BotEvent,
  EventsAccepted,
  FileUploaded,
  Hire,
  HireList,
  HireStatus,
  HireToken,
  ParamValue,
  PrivateJwk,
  ReceivedActionResponse,
  ReceivedMe,
  Result,
} from "@koltahq/contract";
import { checkOutgoing } from "./events.js";

/** Time, for tests that must not wait: `now` in epoch milliseconds. */
export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  // The handle is whatever this runtime's own setTimeout returned.
  clearTimeout: (handle) => clearTimeout(handle as Parameters<typeof clearTimeout>[0]),
};

export function sleep(clock: Clock, ms: number): Promise<void> {
  return new Promise((resolve) => {
    clock.setTimeout(resolve, ms);
  });
}

export type FetchLike = (request: Request) => Promise<Response>;

export interface KoltaClientOptions {
  botId: string;
  /** The bot's private JWK, with its kid. */
  key: PrivateJwk;
  /** Kolta's base URL, e.g. https://kolta.example; the Bot API is <url>/bot/v1. */
  url: string;
  fetch?: FetchLike;
  clock?: Clock;
}

export interface ProposeActionInput {
  /** The same key always returns the same action: it is never created or run twice (§7.2). */
  idempotencyKey: string;
  /** An action id from the Manifest. */
  action: string;
  params: Record<string, ParamValue>;
  /** Shown to the owner as the bot's words. */
  note?: string;
}

export interface UploadInput {
  name: string;
  mime: string;
  body: Uint8Array | ArrayBuffer | Blob | string;
}

/** The Bot API calls that name a hire, bound to one. */
export interface HireClient {
  readonly hireId: string;
  postEvents(events: readonly BotEvent[]): Promise<EventsAccepted>;
  proposeAction(input: ProposeActionInput): Promise<ReceivedActionResponse>;
  actionResult(actionId: string, result: ActionResult): Promise<ActionResultAccepted>;
  getHire(): Promise<Hire>;
  hireToken(): Promise<HireToken>;
  uploadFile(file: UploadInput): Promise<FileUploaded>;
  downloadFile(fileId: string): Promise<Response>;
}

/** Kolta answered with an error status (§6: `{ error, message, at }`). */
export class KoltaApiError extends Error {
  override readonly name = "KoltaApiError";
  /**
   * The HTTP status, which says more than `code`: v1 names few codes. For proposeAction (§7.2), 409 is an
   * idempotency key used with another action or other params, and 422 at `/action` an action declared via a
   * connection, which the bot calls at the MCP Gateway instead.
   */
  readonly status: number;
  /** The `error` of the body, or http_<status> when the body had none. */
  readonly code: string;
  /** JSON Pointer into the request body, when Kolta gave one. */
  readonly at: string | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(status: number, code: string, message: string, at?: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.at = at;
    this.retryAfterMs = retryAfterMs;
  }
}

const MAX_ATTEMPTS = 4;
/** A longer Retry-After is the caller's to wait out, not a hidden pause inside one call. */
const MAX_RETRY_AFTER_MS = 60_000;
const JSON_TYPE = { "Content-Type": "application/json" };

/** Equal jitter: half the step fixed, half random, so retrying bots spread out. */
function backoff(attempt: number): number {
  const step = 250 * 2 ** (attempt - 1);
  return step / 2 + Math.random() * (step / 2);
}

function parseRetryAfter(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  if (/^\d+$/.test(header.trim())) return Number(header.trim()) * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

async function bytesOf(body: UploadInput["body"]): Promise<Uint8Array> {
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  return new Uint8Array(body);
}

const segment = encodeURIComponent;

interface CallInit {
  body?: string | Uint8Array;
  headers?: Record<string, string>;
  /** Only for calls Kolta makes idempotent: event ids, idempotency keys, reads, results. */
  retry: boolean;
}

export class KoltaClient {
  readonly botId: string;
  readonly #key: PrivateJwk;
  readonly #base: string;
  readonly #fetch: FetchLike;
  readonly #clock: Clock;

  constructor(options: KoltaClientOptions) {
    this.botId = options.botId;
    this.#key = options.key;
    this.#base = options.url.replace(/\/+$/, "");
    this.#fetch = options.fetch ?? ((request) => fetch(request));
    this.#clock = options.clock ?? systemClock;
  }

  /** Events without an id get one, so a retried batch cannot post them twice (Kolta ignores a repeated id, §6.1). */
  async postEvents(hireId: string, events: readonly BotEvent[]): Promise<EventsAccepted> {
    const body = { events: events.map((event) => (event.id === undefined ? { ...event, id: crypto.randomUUID() } : event)) };
    await checkOutgoing("validateEventBatch", body, "POST /hires/{hire_id}/events");
    return this.#json("POST", `/hires/${segment(hireId)}/events`, parseEventsAccepted, { body: JSON.stringify(body), headers: JSON_TYPE, retry: true });
  }

  /**
   * §7.2. Throws KoltaApiError 409 when the idempotency key was already used with another action or other params,
   * and 422 for an action declared via a connection: that one is called as a tool at the MCP Gateway (§9).
   */
  async proposeAction(hireId: string, input: ProposeActionInput): Promise<ReceivedActionResponse> {
    const body = {
      idempotency_key: input.idempotencyKey,
      action: input.action,
      params: input.params,
      ...(input.note !== undefined && { note: input.note }),
    };
    await checkOutgoing("validateActionRequest", body, "POST /hires/{hire_id}/actions");
    return this.#json("POST", `/hires/${segment(hireId)}/actions`, parseActionResponse, { body: JSON.stringify(body), headers: JSON_TYPE, retry: true });
  }

  /** How a `via: "bot"` action went. Kolta records one result per action, so repeating it is safe. */
  async actionResult(actionId: string, result: ActionResult): Promise<ActionResultAccepted> {
    const body = { status: result.status, summary: result.summary };
    await checkOutgoing("validateActionResult", body, "POST /actions/{action_id}/result");
    return this.#json("POST", `/actions/${segment(actionId)}/result`, parseActionResultAccepted, { body: JSON.stringify(body), headers: JSON_TYPE, retry: true });
  }

  getHire(hireId: string): Promise<Hire> {
    return this.#json("GET", `/hires/${segment(hireId)}`, parseHire, { retry: true });
  }

  listHires(query: { status?: HireStatus; cursor?: string } = {}): Promise<HireList> {
    const search = new URLSearchParams();
    if (query.status !== undefined) search.set("status", query.status);
    if (query.cursor !== undefined) search.set("cursor", query.cursor);
    const text = search.toString();
    return this.#json("GET", `/hires${text === "" ? "" : `?${text}`}`, parseHireList, { retry: true });
  }

  /** Every hire of this bot, page after page: what a bot reads to rebuild lost state. */
  async *allHires(query: { status?: HireStatus } = {}): AsyncGenerator<Hire, void, undefined> {
    let cursor: string | undefined;
    do {
      const page = await this.listHires({ ...query, ...(cursor !== undefined && { cursor }) });
      yield* page.hires;
      cursor = page.next_cursor ?? undefined;
    } while (cursor !== undefined);
  }

  /** Asking twice only mints a second token, so it is retried like a read. */
  hireToken(hireId: string): Promise<HireToken> {
    return this.#json("POST", `/hires/${segment(hireId)}/token`, parseHireToken, { retry: true });
  }

  /** Not retried: a second upload would store a second file. */
  async uploadFile(hireId: string, file: UploadInput): Promise<FileUploaded> {
    const headers = {
      "Content-Type": file.mime,
      // A header carries ASCII only; the name is percent-encoded UTF-8.
      "Kolta-File-Name": encodeURIComponent(file.name),
    };
    return this.#json("POST", `/hires/${segment(hireId)}/files`, parseFileUploaded, { body: await bytesOf(file.body), headers, retry: false });
  }

  /** The 2xx Response, to stream or read; its Content-Type is the file's. */
  downloadFile(fileId: string): Promise<Response> {
    return this.#send("GET", `/files/${segment(fileId)}`, { retry: true });
  }

  /** A version state v1 may add arrives as it is (§10). */
  me(): Promise<ReceivedMe> {
    return this.#json("GET", "/me", parseMe, { retry: true });
  }

  forHire(hireId: string): HireClient {
    return {
      hireId,
      postEvents: (events) => this.postEvents(hireId, events),
      proposeAction: (input) => this.proposeAction(hireId, input),
      actionResult: (actionId, result) => this.actionResult(actionId, result),
      getHire: () => this.getHire(hireId),
      hireToken: () => this.hireToken(hireId),
      uploadFile: (file) => this.uploadFile(hireId, file),
      downloadFile: (fileId) => this.downloadFile(fileId),
    };
  }

  async #json<T>(method: string, path: string, parse: (value: unknown) => Result<T>, init: CallInit): Promise<T> {
    const response = await this.#send(method, path, init);
    const text = await response.text();
    let parsed: Result<T>;
    try {
      parsed = parse(JSON.parse(text));
    } catch {
      parsed = { ok: false, errors: [{ at: "", message: "is not JSON" }] };
    }
    if (!parsed.ok) {
      const first = parsed.errors[0];
      throw new KoltaApiError(response.status, "bad_response", `${method} ${path}: Kolta's answer does not parse: ${first?.at} ${first?.message}`);
    }
    return parsed.value;
  }

  async #send(method: string, path: string, init: CallInit): Promise<Response> {
    const url = new URL(`${this.#base}/bot/v1${path}`);
    // Signed exactly as it goes on the request line.
    const target = requestTarget(method, `${url.pathname}${url.search}`);
    for (let attempt = 1; ; attempt += 1) {
      // A fresh request id every attempt: Kolta refuses one it has seen (§4). Event ids and idempotency keys make the retry safe.
      const signed = await signRequest({
        privateJwk: this.#key,
        kid: this.#key.kid,
        botId: this.botId,
        target,
        requestId: crypto.randomUUID(),
        timestamp: Math.floor(this.#clock.now() / 1000),
        ...(init.body !== undefined && { body: init.body }),
      });
      const last = !init.retry || attempt >= MAX_ATTEMPTS;
      let response: Response;
      try {
        response = await this.#fetch(new Request(url, { method, headers: { ...init.headers, ...signed }, ...(init.body !== undefined && { body: init.body }) }));
      } catch (error) {
        if (last) throw error;
        await sleep(this.#clock, backoff(attempt));
        continue;
      }
      if (response.ok) return response;
      const retryable = response.status === 429 || response.status >= 500;
      const after = response.status === 429 ? parseRetryAfter(response.headers.get("Retry-After"), this.#clock.now()) : undefined;
      const wait = after ?? backoff(attempt);
      if (last || !retryable || wait > MAX_RETRY_AFTER_MS) throw await apiError(response, method, path, after);
      await response.body?.cancel();
      await sleep(this.#clock, wait);
    }
  }
}

async function apiError(response: Response, method: string, path: string, retryAfter: number | undefined): Promise<KoltaApiError> {
  const text = await response.text().catch(() => "");
  let body: { error: string; message?: string; at?: string } | undefined;
  try {
    const parsed = parseErrorBody(JSON.parse(text));
    if (parsed.ok) body = parsed.value;
  } catch {
    // Not JSON: a proxy's page, say. The status is all there is.
  }
  const code = body?.error ?? `http_${response.status}`;
  const detail = body?.message === undefined ? "" : `: ${body.message}`;
  const at = body?.at === undefined ? "" : ` (at ${body.at})`;
  return new KoltaApiError(response.status, code, `${method} ${path} answered ${response.status} ${code}${detail}${at}`, body?.at, retryAfter);
}
