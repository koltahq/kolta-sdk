import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import vectors from "../fixtures/signature-vectors.json" with { type: "json" };
import {
  botTarget,
  contentSha256,
  generateKeyPair,
  importPrivateKey,
  isPrivateJwk,
  publicJwkOf,
  requestTarget,
  SIGNATURE_ALGORITHM,
  signingString,
  signRequest,
  validateEvent,
  parseJwks,
  validateJwks,
  verifyRequest,
  type PrivateJwk,
  type PublicJwk,
} from "../src/index.js";

const TIMESTAMP = 1795961002;
const NOW = new Date(TIMESTAMP * 1000);
const BODY = '{"events":[{"type":"progress","text":"Đang xem lịch"}]}';
const TARGET = requestTarget("POST", "/bot/v1/hires/hire_123/events");

const keys = await generateKeyPair();
const other = await generateKeyPair();
// Like a real key store: a bot's key is found only under that bot.
const resolveKey = (kid: string, botId?: string) => (kid === keys.kid && botId === "cally" ? keys.publicJwk : undefined);
const MALFORMED = { ok: false, error: "bad_signature", detail: "malformed" };
const jwksWithKid = (kid: string) => ({ keys: [{ ...keys.publicJwk, kid }] });

async function signed(overrides: Partial<Parameters<typeof signRequest>[0]> = {}) {
  return signRequest({
    privateJwk: keys.privateJwk,
    kid: keys.kid,
    target: TARGET,
    body: BODY,
    requestId: "req_1",
    timestamp: TIMESTAMP,
    botId: "cally",
    ...overrides,
  });
}

async function verify(headers: Parameters<typeof verifyRequest>[0]["headers"], overrides: Partial<Parameters<typeof verifyRequest>[0]> = {}) {
  return verifyRequest({ headers, body: BODY, target: TARGET, resolveKey, now: NOW, ...overrides });
}

