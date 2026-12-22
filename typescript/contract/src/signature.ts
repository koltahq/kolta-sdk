// §4. WebCrypto only (globalThis.crypto.subtle), so this runs in Node 24,
// browsers, Deno, Bun and workers alike.
import type { PrivateJwk, PublicJwk } from "./types.js";

export const PROTOCOL = "kolta.bot/v1";

export const HEADERS = {
  keyId: "Kolta-Key-Id",
  timestamp: "Kolta-Timestamp",
  requestId: "Kolta-Request-Id",
  contentSha256: "Kolta-Content-SHA256",
  signature: "Kolta-Signature",
  bot: "Kolta-Bot",
} as const;

/** §4: the one algorithm of v1, by its WebCrypto and JOSE name. */
export const SIGNATURE_ALGORITHM = "ML-DSA-65";

/** WebCrypto's CryptoKey, by the global's own type: DOM and Node name it differently. */
type WebKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/**
 * The key that verifies. Rejects when WebCrypto cannot use it, a key of another kind included.
 * Only the public members, so a private JWK passed by mistake still imports as a public key.
 */
export function importPublicKey({ kty, alg, pub }: PublicJwk): Promise<WebKey> {
  const jwk = { kty, alg, pub };
  return crypto.subtle.importKey("jwk", jwk, { name: SIGNATURE_ALGORITHM }, false, ["verify"]);
}

/** The key that signs. Rejects when WebCrypto cannot use it. */
export function importPrivateKey({ kty, alg, pub, priv }: PrivateJwk): Promise<WebKey> {
  const jwk = { kty, alg, pub, priv };
  return crypto.subtle.importKey("jwk", jwk, { name: SIGNATURE_ALGORITHM }, false, ["sign"]);
}

/** The public half of a private JWK, built from the public members alone, so nothing secret can ride along. */
export function publicJwkOf({ kty, alg, pub, kid }: PrivateJwk): PublicJwk {
  return { kty, alg, pub, kid };
}

/** A private JWK with its kid, by shape: read from configuration, before WebCrypto sees it. */
export function isPrivateJwk(value: unknown): value is PrivateJwk {
  if (typeof value !== "object" || value === null) return false;
  const { kty, alg, pub, priv, kid } = value as Record<string, unknown>;
  return kty === "AKP" && alg === SIGNATURE_ALGORITHM && typeof pub === "string" && typeof priv === "string" && typeof kid === "string" && kid !== "";
}

const utf8 = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function bytesOf(body: Uint8Array | string | undefined): Uint8Array<ArrayBuffer> {
  if (body === undefined) return new Uint8Array();
  if (typeof body === "string") return utf8.encode(body);
  // WebCrypto wants an ArrayBuffer-backed view; a copy also covers SharedArrayBuffer and Node Buffers.
  return new Uint8Array(body);
}

// §4 Formats: one grammar for each header, used by both sides, so signRequest never emits what verifyRequest refuses.
const KID = /^[\x21-\x7e]{1,128}$/;
const REQUEST_ID = /^[\x21-\x7e]{1,128}$/;
/** §4: 1 to 12 decimal digits; leading zeros allowed. */
const TIMESTAMP = /^[0-9]{1,12}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** Unpadded base64url of the 3309 bytes of an ML-DSA-65 signature. */
const SIGNATURE = /^v1=([A-Za-z0-9_-]{4412})$/;
/** §3 `bot.id`, as manifest.schema.json BotId has it. */
export const BOT_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;

const BOT_TARGET_PREFIX = "bot:";

export function botTarget(botId: string): string {
  return `${BOT_TARGET_PREFIX}${botId}`;
}

/** A request to a bot (target bot:<id>) comes from Kolta; any other target is a bot calling Kolta. */
function fromBot(target: string): boolean {
  return !target.startsWith(BOT_TARGET_PREFIX);
}

/** `pathAndQuery` exactly as sent on the request line, e.g. req.url in node:http. */
export function requestTarget(method: string, pathAndQuery: string): string {
  if (!/^[A-Za-z]+$/.test(method)) throw new Error(`bad method "${method}"`);
  if (!/^\/\S*$/.test(pathAndQuery)) throw new Error(`bad path "${pathAndQuery}"`);
  return `${method.toUpperCase()} ${pathAndQuery}`;
}

export interface SigningParts {
  /** As the Kolta-Timestamp header carries it: a receiver passes the header text, which may have leading zeros. */
  timestamp: number | string;
  requestId: string;
  target: string;
  contentSha256: string;
}

