import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { validateManifest } from "@koltahq/contract";
import { eventFixtures } from "@koltahq/contract/fixtures";
import type { Bot } from "../src/index.js";
import { FakeClock, fakeKolta, KOLTA_URL } from "./fake-kolta.js";

// The example listens when imported: keep the bot it would serve instead of opening a port.
const served = vi.hoisted(() => [] as Bot[]);
vi.mock("@koltahq/bot-sdk/node", () => ({ serve: (bot: Bot) => void served.push(bot) }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("the echo bot's Manifest is valid and declares the action the example proposes", () => {
  const manifest: unknown = JSON.parse(readFileSync(new URL("../examples/echo.manifest.json", import.meta.url), "utf8"));
  const result = validateManifest(manifest);
  expect(result.ok ? [] : result.errors).toEqual([]);
  const example = readFileSync(new URL("../examples/echo-bot.ts", import.meta.url), "utf8");
  const proposed = /action: "([a-z_]+)"/.exec(example)?.[1];
  expect(result.ok && result.value.actions?.map((a) => a.id)).toEqual([proposed]);
});

it("the echo bot reports on schedule.due only when it repeated something, and answers a quiet run [] (§8)", async () => {
  const kolta = await fakeKolta(new FakeClock());
  vi.stubEnv("BOT_KEY", JSON.stringify(kolta.botKey.privateJwk));
  vi.stubEnv("KOLTA_URL", KOLTA_URL);
  // Kolta's JWKS, read through the global fetch the example leaves as it is.
  vi.stubGlobal("fetch", kolta.fetch);
  await import("../examples/echo-bot.js");
  const bot = served[0];
  if (!bot) throw new Error("the example served no bot");
  const hire = { id: "hire_01JDZK4R7W2M5Q8T3V6X9B1C4E" };
  const due = (runId: string) => kolta.event("schedule.due", { forBot: "echo", hire, patch: { data: { ...eventFixtures["schedule.due"].data, run_id: runId } } });

  const quiet = await bot.fetch((await due("run_quiet")).request());
  expect([quiet.status, await quiet.json()]).toEqual([200, { events: [] }]);

  const message = { ...eventFixtures["message.created"].data.message, text: "xin chào" };
  const echo = await bot.fetch((await kolta.event("message.created", { forBot: "echo", hire, patch: { data: { ...eventFixtures["message.created"].data, message } } })).request());
  expect(await echo.text()).toContain("chào");

  const told = await bot.fetch((await due("run_told")).request());
  expect([told.status, await told.json()]).toEqual([200, { events: [expect.objectContaining({ type: "report", run_id: "run_told", summary: expect.stringContaining("1 tin nhắn") })] }]);
  // Nothing posted through the Bot API: the answer is the whole run.
  expect(kolta.calls).toEqual([]);
});