describe("signRequest / verifyRequest", () => {
  it("round trips", async () => {
    const headers = await signed();
    expect(headers["Kolta-Bot"]).toBe("cally");
    expect(await verify(headers)).toEqual({ ok: true, kid: keys.kid, requestId: "req_1", timestamp: TIMESTAMP, botId: "cally" });
  });

  it("round trips a request to a bot, which carries no Kolta-Bot", async () => {
    const target = botTarget("cally");
    const headers = await signed({ target, botId: undefined, requestId: "evt_1" });
    expect(headers).not.toHaveProperty("Kolta-Bot");
    const seen: Array<string | undefined> = [];
    const result = await verify(headers, {
      target,
      resolveKey: (kid, botId) => {
        seen.push(botId);
        return kid === keys.kid ? keys.publicJwk : undefined;
      },
    });
    expect(result).toEqual({ ok: true, kid: keys.kid, requestId: "evt_1", timestamp: TIMESTAMP });
    expect(seen).toEqual([undefined]);
  });

  it("round trips a byte body and no body", async () => {
    const bytes = new TextEncoder().encode(BODY);
    expect((await verify(await signed({ body: bytes }), { body: bytes })).ok).toBe(true);
    const empty = await signed({ body: undefined });
    expect(empty["Kolta-Content-SHA256"]).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect((await verify(empty, { body: "" })).ok).toBe(true);
    expect((await verify(empty, { body: undefined })).ok).toBe(true);
  });

  it("rejects a tampered body", async () => {
    // §4 has no digest code: the wire answer is bad_signature.
    expect(await verify(await signed(), { body: BODY.replace("Đang", "Đã") })).toEqual({
      ok: false,
      error: "bad_signature",
      detail: "bad_digest",
    });
  });

  it("rejects a tampered digest header, even with a body that matches it", async () => {
    const tampered = '{"events":[]}';
    const headers = { ...(await signed()), "Kolta-Content-SHA256": await contentSha256(tampered) };
    expect(await verify(headers, { body: tampered })).toEqual({ ok: false, error: "bad_signature" });
  });

  it.each([
    ["Kolta-Request-Id", "req_2"],
    ["Kolta-Timestamp", String(TIMESTAMP + 1)],
  ])("rejects a tampered %s", async (name, value) => {
    const headers = { ...(await signed()), [name]: value };
    expect(await verify(headers)).toEqual({ ok: false, error: "bad_signature" });
  });

  it("rejects a request signed for another target", async () => {
    const headers = await signed();
    const target = requestTarget("POST", "/bot/v1/hires/hire_456/events");
    expect(await verify(headers, { target })).toEqual({ ok: false, error: "bad_signature" });
  });

  it("rejects the wrong key", async () => {
    const headers = await signed();
    const wrong = await verify(headers, { resolveKey: () => other.publicJwk });
    expect(wrong).toEqual({ ok: false, error: "bad_signature" });
  });

  it("rejects an unknown kid", async () => {
    const headers = await signed({ privateJwk: other.privateJwk, kid: other.kid });
    expect(await verify(headers)).toEqual({ ok: false, error: "unknown_key" });
  });

  it("accepts an async key lookup", async () => {
    const headers = await signed();
    const result = await verify(headers, { resolveKey: async (kid, botId) => resolveKey(kid, botId) });
    expect(result.ok).toBe(true);
  });

  it("passes Kolta-Bot to resolveKey and does not find a key under another bot", async () => {
    const headers = await signed();
    const seen: Array<[string, string | undefined]> = [];
    await verify(headers, {
      resolveKey: (kid, botId) => {
        seen.push([kid, botId]);
        return resolveKey(kid, botId);
      },
    });
    expect(seen).toEqual([[keys.kid, "cally"]]);
    expect(await verify({ ...headers, "Kolta-Bot": "evil-bot" })).toEqual({ ok: false, error: "unknown_key" });
  });

  it("refuses a request from a bot without exactly one well-formed Kolta-Bot", async () => {
    const { "Kolta-Bot": _, ...headers } = await signed();
    expect(await verify(headers)).toEqual(MALFORMED);
    expect(await verify({ ...headers, "Kolta-Bot": "Cally" })).toEqual(MALFORMED);
    expect(await verify({ ...headers, "Kolta-Bot": ["cally", "cally"] })).toEqual(MALFORMED);
    const fetchHeaders = new Headers(headers);
    fetchHeaders.append("Kolta-Bot", "cally");
    fetchHeaders.append("Kolta-Bot", "cally");
    expect(await verify(fetchHeaders)).toEqual(MALFORMED);
  });

  it("throws on an invalid clock or tolerance instead of skipping the freshness check", async () => {
    const headers = await signed();
    await expect(verify(headers, { now: new Date("nope") })).rejects.toThrow(RangeError);
    for (const toleranceSeconds of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      await expect(verify(headers, { now: new Date(0), toleranceSeconds })).rejects.toThrow(RangeError);
    }
  });

  it("allows 300 s of clock skew either way, and no more", async () => {
    const headers = await signed();
    const at = (seconds: number) => new Date((TIMESTAMP + seconds) * 1000);
    expect((await verify(headers, { now: at(300) })).ok).toBe(true);
    expect((await verify(headers, { now: at(-300) })).ok).toBe(true);
    expect(await verify(headers, { now: at(301) })).toEqual({ ok: false, error: "stale" });
    expect(await verify(headers, { now: at(-301) })).toEqual({ ok: false, error: "stale" });
    expect(await verify(headers, { now: at(31), toleranceSeconds: 30 })).toEqual({ ok: false, error: "stale" });
  });

  it("reads header names in any case", async () => {
    const headers = await signed();
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const upper = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toUpperCase(), v]));
    expect((await verify(lower)).ok).toBe(true);
    expect((await verify(upper)).ok).toBe(true);
    expect((await verify(new Headers(headers))).ok).toBe(true);
  });

  it("reads any object with get(), and one-element arrays (node's headersDistinct)", async () => {
    const headers = await signed();
    const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const headersLike = { get: (name: string) => map.get(name.toLowerCase()) ?? null };
    expect((await verify(headersLike)).ok).toBe(true);
    const distinct = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), [v]]));
    expect((await verify(distinct)).ok).toBe(true);
  });

  it("checks in the order §4 gives: key, signature, timestamp, digest", async () => {
    const headers = await signed();
    const badSignature = { ...headers, "Kolta-Request-Id": "req_2" };
    const late = new Date((TIMESTAMP + 1000) * 1000);
    expect(await verify(badSignature, { resolveKey: () => undefined })).toEqual({ ok: false, error: "unknown_key" });
    expect(await verify(badSignature, { now: late })).toEqual({ ok: false, error: "bad_signature" });
    expect(await verify(headers, { now: late, body: "{}" })).toEqual({ ok: false, error: "stale" });
  });

  it.each<[string, (h: Record<string, string>) => Record<string, string | string[]>]>([
    ["a missing signature", ({ "Kolta-Signature": _, ...h }) => h],
    ["a missing key id", ({ "Kolta-Key-Id": _, ...h }) => h],
    ["another signature version", (h) => ({ ...h, "Kolta-Signature": h["Kolta-Signature"]?.replace("v1=", "v2=") ?? "" })],
    ["a short signature", (h) => ({ ...h, "Kolta-Signature": "v1=AAAA" })],
    ["an uppercase digest", (h) => ({ ...h, "Kolta-Content-SHA256": h["Kolta-Content-SHA256"]?.toUpperCase() ?? "" })],
    ["a timestamp in milliseconds with a dot", (h) => ({ ...h, "Kolta-Timestamp": `${TIMESTAMP}.5` })],
    ["a negative timestamp", (h) => ({ ...h, "Kolta-Timestamp": `-${TIMESTAMP}` })],
    ["an empty timestamp", (h) => ({ ...h, "Kolta-Timestamp": "" })],
    ["a request id with a space", (h) => ({ ...h, "Kolta-Request-Id": "req 1" })],
    ["a request id of 129 characters", (h) => ({ ...h, "Kolta-Request-Id": "r".repeat(129) })],
    ["a padded signature with one =", (h) => ({ ...h, "Kolta-Signature": `${h["Kolta-Signature"] ?? ""}=` })],
    ["a header given twice in two casings", (h) => ({ ...h, "kolta-request-id": "req_9" })],
    ["a repeated header", (h) => ({ ...h, "Kolta-Request-Id": ["req_1", "req_1"] })],
    ["a kid with a space", (h) => ({ ...h, "Kolta-Key-Id": "my key" })],
    ["a kid of 129 characters", (h) => ({ ...h, "Kolta-Key-Id": "k".repeat(129) })],
  ])("rejects %s as malformed (bad_signature on the wire)", async (_, change) => {
    const headers = change(await signed());
    expect(await verifyRequest({ headers, body: BODY, target: TARGET, resolveKey, now: NOW })).toEqual(MALFORMED);
  });

  it("reads Kolta-Timestamp as decimal digits: leading zeros are allowed, and signed as sent", async () => {
    const padded = `00${TIMESTAMP}`;
    const digest = await contentSha256(BODY);
    const text = signingString({ timestamp: padded, requestId: "req_1", target: TARGET, contentSha256: digest });
    const key = await importPrivateKey(keys.privateJwk);
    const raw = new Uint8Array(await crypto.subtle.sign({ name: SIGNATURE_ALGORITHM }, key, new TextEncoder().encode(text)));
    const signature = `v1=${Buffer.from(raw).toString("base64url")}`;
    const headers = { ...(await signed()), "Kolta-Timestamp": padded, "Kolta-Signature": signature };
    expect(await verify(headers)).toEqual({ ok: true, kid: keys.kid, requestId: "req_1", timestamp: TIMESTAMP, botId: "cally" });
    // The same signature does not cover the unpadded text: the signed string is the header as sent.
    expect(await verify({ ...headers, "Kolta-Timestamp": String(TIMESTAMP) })).toEqual({ ok: false, error: "bad_signature" });
  });

  it("refuses a correctly signed Kolta-Timestamp of more than 12 digits as malformed (§4: 1 to 12 decimal digits)", async () => {
    const digest = await contentSha256(BODY);
    const key = await importPrivateKey(keys.privateJwk);
    for (const timestamp of [`${"0".repeat(13 - String(TIMESTAMP).length)}${TIMESTAMP}`, "9".repeat(40)]) {
      const text = signingString({ timestamp, requestId: "req_1", target: TARGET, contentSha256: digest });
      const raw = new Uint8Array(await crypto.subtle.sign({ name: SIGNATURE_ALGORITHM }, key, new TextEncoder().encode(text)));
      const headers = { ...(await signed()), "Kolta-Timestamp": timestamp, "Kolta-Signature": `v1=${Buffer.from(raw).toString("base64url")}` };
      expect(await verify(headers)).toEqual(MALFORMED);
    }
  });

  it("takes a request id of 128 characters", async () => {
    const id = "r".repeat(128);
    expect((await verify(await signed({ requestId: id }))).ok).toBe(true);
  });

  it.each<[string, Partial<Parameters<typeof signRequest>[0]>]>([
    ["a timestamp with a fraction", { timestamp: TIMESTAMP + 0.5 }],
    ["a negative timestamp", { timestamp: -1 }],
    ["a timestamp past 2^53", { timestamp: 2 ** 53 }],
    ["a timestamp of 13 digits", { timestamp: 1e12 }],
    ["a request id of 129 characters", { requestId: "r".repeat(129) }],
    ["a request id with a space", { requestId: "a b" }],
    ["a request id that is not ASCII", { requestId: "đơn-1" }],
    ["an empty request id", { requestId: "" }],
    ["a kid with a space", { kid: "my key" }],
    ["a request to Kolta without botId", { botId: undefined }],
    ["a malformed botId", { botId: "Cally" }],
    ["a request to a bot with botId", { target: botTarget("cally") }],
  ])("signRequest refuses %s", async (_, overrides) => {
    await expect(signed(overrides)).rejects.toThrow();
  });

  it("uses one kid grammar in the JWKS schema and the header: 1..128 visible ASCII", async () => {
    expect(validateJwks(jwksWithKid("k".repeat(128))).ok).toBe(true);
    expect(validateJwks(jwksWithKid("k".repeat(129))).ok).toBe(false);
    expect(validateJwks(jwksWithKid("my key")).ok).toBe(false);
    const long = "k".repeat(128);
    const headers = await signed({ kid: long });
    expect((await verify(headers, { resolveKey: (kid) => (kid === long ? keys.publicJwk : undefined) })).ok).toBe(true);
  });

  it("generates RFC 7638 kids and clean JWKs", async () => {
    expect(keys.kid).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Object.keys(keys.publicJwk).toSorted()).toEqual(["alg", "kid", "kty", "pub"]);
    expect(keys.privateJwk).toEqual({ ...keys.publicJwk, priv: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    expect(publicJwkOf(keys.privateJwk)).toEqual(keys.publicJwk);
    expect(keys.kid).not.toBe(other.kid);
  });

  it("makes a signature header of 4415 characters, which fits the 8 KB of headers §4 asks a receiver to take", async () => {
    expect((await signed())["Kolta-Signature"]).toMatch(/^v1=[A-Za-z0-9_-]{4412}$/);
    const headers = await signed({ kid: "k".repeat(128), requestId: "r".repeat(128) });
    expect(Object.entries(headers).reduce((sum, [name, value]) => sum + name.length + value.length + 4, 0)).toBeLessThan(5 * 1024);
  });
});