export function signingString(parts: SigningParts): string {
  const fields = [String(parts.timestamp), parts.requestId, parts.target, parts.contentSha256];
  // A line break inside a field would let one signed string read as another.
  if (fields.some((f) => /[\r\n]/.test(f))) throw new Error("signing string fields must not contain line breaks");
  return [PROTOCOL, ...fields].join("\n");
}

/** Lowercase hex SHA-256 of the raw body; of the empty string when there is none. */
export async function contentSha256(body?: Uint8Array | string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytesOf(body))));
}

/** An ML-DSA-65 key; its kid is the RFC 7638 thumbprint, derived from the key, so it never collides by accident. */
export async function generateKeyPair(): Promise<{ kid: string; publicJwk: PublicJwk; privateJwk: PrivateJwk }> {
  const pair = (await crypto.subtle.generateKey({ name: SIGNATURE_ALGORITHM }, true, ["sign", "verify"])) as WebKey | { privateKey: WebKey };
  if (!("privateKey" in pair)) throw new Error("ML-DSA-65 key generation returned a single key");
  // `pub` and `priv` are the members of an ML-DSA JWK, which WebCrypto's own type does not list.
  const { pub, priv } = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as { pub?: string; priv?: string };
  if (typeof pub !== "string" || typeof priv !== "string") throw new Error("ML-DSA-65 JWK export failed");
  const canonical = `{"alg":"ML-DSA-65","kty":"AKP","pub":"${pub}"}`;
  const kid = toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(canonical))));
  const publicJwk: PublicJwk = { kty: "AKP", alg: "ML-DSA-65", pub, kid };
  return { kid, publicJwk, privateJwk: { ...publicJwk, priv } };
}

export interface SignRequestInput {
  privateJwk: PrivateJwk;
  kid: string;
  /** botTarget(botId) for Kolta → bot, requestTarget(method, path) for bot → Kolta. */
  target: string;
  body?: Uint8Array | string;
  /** For an event, the event id. */
  requestId: string;
  /** Unix seconds; now by default. */
  timestamp?: number;
  /** Required on requests from a bot (adds Kolta-Bot), not allowed on requests to one. */
  botId?: string;
}

/** Throws on a field verifyRequest would refuse. */
export async function signRequest(input: SignRequestInput): Promise<Record<string, string>> {
  const timestamp = input.timestamp ?? Math.floor(Date.now() / 1000);
  if (!(Number.isSafeInteger(timestamp) && timestamp >= 0 && timestamp < 1e12)) {
    throw new Error(`timestamp must be whole unix seconds of at most 12 digits, got ${timestamp}`);
  }
  if (!REQUEST_ID.test(input.requestId)) throw new Error("requestId must be 1..128 visible ASCII characters");
  if (!KID.test(input.kid)) throw new Error("kid must be 1..128 visible ASCII characters");
  if (fromBot(input.target) !== (input.botId !== undefined)) {
    throw new Error("botId is required on a request to Kolta and not allowed on a request to a bot");
  }
  if (input.botId !== undefined && !BOT_ID_PATTERN.test(input.botId)) throw new Error(`bad botId "${input.botId}"`);
  const digest = await contentSha256(input.body);
  const key = await importPrivateKey(input.privateJwk);
  const text = signingString({ timestamp, requestId: input.requestId, target: input.target, contentSha256: digest });
  const signature = new Uint8Array(await crypto.subtle.sign({ name: SIGNATURE_ALGORITHM }, key, utf8.encode(text)));
  return {
    [HEADERS.keyId]: input.kid,
    [HEADERS.timestamp]: String(timestamp),
    [HEADERS.requestId]: input.requestId,
    [HEADERS.contentSha256]: digest,
    [HEADERS.signature]: `v1=${toBase64Url(signature)}`,
    ...(input.botId !== undefined && { [HEADERS.bot]: input.botId }),
  };
}

/**
 * §4: the `error` of a 401 body. verifyRequest returns every code but
 * "replayed", which comes from the caller's replay check.
 */
export type VerifyError = "bad_signature" | "stale" | "replayed" | "unknown_key";
export type VerifyResult =
  | { ok: true; kid: string; requestId: string; timestamp: number; /** Kolta-Bot, on a request from a bot. */ botId?: string }
  | {
      ok: false;
      error: Exclude<VerifyError, "replayed">;
      /** For logs, never for the wire: why the request counts as bad_signature. */
      detail?: "malformed" | "bad_digest";
    };

/** Fetch's Headers, from any realm or library. */
interface HeaderGetter {
  get(name: string): string | null;
}

