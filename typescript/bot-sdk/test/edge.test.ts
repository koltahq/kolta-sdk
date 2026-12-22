import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { eventFixtures } from "@koltahq/contract/fixtures";

const run = promisify(execFile);

it("runs where code generation from strings is forbidden (Cloudflare Workers, Vercel Edge): a neutral bundle under --disallow-code-generation-from-strings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kolta-bot-edge-"));
  try {
    const outfile = join(dir, "bot.mjs");
    // A neutral platform: no Node built-ins, as on an edge runtime.
    await build({
      entryPoints: [fileURLToPath(new URL("./edge-bot.ts", import.meta.url))],
      bundle: true,
      platform: "neutral",
      format: "esm",
      mainFields: ["module", "main"],
      outfile,
      logLevel: "silent",
    });
    const { NODE_ENV: _, ...env } = process.env;
    const text = eventFixtures["message.created"].data.message.text;
    const expected = [
      [204, ""],
      [200, JSON.stringify({ events: [{ type: "message.complete", text: `Bạn viết: ${text}` }] })],
    ];
    const production = await run(process.execPath, ["--disallow-code-generation-from-strings", outfile], { env: { ...env, NODE_ENV: "production" } });
    expect(JSON.parse(production.stdout)).toEqual(expected);
    expect(production.stderr).toBe("");
    // Outside production the development check cannot run there: it says so once and the bot still answers.
    const development = await run(process.execPath, ["--disallow-code-generation-from-strings", outfile], { env });
    expect(JSON.parse(development.stdout)).toEqual(expected);
    expect(development.stderr).toMatch(/^kolta bot: this runtime forbids code generation from strings, so the development-mode check of what the bot sends is off\./);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
