// Tiny bots built with @koltahq/bot-sdk for the kit's own tests: one that
// follows the protocol, and variants that each break one rule.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { contentSha256, type Jwks, type Manifest, type PrivateJwk } from "@koltahq/contract";
import { createBot, delta, done, report, say, type Bot, type Handlers, type SeenStore } from "@koltahq/bot-sdk";
import { toNodeListener } from "@koltahq/bot-sdk/node";

export const sampleManifest = {
  protocol: "kolta.bot/v1",
  bot: { id: "kit-sample", version: "1.0.0" },
  listing: {
    name: "Mẫu",
    role: "Bot mẫu",
    category: "sample",
    tagline: "Bot mẫu của bộ kiểm tra",
    description: "Ghi lại điều bạn nói, đề xuất lưu ghi chú và báo cáo mỗi sáng.",
  },
  setup: { questions: [{ id: "nickname", type: "text", label: "Bot gọi bạn là gì?", default: "bạn" }] },
  actions: [
    {
      id: "save_note",
      title: "Lưu ghi chú",
      class: "draft",
      via: "bot",
      params: [{ name: "text", label: "Nội dung", type: "longtext", editable: true, required: true }],
    },
  ],
  schedule: { trigger: "schedule", options: [{ id: "daily", label: "9:00 mỗi ngày", cron: ["0 9 * * *"] }] },
  ui: {
    views: [
      {
        id: "notes",
        title: "Ghi chú",
        kpis: [{ id: "total", label: "Tổng" }],
        filters: [{ id: "kind", label: "Loại", type: "select", options: [{ value: "new", label: "Mới" }] }],
        columns: [
          { id: "title", label: "Tiêu đề", type: "text" },
          { id: "state", label: "Trạng thái", type: "badge" },
          { id: "fit", label: "Độ khớp", type: "score" },
        ],
      },
    ],
  },
  service: { history: 0, turn_timeout_s: 60 },
} satisfies Manifest;

/** The sample with a connection and an action declared on it, which a bot asks for at the MCP Gateway, never through the Bot API (§7.2). */
export const connectionManifest = {
  ...sampleManifest,
  connections: [{ id: "drive", title: "Drive", connectors: ["google-drive"], required: true }],
  actions: [
    ...sampleManifest.actions,
    { id: "upload_note", title: "Tải ghi chú lên Drive", class: "minor", via: { connection: "drive", tool: "files.create" } },
  ],
} satisfies Manifest;

export type Variant =
  | "correct"
  | "accepts-bad-signature"
  | "accepts-future-timestamp"
  | "refuses-unknown-reason"
  | "two-terminals"
  | "redelivery-repost"
  | "slow-async-no-dedupe"
  | "redo-inline"
  | "goodbye-after-ended"
  | "says-nothing"
  | "keyword"
  | "invalid-card"
  | "bad-cell"
  | "rogue-action"
  | "connection-action"
  | "reused-key"
  | "view-404"
  | "quiet-run"
  | "wrong-run-id"
  | "silent-run"
  | "late-wrong-run-id";

const card = {
  id: "note",
  title: "Ghi chú mới",
  body: "Mình đã ghi lại.",
  buttons: [{ id: "keep", label: "Giữ lại", style: "primary" as const, value: "1" }],
};

function handlers(variant: Variant): Handlers {
  return {
    async *onMessage({ event, data, kolta, signal }) {
      await kolta.proposeAction({ idempotencyKey: event.id, action: variant === "rogue-action" ? "launch_rockets" : "save_note", params: { text: data.message.text } });
      for (const word of ["Mình", "đã", "nhận", "được", "tin", "nhắn."]) {
        if (signal.aborted) return;
        yield delta(`${word} `);
        await sleep(20);
      }
      yield done({ cards: [card], finish_reason: "stop" });
    },
    onCardAction: () => [say("Đã giữ lại ghi chú.")],
    async onActionResolved({ data, kolta }) {
      if (data.action.status === "approved") await kolta.actionResult(data.action.id, { status: "done", summary: "Đã lưu ghi chú." });
      return [say("Đã lưu ghi chú.")];
    },
    async onScheduleDue({ data, kolta }) {
      await kolta.postEvents([report({ title: "Báo cáo sáng", summary: "Không có gì mới.", run_id: data.run_id })]);
    },
    onViewQuery: ({ data, hire }) => {
      if (data.cursor === "page2") return { rows: [{ id: "n2", cells: { title: "Trang hai", state: { text: "Cũ", tone: "info" }, fit: 40 } }], next_cursor: null };
      // The owner's own answer, shown back: what lets the kit see which hire state the bot uses.
      const title = String(hire.config.nickname ?? "");
      const state = variant === "bad-cell" ? "Mới" : { text: "Mới", tone: "good" as const };
      return { kpis: { total: 2 }, rows: [{ id: "n1", cells: { title, state, fit: 80 } }], next_cursor: "page2", total: 2 };
    },
  };
}