describe("Ed25519, which v1 no longer takes", () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const { x = "", d = "" } = privateKey.export({ format: "jwk" });
  const old = { kty: "OKP", crv: "Ed25519", x, kid: "old" };

  it("a good Ed25519 signature is bad_signature, under any kid", async () => {
    for (const kid of [keys.kid, "old"]) {
      const headers = await signed({ kid });
      const text = signingString({ timestamp: TIMESTAMP, requestId: "req_1", target: TARGET, contentSha256: await contentSha256(BODY) });
      const signature = `v1=${sign(null, Buffer.from(text), privateKey).toString("base64url")}`;
      expect(await verify({ ...headers, "Kolta-Signature": signature }, { resolveKey: () => keys.publicJwk })).toEqual(MALFORMED);
    }
  });

  it("an Ed25519 key is neither a key to sign with nor one of a JWKS", async () => {
    expect(isPrivateJwk({ ...old, d })).toBe(false);
    expect(isPrivateJwk(keys.privateJwk)).toBe(true);
    await expect(signed({ privateJwk: { ...old, d } as never })).rejects.toThrow();
    expect(validateJwks({ keys: [old] }).ok).toBe(false);
    expect(parseJwks({ keys: [keys.publicJwk, old] }).ok).toBe(false);
  });
});

