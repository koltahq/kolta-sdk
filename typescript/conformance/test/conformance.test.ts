import { spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  contentSha256,
  generateKeyPair,
  importPublicKey,
  requestTarget,
  SIGNATURE_ALGORITHM,
  signingString,
  signRequest,
  validateActionResponse,
  validateActionResultAccepted,
  validateEventsAccepted,
  validateFileUploaded,
  validateHire,
  validateHireList,
  validateHireToken,
  validateJwks,
  validateMe,
  type PublicJwk,
  type Result,
} from "@koltahq/contract";
import { createBot, KoltaApiError, KoltaClient, say, type Bot, type ProposeActionInput } from "@koltahq/bot-sdk";
import { serve } from "@koltahq/bot-sdk/node";
import { isoTime, MockKolta as KitEntry, newId } from "@koltahq/conformance/kit";
import { CHECKS, formatReport, runConformance, type ConformanceOptions, type Report } from "../src/index.js";
import { MockKolta } from "../src/kit.js";
import { connectionManifest, sampleBot, sampleManifest, serveBot, type Variant } from "./bots.js";

// Short waits: the sample bots answer in milliseconds. A whole run takes about 1.5 s; the limit leaves room on a busy machine.
const FAST = { timeoutMs: 2000, observeMs: 150 };
const SLOW = { timeout: 30_000 };

type RunOptions = Partial<ConformanceOptions> & { wrap?: (bot: Pick<Bot, "fetch">) => Pick<Bot, "fetch"> };

async function run(variant: Variant, { wrap = (bot) => bot, ...extra }: RunOptions = {}): Promise<{ report: Report; botErrors: unknown[] }> {
  const key = await generateKeyPair();
  const server = await serveBot();
  const botErrors: unknown[] = [];
  try {
    const report = await runConformance({
      botUrl: server.url,
      manifest: sampleManifest,
      botJwk: key.publicJwk,
      ready: (koltaUrl) => server.use(wrap(sampleBot(variant, key.privateJwk, koltaUrl, botErrors))),
      ...FAST,
      ...extra,
    });
    return { report, botErrors };
  } finally {
    await server.close();
  }
}

const failing = (report: Report) => report.results.filter((r) => r.status === "fail").map((r) => r.id);
const byId = (report: Report, id: string) => report.results.find((r) => r.id === id);