/** Remembers nothing: a replay and a redelivery both run the handler again. */
function noSeen(): SeenStore {
  return { get: () => undefined, set: () => {} };
}

/** Keeps the attempts, so a replay is still refused, but forgets the answers: a redelivery runs the handler again. */
function forgetfulSeen(): SeenStore {
  const attempts = new Map<string, number>();
  return {
    get: (id) => {
      const attempt = attempts.get(id);
      return attempt === undefined ? undefined : { attempt };
    },
    set: (id, record) => {
      attempts.set(id, record.attempt);
    },
  };
}

/** Answers a ping 204 before the SDK sees it when `accept` says so: what a bot that checks less does. */
function acceptsPing(bot: Pick<Bot, "fetch">, accept: (request: Request) => boolean): Pick<Bot, "fetch"> {
  return {
    async fetch(request) {
      const type: unknown = await request
        .clone()
        .json()
        .then((body) => (body as { type?: unknown }).type)
        .catch(() => undefined);
      return type === "ping" && accept(request) ? new Response(null, { status: 204 }) : bot.fetch(request);
    },
  };
}

/** Checks a ping's key, time and digest, but never the signature itself. */
function skipsSignature(bot: Pick<Bot, "fetch">, koltaUrl: string): Pick<Bot, "fetch"> {
  return {
    async fetch(request) {
      const body = new Uint8Array(await request.clone().arrayBuffer());
      let type: unknown;
      try {
        type = (JSON.parse(new TextDecoder().decode(body)) as { type?: unknown }).type;
      } catch {
        return bot.fetch(request);
      }
      if (type !== "ping") return bot.fetch(request);
      const jwks = (await (await fetch(`${koltaUrl}/.well-known/jwks.json`)).json()) as Jwks;
      const known = jwks.keys.some((k) => k.kid === request.headers.get("Kolta-Key-Id"));
      const fresh = Math.abs(Date.now() / 1000 - Number(request.headers.get("Kolta-Timestamp"))) <= 300;
      const intact = request.headers.get("Kolta-Content-SHA256") === (await contentSha256(body));
      return known && fresh && intact ? new Response(null, { status: 204 }) : bot.fetch(request);
    },
  };
}