describe("a JWKS", () => {
  it("holds ML-DSA-65 public keys; a reader drops the members it does not know", () => {
    const jwks = { keys: [keys.publicJwk, other.publicJwk] };
    expect(validateJwks(jwks).ok).toBe(true);
    expect(parseJwks({ keys: jwks.keys.map((k) => ({ ...k, use: "sig" })) })).toEqual({ ok: true, value: jwks });
    // Never a private key, another parameter set, or a key of the wrong length.
    expect(validateJwks({ keys: [keys.privateJwk] }).ok).toBe(false);
    for (const change of [{ alg: "ML-DSA-44" }, { pub: keys.publicJwk.pub.slice(1) }, { kid: "" }, { alg: undefined }]) {
      expect(parseJwks({ keys: [{ ...keys.publicJwk, ...change }] }).ok).toBe(false);
    }
  });
});

describe("targets and the signing string", () => {
  it("builds targets", () => {
    expect(botTarget("cally")).toBe("bot:cally");
    expect(requestTarget("post", "/bot/v1/me")).toBe("POST /bot/v1/me");
    expect(() => requestTarget("GET", "/bot/v1/me x")).toThrow();
    expect(() => requestTarget("GET", "bot/v1/me")).toThrow();
    expect(() => requestTarget("GET /x", "/y")).toThrow();
  });

  it("refuses line breaks inside a field", () => {
    const parts = { timestamp: TIMESTAMP, requestId: "req_1", target: "bot:cally", contentSha256: "0".repeat(64) };
    expect(signingString(parts)).toBe(`kolta.bot/v1\n${TIMESTAMP}\nreq_1\nbot:cally\n${"0".repeat(64)}`);
    expect(() => signingString({ ...parts, target: "bot:cally\nx" })).toThrow();
  });
});