export interface VerifyRequestInput {
  /** Any casing: a Headers-like object, or a plain object such as node's req.headers or req.headersDistinct. */
  headers: HeaderGetter | Record<string, string | string[] | undefined>;
  body?: Uint8Array | string;
  /** Built by the receiver from what it knows, never taken from the request: botTarget(own id) or requestTarget(req.method, req.url). */
  target: string;
  /**
   * May fetch (refetch the JWKS on an unknown kid). On a request from a bot,
   * `botId` is its Kolta-Bot header, which the signature does not cover:
   * return the key only if it is registered on that bot.
   */
  resolveKey: (kid: string, botId?: string) => PublicJwk | undefined | Promise<PublicJwk | undefined>;
  now?: Date;
  /** Seconds; 300 by default (§4). */
  toleranceSeconds?: number;
}

function headerReader(headers: VerifyRequestInput["headers"]): (name: string) => string | undefined | null {
  if (typeof headers.get === "function") {
    const getter = headers as HeaderGetter;
    // A repeated header comes back joined with ", ", which no header grammar here accepts.
    return (name) => getter.get(name) ?? undefined;
  }
  const byName = new Map<string, string | string[] | undefined>();
  const twice = new Set<string>();
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (byName.has(lower)) twice.add(lower);
    byName.set(lower, value);
  }
  // null = present but ambiguous (repeated, or the same name in two casings).
  return (name) => {
    const lower = name.toLowerCase();
    const value = byName.get(lower);
    if (twice.has(lower)) return null;
    if (Array.isArray(value)) return value.length === 1 ? value[0] : null;
    return value;
  };
}

/**
 * Checks, in the order §4 requires: key, signature, timestamp, body digest.
 * ML-DSA-65 is the only algorithm: nothing in a request can name another.
 * A request from a bot (any target but bot:<id>) must carry exactly one
 * Kolta-Bot; it is passed to `resolveKey` and returned as `botId`.
 *
 * Replay protection is the caller's job, because it needs storage: after an
 * ok result, reject a requestId already accepted in the last 10 minutes
 * with `replayed`, unless it is a redelivered event (§5.3), which is answered
 * again without redoing the work.
 *
 * Throws when `resolveKey` returns a key WebCrypto cannot import, or on an
 * invalid `now` or `toleranceSeconds`: those are the receiver being wrong,
 * not the request.
 */
export async function verifyRequest(input: VerifyRequestInput): Promise<VerifyResult> {
  const tolerance = input.toleranceSeconds ?? 300;
  if (!(Number.isFinite(tolerance) && tolerance >= 0)) throw new RangeError(`toleranceSeconds must be a number >= 0, got ${tolerance}`);
  const nowMs = (input.now ?? new Date()).getTime();
  if (!Number.isFinite(nowMs)) throw new RangeError("now is an invalid Date");

  const read = headerReader(input.headers);
  const kid = read(HEADERS.keyId);
  const timestamp = read(HEADERS.timestamp);
  const requestId = read(HEADERS.requestId);
  const digest = read(HEADERS.contentSha256);
  const [, signature] = SIGNATURE.exec(read(HEADERS.signature) ?? "") ?? [];
  const bot = fromBot(input.target);
  const botId = bot ? read(HEADERS.bot) : undefined;
  if (
    !kid ||
    !KID.test(kid) ||
    !timestamp ||
    !TIMESTAMP.test(timestamp) ||
    !requestId ||
    !REQUEST_ID.test(requestId) ||
    !digest ||
    !SHA256_HEX.test(digest) ||
    !signature ||
    (bot && !(botId && BOT_ID_PATTERN.test(botId)))
  ) {
    return { ok: false, error: "bad_signature", detail: "malformed" };
  }

  const jwk = await input.resolveKey(kid, botId ?? undefined);
  if (!jwk) return { ok: false, error: "unknown_key" };
  const key = await importPublicKey(jwk);
  // The header text, not Number(timestamp): "0123" is decimal digits and is what the sender signed.
  const text = signingString({ timestamp, requestId, target: input.target, contentSha256: digest });
  if (!(await crypto.subtle.verify({ name: SIGNATURE_ALGORITHM }, key, fromBase64Url(signature), utf8.encode(text)))) {
    return { ok: false, error: "bad_signature" };
  }

  // Written as !(x <= tolerance) so a NaN can only ever fail.
  const seconds = Number(timestamp);
  if (!(Math.abs(Math.floor(nowMs / 1000) - seconds) <= tolerance)) return { ok: false, error: "stale" };

  if ((await contentSha256(input.body)) !== digest) return { ok: false, error: "bad_signature", detail: "bad_digest" };

  return { ok: true, kid, requestId, timestamp: seconds, ...(botId ? { botId } : {}) };
}