/** `errors` collects what the SDK reports through onError: a handler that threw, an answer it refused to send. */
export function sampleBot(variant: Variant, key: PrivateJwk, koltaUrl: string, errors: unknown[] = []): Pick<Bot, "fetch"> {
  const h = handlers(variant);
  if (variant === "two-terminals") h.onMessage = () => [say("Một."), say("Hai.")];
  if (variant === "invalid-card") h.onMessage = () => [say("Thẻ:", { cards: [{ id: "c1", title: "Thẻ", score: { value: 150 } }] })];
  if (variant === "redelivery-repost") {
    h.onMessage = async ({ kolta }) => {
      await kolta.postEvents([say("Mình đã nhận tin nhắn.")]);
    };
  }
  if (variant === "slow-async-no-dedupe") {
    // 202-style: answers at once, posts later than the kit's observation window, and does it again for every copy.
    h.onMessage = ({ kolta }) => {
      void sleep(400)
        .then(() => kolta.postEvents([say("Trả lời muộn.", { cards: [card] })]))
        .catch(() => {});
    };
  }
  if (variant === "redo-inline") {
    let runs = 0;
    h.onMessage = ({ data }) => {
      runs += 1;
      return [say(`Trả lời #${runs}: ${data.message.text}`)];
    };
  }
  if (variant === "goodbye-after-ended") {
    h.onHireSync = async ({ data, kolta }) => {
      // Allowed (§5.3 says SHOULD stop); Kolta answers 409.
      if (data.reason === "ended") await kolta.postEvents([say("Tạm biệt!")]).catch(() => {});
    };
  }
  if (variant === "says-nothing") h.onMessage = () => [];
  if (variant === "connection-action" || variant === "reused-key") {
    h.onMessage = async ({ event, data, kolta }) => {
      const text = data.message.text;
      // Kolta refuses both (422, 409): the KoltaApiError is the bot's to handle, the kit's to report.
      if (variant === "connection-action") await kolta.proposeAction({ idempotencyKey: event.id, action: "upload_note", params: { text } }).catch(() => {});
      else {
        await kolta.proposeAction({ idempotencyKey: event.id, action: "save_note", params: { text } });
        await kolta.proposeAction({ idempotencyKey: event.id, action: "save_note", params: { text: `${text} (sửa)` } }).catch(() => {});
      }
      return [say("Đã ghi nhận.")];
    };
  }
  if (variant === "view-404") h.onViewQuery = () => null;
  // §8: nothing to tell, so no report: a 200 closes the run at once as "nothing new".
  if (variant === "quiet-run") h.onScheduleDue = () => [];
  if (variant === "wrong-run-id") {
    h.onScheduleDue = async ({ kolta }) => {
      await kolta.postEvents([report({ title: "Báo cáo sáng", summary: "Không có gì mới.", run_id: "run_other" })]);
    };
  }
  // 204 and nothing after it: §8 closes the run after an hour as "nothing new".
  if (variant === "silent-run") h.onScheduleDue = () => undefined;
  // A quiet 200, then a report with another run_id through the Bot API.
  if (variant === "late-wrong-run-id") {
    h.onScheduleDue = ({ kolta }) => {
      setTimeout(() => void kolta.postEvents([report({ title: "Báo cáo sáng", summary: "Muộn.", run_id: "run_other" })]).catch(() => {}), 20);
      return [];
    };
  }
  if (variant === "keyword") {
    // Acts and shows a card only when asked to, as most bots do: the kit sees both only through --say.
    h.onMessage = async ({ event, data, kolta }) => {
      const text = data.message.text;
      if (text === "card") return [say("Một thẻ:", { cards: [card] })];
      if (text === "act") {
        const answer = await kolta.proposeAction({ idempotencyKey: event.id, action: "save_note", params: { text } });
        return [say(`Kolta: ${answer.decision}`)];
      }
      return [say("Xin chào.")];
    };
  }
  const bot = createBot({
    botId: sampleManifest.bot.id,
    key,
    kolta: { url: koltaUrl },
    handlers: h,
    ...((variant === "redelivery-repost" || variant === "redo-inline") && { seen: forgetfulSeen() }),
    ...(variant === "slow-async-no-dedupe" && { seen: noSeen() }),
    onError: (error) => errors.push(error),
  });
  if (variant === "accepts-bad-signature") return skipsSignature(bot, koltaUrl);
  // Checks only that a timestamp is not too old.
  if (variant === "accepts-future-timestamp") return acceptsPing(bot, (r) => Number(r.headers.get("Kolta-Timestamp")) - Date.now() / 1000 > 300);
  if (variant === "refuses-unknown-reason") {
    const reasons = ["created", "config", "autonomy", "schedule", "paused", "resumed", "ended", "connection", "version", "owner", "resync"];
    return {
      async fetch(request) {
        const body = (await request
          .clone()
          .json()
          .catch(() => ({}))) as { type?: unknown; data?: { reason?: unknown } };
        const unknown = body.type === "hire.sync" && !reasons.includes(String(body.data?.reason));
        return unknown ? new Response(JSON.stringify({ error: "bad_event" }), { status: 400 }) : bot.fetch(request);
      },
    };
  }
  return bot;
}

/** A node:http server for a bot set later (it needs the kit's URL), with GET /ready answering 200 once it is. */
export async function serveBot() {
  let current: Pick<Bot, "fetch"> | undefined;
  const listener = toNodeListener({ fetch: (request) => (current ? current.fetch(request) : Promise.resolve(new Response(null, { status: 503 }))) });
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/ready") res.writeHead(current ? 200 : 503).end();
    else listener(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    use(bot: Pick<Bot, "fetch">) {
      current = bot;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