describe("known-answer vectors (fixtures/signature-vectors.json)", () => {
  const key = vectors.key as { kid: string; publicJwk: PublicJwk; privateJwk: PrivateJwk };

  it.each(vectors.vectors.map((v) => [v.name, v] as const))("%s", async (_, v) => {
    expect(await contentSha256(v.body)).toBe(v.contentSha256);
    expect(signingString({ timestamp: v.timestamp, requestId: v.requestId, target: v.target, contentSha256: v.contentSha256 })).toBe(
      v.signingString,
    );
    const headers = await signRequest({
      privateJwk: key.privateJwk,
      kid: key.kid,
      target: v.target,
      body: v.body,
      requestId: v.requestId,
      timestamp: v.timestamp,
      ...("botId" in v && { botId: v.botId }),
    });
    // ML-DSA signing may be randomized: the same headers but the signature, and both signatures verify.
    expect({ ...headers, "Kolta-Signature": v.signature }).toEqual(v.headers);
    for (const h of [v.headers, headers]) {
      const result = await verifyRequest({
        headers: h,
        body: v.body,
        target: v.target,
        resolveKey: (kid) => (kid === key.kid ? key.publicJwk : undefined),
        now: new Date(v.timestamp * 1000),
      });
      expect(result).toEqual({
        ok: true,
        kid: key.kid,
        requestId: v.requestId,
        timestamp: v.timestamp,
        ...("botId" in v && { botId: v.botId }),
      });
    }
  });

  it("vector 1 is a whole ping event, and its request id is the event id", () => {
    const [first] = vectors.vectors;
    const event: unknown = JSON.parse(first?.body ?? "");
    expect(validateEvent(event).ok).toBe(true);
    expect(event).toMatchObject({ type: "ping", id: first?.requestId });
  });

  it.each(vectors.rejected.map((v) => [v.name, v] as const))("rejects %s", async (_, v) => {
    const result = await verifyRequest({
      headers: v.headers,
      body: v.body,
      target: v.target,
      resolveKey: (kid, botId) => (kid === key.kid && (botId === undefined || botId === "cally") ? key.publicJwk : undefined),
      now: new Date(v.now * 1000),
    });
    expect(result).toEqual({ ok: false, error: v.error, ...("detail" in v && { detail: v.detail }) });
  });
});