describe("a bot that follows the protocol", SLOW, () => {
  it("passes every check, the optional ones included", async () => {
    const { report, botErrors } = await run("correct", { say: ["Bạn khoẻ không?"] });
    const text = formatReport(report, "en");
    expect(report.kitErrors, text).toEqual([]);
    expect(botErrors, text).toEqual([]);
    expect(report.results.map((r) => [r.id, r.status]), text).toEqual(CHECKS.map((c) => [c.id, "pass"]));
    expect(report.ok).toBe(true);
    // The view shows the hire's text answer, so the kit could see which seq the bot used.
    expect(byId(report, "hire.sync.order")?.note?.en).toMatch(/^observed through view "notes"/);
    expect(byId(report, "actions.ids")?.required).toBe(true);
    expect(text).toMatch(/^pass\s+sig\.bad\s+§4\s+required/m);
    expect(formatReport(report, "vi")).toContain("Mọi kiểm tra bắt buộc đều đạt.");
    // What a pass could not see is said.
    expect(byId(report, "turn.cancel")?.note?.en).toBe("nothing came through the Bot API after the cut; the kit cannot see whether the bot kept working without posting");
    expect(byId(report, "turn.redelivery")?.note?.en).toMatch(/exactly as the first time; the kit cannot see whether it did the work again$/);
  });

  it("sends what Kolta sends: deadline_ms of §5 (30 s control, 15 s query, turn_timeout_s for turns)", async () => {
    const seen: Array<[string, number]> = [];
    const record = (bot: Pick<Bot, "fetch">): Pick<Bot, "fetch"> => ({
      async fetch(request) {
        const event = (await request.clone().json()) as { type: string; deadline_ms: number };
        seen.push([event.type, event.deadline_ms]);
        return bot.fetch(request);
      },
    });
    const { report } = await run("correct", { only: ["ping", "hire.sync.created", "turn.message", "views"], wrap: record });
    expect(failing(report)).toEqual([]);
    expect(new Map(seen)).toEqual(
      new Map([
        ["ping", 15_000],
        ["hire.sync", 30_000],
        ["message.created", sampleManifest.service.turn_timeout_s * 1000],
        ["view.query", 15_000],
      ]),
    );
  });

  it("uses the provider's setup answers over its own, and sends each --say message as a turn", async () => {
    const configs: unknown[] = [];
    const record = (bot: Pick<Bot, "fetch">): Pick<Bot, "fetch"> => ({
      async fetch(request) {
        const event = (await request.clone().json()) as { hire: { config: unknown } | null };
        if (event.hire) configs.push(event.hire.config);
        return bot.fetch(request);
      },
    });
    // The keyword bot shows a card on "card" and proposes an action on "act": only --say reaches them.
    const without = await run("keyword", { only: ["card.action", "actions.ids", "turn.say"] });
    expect(without.report.results.filter((r) => r.status !== "skipped" && r.id !== "manifest.valid").map((r) => r.id)).toEqual([]);
    const { report } = await run("keyword", { only: ["turn.say", "card.action", "actions.ids"], say: ["card", "act"], answers: { nickname: "Lan" }, wrap: record });
    const text = formatReport(report, "en");
    expect(report.results.map((r) => [r.id, r.status]).filter(([id, status]) => status !== "skipped" && id !== "manifest.valid"), text).toEqual([
      ["turn.say", "pass"],
      ["card.action", "pass"],
      ["actions.ids", "pass"],
    ]);
    // hire.sync created, two messages, card.action, action.resolved: every hire the kit made has the answer.
    expect(configs).toHaveLength(5);
    for (const config of configs) expect(config).toEqual({ nickname: "Lan" });
    await expect(run("keyword", { answers: { nickname: 3 } })).rejects.toThrow("answers: the Manifest's setup refuses them: /nickname must be a string");
  });

  it("allows what the protocol allows: a post after ended is a warning (§5.3 SHOULD), an answer with no event passes with a warning (§6.1)", async () => {
    const ended = await run("goodbye-after-ended", { only: ["hire.sync.ended"] });
    expect(ended.report.ok).toBe(true);
    expect(byId(ended.report, "hire.sync.ended")?.status).toBe("pass");
    expect(byId(ended.report, "hire.sync.ended")?.warnings.map((w) => w.en)).toEqual([
      expect.stringMatching(/^1 POST requests for the ended hire \(POST \/bot\/v1\/hires\/hire_\w+\/events → 409\)\. §5\.3: "A bot SHOULD stop working/),
    ]);
    const quiet = await run("says-nothing", { only: ["turn.message"] });
    expect(byId(quiet.report, "turn.message")?.status).toBe("pass");
    expect(byId(quiet.report, "turn.message")?.warnings.map((w) => w.en)).toEqual([
      expect.stringContaining('§6.1: "An inline answer that returns no event at all is fine: the bot has nothing to say now."'),
    ]);
  });
});

describe("a bot that breaks one rule fails exactly the check for it", SLOW, () => {
  const cases: Array<[Variant, string[], RunOptions?]> = [
    // Not verifying the signature also accepts one made for another bot: both are a signature that does not verify.
    ["accepts-bad-signature", ["sig.bad", "sig.wrong-target"]],
    ["accepts-future-timestamp", ["sig.stale"]],
    ["refuses-unknown-reason", ["unknown.reason"]],
    ["two-terminals", ["turn.message"]],
    ["redelivery-repost", ["turn.redelivery"]],
    // Answers 202-style and posts after the kit's 150 ms window: the kit watches as long as the first answer took.
    // Its answer ends 400 ms in; a 4 s timeout makes deadline_ms 2 s, so a busy machine does not fail turn.deadline too.
    ["slow-async-no-dedupe", ["sig.replay", "turn.redelivery"], { timeoutMs: 4000 }],
    // Answers inline, and differently the second time: the work was done again.
    ["redo-inline", ["turn.redelivery"]],
    ["invalid-card", ["turn.message"]],
    ["bad-cell", ["views"]],
    ["rogue-action", ["actions.ids"]],
    // §7.2: Kolta answers 422 to a connection action proposed through the Bot API, 409 to a key reused with other params.
    ["connection-action", ["actions.ids"], { manifest: connectionManifest }],
    ["reused-key", ["actions.ids"]],
    // §5.2: 404 says the bot does not serve the view, which its Manifest declares.
    ["view-404", ["views"]],
  ];

  it.each(cases)("%s", async (variant, expected, extra = {}) => {
    // The SDK refuses to send an invalid body outside production; this bot is the one that ships it anyway.
    const env = process.env.NODE_ENV;
    if (variant === "invalid-card") process.env.NODE_ENV = "production";
    try {
      const { report } = await run(variant, extra);
      const text = formatReport(report, "en");
      expect(report.kitErrors, text).toEqual([]);
      expect(failing(report), text).toEqual(expected);
      expect(report.ok).toBe(false);
    } finally {
      process.env.NODE_ENV = env;
    }
  });

  it("names what was sent, what came back and the sentence it breaks", async () => {
    const { report } = await run("two-terminals", { only: ["turn.message"] });
    const failure = byId(report, "turn.message")?.failures[0];
    expect(failure?.rule).toEqual({ section: "§6.1", text: "A turn (the answer to one `turn` event) has at most one terminal event." });
    expect(failure?.sent.en).toMatch(/^message\.created evt_\w+, attempt 1$/);
    expect(failure?.received.en).toMatch(/^200 application\/json: /);
    expect(failure?.details.map((d) => d.en)).toEqual(["message.complete ×2"]);
    // Everything not selected is reported as skipped, not silently left out.
    expect(byId(report, "ping")?.status).toBe("skipped");
  });

  it("a failure inside the kit fails the run instead of passing it as skipped", async () => {
    const spy = vi.spyOn(MockKolta.prototype, "newHire").mockImplementationOnce(() => {
      throw new Error("the kit broke");
    });
    try {
      const { report } = await run("correct", { only: ["hire.sync.created"] });
      expect(byId(report, "hire.sync.created")?.status).toBe("skipped");
      expect(report.kitErrors).toEqual([expect.stringMatching(/^hire\.sync\.created: Error: the kit broke/)]);
      expect(report.ok).toBe(false);
      expect(formatReport(report, "en")).toContain("The kit itself failed, so this run proves nothing: see the errors below.");
    } finally {
      spy.mockRestore();
    }
  });

  it("shows the pointer of an invalid event", async () => {
    process.env.NODE_ENV = "production";
    try {
      const { report } = await run("invalid-card", { only: ["turn.message"] });
      const details = byId(report, "turn.message")?.failures.flatMap((f) => f.details.map((d) => d.en));
      expect(details).toContain("/events/0/cards/0/score/value: must be <= 100");
    } finally {
      process.env.NODE_ENV = "test";
    }
  });
});

describe("the sentence a failure cites", SLOW, () => {
  it("actions.ids: a connection action proposed through the Bot API (422), a key reused with other params (409)", async () => {
    const connection = await run("connection-action", { only: ["turn.message", "actions.ids"], manifest: connectionManifest });
    expect(byId(connection.report, "turn.message")?.status).toBe("pass");
    expect(byId(connection.report, "actions.ids")?.failures.map((f) => [f.rule.text, f.received.en, f.details.map((d) => d.en)])).toEqual([
      [
        "For an action declared `via: {connection, tool}` the bot does not call this endpoint (`422` if it does).",
        "422 invalid_input",
        ['/action: "upload_note" is declared via a connection: call its tool at the MCP Gateway (§9)'],
      ],
    ]);
    const reused = await run("reused-key", { only: ["turn.message", "actions.ids"] });
    // The refusal is actions.ids' to report, not the turn's.
    expect(byId(reused.report, "turn.message")?.status).toBe("pass");
    expect(byId(reused.report, "actions.ids")?.failures.map((f) => [f.rule.section, f.received.en, f.details.map((d) => d.en)])).toEqual([
      ["§7.2", "409 conflict", ["/idempotency_key: was already used with other params"]],
    ]);
  });

  it("views: a 404 for a view the Manifest declares", async () => {
    const { report } = await run("view-404", { only: ["views"] });
    const failure = byId(report, "views")?.failures[0];
    expect(failure?.rule).toEqual({ section: "§5.2", text: "`view.query` and `view.action` answer with `200 application/json` only (a bot that does not serve the view answers `404`)" });
    expect(failure?.received.en).toBe('404 application/json: {"error":"unknown_view"}');
    expect(failure?.details.map((d) => d.en)).toEqual(['404: the bot says it does not serve view "notes", which its Manifest declares']);
  });

  it("schedule.due: a report with the run_id passes, so does a quiet run (200 without a report); a report with another run_id fails", async () => {
    const reported = await run("correct", { only: ["schedule.due"] });
    expect(byId(reported.report, "schedule.due")?.note?.en).toMatch(/^a report with the same run_id after \d+ ms$/);
    const quiet = await run("quiet-run", { only: ["schedule.due"] });
    expect(byId(quiet.report, "schedule.due")).toMatchObject({ status: "pass", note: { en: 'quiet run: 200 without a report, which closes the run at once as "nothing new"' } });
    const wrong = await run("wrong-run-id", { only: ["schedule.due"] });
    const result = byId(wrong.report, "schedule.due");
    expect(result?.status).toBe("fail");
    expect(result?.failures.map((f) => [f.rule.section, f.details.map((d) => d.en)])).toEqual([["§8", [expect.stringMatching(/^a report with run_id "run_other"; schedule\.due carried run_id run_\w+$/)]]]);
  });

  it("schedule.due: a report with another run_id posted after a quiet 200 still fails", async () => {
    const late = byId((await run("late-wrong-run-id", { only: ["schedule.due"] })).report, "schedule.due");
    expect(late?.status).toBe("fail");
    expect(late?.failures.flatMap((f) => f.details.map((d) => d.en))).toEqual([expect.stringMatching(/^a report with run_id "run_other"; schedule\.due carried run_id run_\w+$/)]);
  });

  it("schedule.due: 204 then silence is §8's quiet run after an hour, which the kit cannot wait: a pass with a warning", async () => {
    const silent = byId((await run("silent-run", { only: ["schedule.due"] })).report, "schedule.due");
    expect(silent).toMatchObject({ status: "pass", failures: [], note: { en: '204, then silence: Kolta closes the run after an hour as "nothing new"' } });
    expect(silent?.warnings.map((w) => w.en)).toEqual([expect.stringContaining("the kit cannot wait the hour Kolta does")]);
    expect(CHECKS.find((c) => c.id === "schedule.due")?.title.en).toBe("schedule.due → a report with the same run_id, or a quiet run");
  });
});

describe("runConformance's botUrl", SLOW, () => {
  it("may be a function of the kit's URL, for a bot started in-process on a free port", async () => {
    const key = await generateKeyPair();
    const servers: Array<Awaited<ReturnType<typeof serveBot>>> = [];
    try {
      const report = await runConformance({
        botUrl: async (koltaUrl) => {
          const server = await serveBot();
          servers.push(server);
          server.use(sampleBot("correct", key.privateJwk, koltaUrl));
          return server.url;
        },
        manifest: sampleManifest,
        botJwk: key.publicJwk,
        only: ["ping", "turn.message", "botapi.signature"],
        ...FAST,
      });
      expect(failing(report)).toEqual([]);
      expect(byId(report, "turn.message")?.status).toBe("pass");
      expect(report.botUrl).toBe(servers[0]?.url);
    } finally {
      for (const server of servers) await server.close();
    }
  });
});

describe("@koltahq/conformance/kit: the mock Kolta for a provider's own tests", SLOW, () => {
  it("signs the events it sends, serves its JWKS and records the Bot API calls (the README's example)", async () => {
    const manifest = sampleManifest;
    const key = await generateKeyPair();
    const kit = await KitEntry.start({ manifest, botJwk: key.publicJwk });
    const bot = createBot({
      botId: manifest.bot.id,
      key: key.privateJwk,
      kolta: { url: kit.url },
      handlers: {
        onMessage: async ({ kolta }) => {
          await kolta.postEvents([say("Đang xem…")]);
          return [say("Xong.")];
        },
      },
    });
    const server = serve(bot, { port: 0, host: "127.0.0.1", path: "/bot" });
    try {
      await once(server, "listening");
      kit.botUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/bot`;
      const hire = kit.newHire();
      const message = { id: newId("msg"), role: "owner", text: "xin chào", channel: "web", time: isoTime() };
      const ex = await kit.send(await kit.event("message.created", hire, { message, history: [] }, { deadlineMs: 60_000 }), { timeoutMs: 5_000 });
      expect([ex.status, ex.json]).toEqual([200, { events: [say("Xong.")] }]);
      expect(kit.calls.map((c) => [`${c.method} ${c.path}`, c.status, c.refused])).toEqual([[`POST /bot/v1/hires/${hire.id}/events`, 200, undefined]]);
      expect(kit.log.map((r) => [r.via, r.event.text])).toEqual([["api", "Đang xem…"]]);
    } finally {
      await kit.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("refuses to send before it knows where the bot listens", async () => {
    const key = await generateKeyPair();
    const kit = await KitEntry.start({ manifest: sampleManifest, botJwk: key.publicJwk });
    try {
      await expect(kit.send(await kit.event("ping", null, {}, { deadlineMs: 15_000 }), { timeoutMs: 1000 })).rejects.toThrow("botUrl is not set");
    } finally {
      await kit.close();
    }
  });

  it("answers GET /me with a valid Me before botUrl is set, as a bot asking at startup needs, and with botUrl after", async () => {
    const key = await generateKeyPair();
    const kit = await KitEntry.start({ manifest: sampleManifest, botJwk: key.publicJwk });
    try {
      const client = new KoltaClient({ botId: sampleManifest.bot.id, key: key.privateJwk, url: kit.url });
      expect(await client.me()).toMatchObject({ id: sampleManifest.bot.id, service_url: "http://bot-url-not-set.invalid/" });
      kit.botUrl = "http://127.0.0.1:9/bot";
      expect(await client.me()).toMatchObject({ service_url: "http://127.0.0.1:9/bot" });
    } finally {
      await kit.close();
    }
  });
});

/** §7.2's answer when nothing was recorded. */
const deny = (reason: string) => ({ action_id: null, decision: "deny", reason, expires_at: null });

describe("the mock's answer to a proposal §7.2 refuses", SLOW, () => {
  it("422 for an action declared via a connection, 409 for a key reused with another action or other params: a KoltaApiError either way", async () => {
    const key = await generateKeyPair();
    // A second via-"bot" action, for a key reused with another action.
    const manifest = { ...connectionManifest, actions: [...connectionManifest.actions, { id: "tag_note", title: "Gắn thẻ", class: "draft" as const, via: "bot" as const }] };
    const kit = await MockKolta.start({ manifest, botJwk: key.publicJwk, botUrl: "http://127.0.0.1:9/" });
    try {
      const h = new KoltaClient({ botId: manifest.bot.id, key: key.privateJwk, url: kit.url }).forHire(kit.newHire().id);
      const viaConnection = await h.proposeAction({ idempotencyKey: "c", action: "upload_note", params: {} }).catch((error: unknown) => error);
      expect(viaConnection).toBeInstanceOf(KoltaApiError);
      // Kolta's code for every 422.
      expect(viaConnection).toMatchObject({ status: 422, code: "invalid_input", at: "/action" });
      const first = await h.proposeAction({ idempotencyKey: "k", action: "save_note", params: { text: "x", tags: ["a"] } });
      // The same key, action and params (in any key order): the same action; the note does not count.
      expect(await h.proposeAction({ idempotencyKey: "k", action: "save_note", params: { tags: ["a"], text: "x" }, note: "lần hai" })).toEqual(first);
      const conflicts: Array<[Omit<ProposeActionInput, "idempotencyKey">, string]> = [
        [{ action: "save_note", params: { text: "y", tags: ["a"] } }, "was already used with other params"],
        [{ action: "save_note", params: { text: "x" } }, "was already used with other params"],
        [{ action: "tag_note", params: {} }, 'was already used with action "save_note"'],
      ];
      for (const [input, message] of conflicts) {
        const conflict = await h.proposeAction({ idempotencyKey: "k", ...input }).catch((error: unknown) => error);
        expect(conflict).toBeInstanceOf(KoltaApiError);
        expect(conflict).toMatchObject({ status: 409, code: "conflict", at: "/idempotency_key", message: expect.stringContaining(message) });
      }
      expect(kit.proposals).toHaveLength(1);
      expect(kit.calls.filter((c) => c.refusedAs !== undefined).map((c) => [c.status, c.refusedAs])).toEqual([
        [422, "connection_action"],
        [409, "idempotency_conflict"],
        [409, "idempotency_conflict"],
        [409, "idempotency_conflict"],
      ]);
    } finally {
      await kit.close();
    }
  });

  it("as Kolta: the params before the key, and a key binds only when an action was recorded (action_id not null)", async () => {
    const key = await generateKeyPair();
    const kit = await MockKolta.start({ manifest: sampleManifest, botJwk: key.publicJwk, botUrl: "http://127.0.0.1:9/" });
    try {
      const h = new KoltaClient({ botId: sampleManifest.bot.id, key: key.privateJwk, url: kit.url }).forHire(kit.newHire().id);
      // A required param missing, then the corrected call with the same key: decided afresh.
      expect(await h.proposeAction({ idempotencyKey: "k2", action: "save_note", params: {} })).toEqual(deny("invalid_params"));
      expect(await h.proposeAction({ idempotencyKey: "k2", action: "save_note", params: { text: "x" } })).toMatchObject({ decision: "ask" });
      // An unknown action, then a real one with the same key.
      expect(await h.proposeAction({ idempotencyKey: "k3", action: "launch_rockets", params: {} })).toEqual(deny("unknown_action"));
      expect(await h.proposeAction({ idempotencyKey: "k3", action: "save_note", params: { text: "y" } })).toMatchObject({ decision: "ask" });
      // A key bound to an action, then an unknown action or bad params with it: Kolta's checkParams answers first.
      await h.proposeAction({ idempotencyKey: "k1", action: "save_note", params: { text: "z" } });
      expect(await h.proposeAction({ idempotencyKey: "k1", action: "launch_rockets", params: {} })).toEqual(deny("unknown_action"));
      expect(await h.proposeAction({ idempotencyKey: "k1", action: "save_note", params: {} })).toEqual(deny("invalid_params"));
      expect(kit.calls.filter((c) => c.status !== 200)).toEqual([]);
    } finally {
      await kit.close();
    }
  });
});

describe("the mock Bot API", SLOW, () => {
  it("refuses an Ed25519 signature under the kid of the bot's key", async () => {
    const key = await generateKeyPair();
    const kit = await MockKolta.start({ manifest: sampleManifest, botJwk: key.publicJwk, botUrl: "http://127.0.0.1:9/" });
    try {
      const target = requestTarget("GET", "/bot/v1/me");
      const me = async (change: Record<string, string> = {}) => {
        const headers = await signRequest({ privateJwk: key.privateJwk, kid: key.kid, target, requestId: newId("req"), botId: sampleManifest.bot.id });
        return (await fetch(`${kit.url}/bot/v1/me`, { headers: { ...headers, ...change } })).status;
      };
      expect(await me()).toBe(200);
      const [timestamp, requestId] = [String(Math.floor(Date.now() / 1000)), newId("req")];
      const text = signingString({ timestamp, requestId, target, contentSha256: await contentSha256() });
      const old = sign(null, Buffer.from(text), generateKeyPairSync("ed25519").privateKey).toString("base64url");
      expect(await me({ "Kolta-Timestamp": timestamp, "Kolta-Request-Id": requestId, "Kolta-Signature": `v1=${old}` })).toBe(401);
    } finally {
      await kit.close();
    }
  });

  it("answers in the protocol's shapes, checked strictly, with a hire token the kit signed", async () => {
    const key = await generateKeyPair();
    const kit = await MockKolta.start({ manifest: sampleManifest, botJwk: key.publicJwk, botUrl: "http://127.0.0.1:9/" });
    try {
      const raw = new Map<string, unknown>();
      const client = new KoltaClient({
        botId: sampleManifest.bot.id,
        key: key.privateJwk,
        url: kit.url,
        fetch: async (request) => {
          const response = await fetch(request);
          const route = `${request.method} ${new URL(request.url).pathname.replace(/(hire|act|file)_\w+/g, "$1_x")}`;
          if (response.headers.get("content-type") === "application/json") raw.set(route, await response.clone().json());
          return response;
        },
      });
      const hire = kit.newHire();
      const h = client.forHire(hire.id);
      await h.getHire();
      const token = await h.hireToken();
      await client.listHires({ status: "active" });
      await client.me();
      const proposal = await h.proposeAction({ idempotencyKey: "k1", action: "save_note", params: { text: "x" } });
      expect(proposal.decision).toBe("ask");
      await h.actionResult(proposal.action_id ?? "", { status: "done", summary: "ok" });
      const file = await h.uploadFile({ name: "ghi chú.txt", mime: "text/plain", body: "xin chào" });
      expect(await (await h.downloadFile(file.file_id)).text()).toBe("xin chào");
      await h.postEvents([say("x")]);

      const shapes: Array<[string, (value: unknown) => Result<unknown>]> = [
        ["GET /bot/v1/hires/hire_x", validateHire],
        ["POST /bot/v1/hires/hire_x/token", validateHireToken],
        ["GET /bot/v1/hires", validateHireList],
        ["GET /bot/v1/me", validateMe],
        ["POST /bot/v1/hires/hire_x/actions", validateActionResponse],
        ["POST /bot/v1/actions/act_x/result", validateActionResultAccepted],
        ["POST /bot/v1/hires/hire_x/files", validateFileUploaded],
        ["POST /bot/v1/hires/hire_x/events", validateEventsAccepted],
      ];
      for (const [route, validate] of shapes) expect([route, validate(raw.get(route))]).toEqual([route, expect.objectContaining({ ok: true })]);
      expect(kit.calls.every((c) => c.refused === undefined)).toBe(true);
      // §6: uploading is refused for an ended hire.
      kit.setHire({ ...hire, seq: 2, status: "ended" });
      const refused = await h.uploadFile({ name: "x.txt", mime: "text/plain", body: "x" }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(KoltaApiError);
      expect(refused).toMatchObject({ status: 409, code: "hire_ended" });

      // §4: ML-DSA-65, audience kolta-mcp-gateway, subject the hire, 10 minutes; verifiable with the kit's JWKS.
      const jwks = validateJwks(await (await fetch(`${kit.url}/.well-known/jwks.json`)).json());
      if (!jwks.ok) throw new Error("the JWKS does not validate");
      const [head = "", claims = "", signature = ""] = token.value.split(".");
      const header = JSON.parse(Buffer.from(head, "base64url").toString()) as { alg: string; kid: string };
      const payload = JSON.parse(Buffer.from(claims, "base64url").toString()) as { aud: string; sub: string; exp: number; iat: number };
      const jwk = jwks.value.keys.find((k) => k.kid === header.kid);
      expect(header.alg).toBe("ML-DSA-65");
      expect(jwk).toBeDefined();
      const publicKey = await importPublicKey(jwk as PublicJwk);
      expect(await crypto.subtle.verify({ name: SIGNATURE_ALGORITHM }, publicKey, Buffer.from(signature, "base64url"), new TextEncoder().encode(`${head}.${claims}`))).toBe(true);
      expect(payload).toMatchObject({ iss: "kolta", aud: "kolta-mcp-gateway", sub: hire.id });
      expect(payload.exp - payload.iat).toBe(600);
    } finally {
      await kit.close();
    }
  });
});

describe("the mock's answer to an action it asks about", SLOW, () => {
  it("is the reason Kolta gives at the hire's level, or always_ask for one the level would let run", async () => {
    const key = await generateKeyPair();
    const read = { id: "list_notes", title: "Xem ghi chú", class: "read" as const, via: "bot" as const };
    const manifest = { ...sampleManifest, actions: [...sampleManifest.actions, read] };
    const kit = await MockKolta.start({ manifest, botJwk: key.publicJwk, botUrl: "http://127.0.0.1:9/" });
    try {
      const h = new KoltaClient({ botId: manifest.bot.id, key: key.privateJwk, url: kit.url }).forHire(kit.newHire().id);
      // No setup.autonomy: the hire is at level 1, where a draft needs level 2 and a read runs.
      expect(await h.proposeAction({ idempotencyKey: "a", action: "save_note", params: { text: "x" } })).toMatchObject({ decision: "ask", reason: "needs_level_2" });
      expect(await h.proposeAction({ idempotencyKey: "b", action: "list_notes", params: {} })).toMatchObject({ decision: "ask", reason: "always_ask" });
    } finally {
      await kit.close();
    }
  });
});

describe("before any event", SLOW, () => {
  it("stops at an invalid Manifest and never asks for the bot", async () => {
    const key = await generateKeyPair();
    let asked = false;
    const report = await runConformance({
      botUrl: "http://127.0.0.1:9/",
      manifest: { ...sampleManifest, bot: { id: "Bad Id", version: "1" } },
      botJwk: key.publicJwk,
      ready: () => {
        asked = true;
      },
    });
    expect(asked).toBe(false);
    expect(failing(report)).toEqual(["manifest.valid"]);
    expect(report.results.filter((r) => r.status === "skipped")).toHaveLength(CHECKS.length - 1);
    expect(byId(report, "manifest.valid")?.failures[0]?.details.map((d) => d.en)).toContain("/bot/id: must be a lowercase letter, then 1 to 31 lowercase letters, digits or -");
  });

  it("refuses an unknown check id", async () => {
    const key = await generateKeyPair();
    await expect(runConformance({ botUrl: "http://127.0.0.1:9/", manifest: sampleManifest, botJwk: key.publicJwk, only: ["sig.nope"] })).rejects.toThrow('unknown check id "sig.nope"');
  });

  it("skips the rest when nothing answers ping", async () => {
    const key = await generateKeyPair();
    const server = await serveBot();
    await server.close();
    const report = await runConformance({ botUrl: server.url, manifest: sampleManifest, botJwk: key.publicJwk, ...FAST });
    expect(failing(report)).toEqual(["ping"]);
    expect(byId(report, "sig.bad")?.note?.en).toMatch(/^the bot did not answer ping: could not reach the bot: ECONNREFUSED/);
  });
});

describe("the command", SLOW, () => {
  const command = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

  async function cli(
    variant: Variant,
    args: string[],
    { answers, jwk, readyUrl = (url: string) => `${url}ready` }: { answers?: unknown; jwk?: object; readyUrl?: (botUrl: string) => string } = {},
  ): Promise<{ code: number | null; stdout: string; stderr: string; report: Report | undefined }> {
    const dir = await mkdtemp(join(tmpdir(), "kolta-conformance-"));
    const key = await generateKeyPair();
    const server = await serveBot();
    try {
      await writeFile(join(dir, "manifest.json"), JSON.stringify(sampleManifest));
      await writeFile(join(dir, "bot.jwk.json"), JSON.stringify(jwk ?? key.publicJwk));
      if (answers !== undefined) await writeFile(join(dir, "answers.json"), JSON.stringify(answers));
      const child = spawn(process.execPath, [
        "--import",
        "tsx",
        command,
        "--bot-url",
        server.url,
        "--manifest",
        join(dir, "manifest.json"),
        "--bot-jwk",
        join(dir, "bot.jwk.json"),
        ...(answers === undefined ? [] : ["--answers", join(dir, "answers.json")]),
        "--ready-url",
        readyUrl(server.url),
        "--json",
        join(dir, "report.json"),
        "--timeout-ms",
        "2000",
        "--lang",
        "en",
        ...args,
      ]);
      let stdout = "";
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
        // The kit prints its address before it waits: that is the bot's Kolta URL.
        const koltaUrl = /listening at: (\S+)/.exec(stdout)?.[1];
        if (koltaUrl) server.use(sampleBot(variant, key.privateJwk, koltaUrl));
      });
      const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
      const text = await readFile(join(dir, "report.json"), "utf8").catch(() => undefined);
      return { code, stdout, stderr, report: text === undefined ? undefined : (JSON.parse(text) as Report) };
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("exits 0 when no required check failed, and writes the JSON report", async () => {
    const { code, stdout, report } = await cli("correct", ["--only", "ping,sig.bad"]);
    expect(stdout).toMatch(/^pass\s+ping\s+§5\.1\s+required/m);
    expect(stdout).toContain("Every required check passed.");
    expect(report?.ok).toBe(true);
    expect(code).toBe(0);
  });

  it("takes an ML-DSA-65 --bot-jwk, and says what it expects when it is another kind (exit 2)", async () => {
    // The sample bot signs with another key; ping needs none of the bot's own signatures.
    const mlDsa = await generateKeyPair();
    expect((await cli("correct", ["--only", "ping"], { jwk: mlDsa.publicJwk })).code).toBe(0);
    const old = { ...generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }), kid: "old" };
    for (const jwk of [{ ...mlDsa.publicJwk, alg: "ML-DSA-44" }, old]) {
      const bad = await cli("correct", ["--only", "ping"], { jwk });
      expect(bad.stderr).toMatch(/--bot-jwk: expected the bot's public JWK.*ML-DSA-65/);
      expect(bad.code).toBe(2);
    }
  });

  it("passes --answers and --say through, and refuses answers the Manifest does not accept (exit 2)", async () => {
    const { code, report } = await cli("keyword", ["--only", "turn.say,actions.ids", "--say", "act"], { answers: { nickname: "Lan" } });
    expect(report?.results.filter((r) => r.status !== "skipped" && r.id !== "manifest.valid").map((r) => [r.id, r.status])).toEqual([
      ["turn.say", "pass"],
      ["actions.ids", "pass"],
    ]);
    expect(code).toBe(0);
    const bad = await cli("keyword", ["--only", "ping"], { answers: { colour: "red" } });
    expect(bad.stderr).toContain("kolta-conformance: --answers: /colour is not a question");
    expect(bad.code).toBe(2);
  });

  it("exits 1 when a required check failed; --ready-url may be the bot's own URL, which answers a GET 405", async () => {
    const { code, stdout } = await cli("accepts-bad-signature", ["--only", "sig.bad"], { readyUrl: (url) => url });
    expect(stdout).toMatch(/^FAIL\s+sig\.bad/m);
    expect(stdout).toContain('Breaks §4: "The receiver MUST, in this order');
    expect(code).toBe(1);
  });
});
