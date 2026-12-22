#!/usr/bin/env node
// kolta-conformance: the kit as a command. README.md says how to run it.
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { validateManifest, type Answers, type PublicJwk } from "@koltahq/contract";
import { CHECKS, runConformance } from "./checks.js";
import { hireAnswers, isRecord } from "./kit.js";
import { formatReport } from "./report.js";

const USAGE = `usage: kolta-conformance --bot-url <url> --manifest <manifest.json> --bot-jwk <public-jwk.json>
         [--answers <answers.json>] [--say <text>]... [--listen <port | host:port>] [--public-url <url>] [--ready-url <url>]
         [--only <ids>] [--skip <ids>] [--json <report.json>] [--timeout-ms <ms>] [--lang vi|en]
checks: ${CHECKS.map((c) => c.id).join(", ")}
`;

/** How long --ready-url may take to answer. */
const READY_TIMEOUT_MS = 120_000;

class UsageError extends Error {}
class Interrupted extends Error {}

async function readJson(path: string, flag: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new UsageError(`${flag}: cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new UsageError(`${flag}: ${path} is not JSON`);
  }
}

function publicJwk(value: unknown): { jwk: PublicJwk; private: boolean } {
  if (isRecord(value) && typeof value.kid === "string" && value.kid !== "") {
    const { kid } = value;
    if (value.kty === "AKP" && value.alg === "ML-DSA-65" && typeof value.pub === "string") {
      return { jwk: { kty: "AKP", alg: "ML-DSA-65", pub: value.pub, kid }, private: "priv" in value };
    }
  }
  throw new UsageError(
    '--bot-jwk: expected the bot\'s public JWK with its kid: {"kty":"AKP","alg":"ML-DSA-65","pub":"…","kid":"…"}',
  );
}

function listenOn(text: string | undefined): { host?: string; port: number } {
  if (text === undefined) return { port: 0 };
  const match = /^(?:(.+):)?(\d{1,5})$/.exec(text);
  const port = Number(match?.[2]);
  if (!match || port > 65_535) throw new UsageError(`--listen: expected a port or host:port, got "${text}"`);
  const host = match[1]?.replace(/^\[(.*)\]$/, "$1");
  return { port, ...(host !== undefined && { host }) };
}

function ids(values: string[] | undefined): string[] | undefined {
  return values?.flatMap((v) => v.split(",")).map((v) => v.trim()).filter((v) => v !== "");
}

async function waitForKey(): Promise<void> {
  const { stdin } = process;
  const raw = stdin.isTTY;
  if (raw) stdin.setRawMode(true);
  stdin.resume();
  const key = await new Promise<Buffer | null>((resolve) => {
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
    };
    const onData = (chunk: Buffer) => {
      cleanup();
      resolve(chunk);
    };
    const onEnd = () => {
      cleanup();
      resolve(null);
    };
    stdin.on("data", onData);
    stdin.on("end", onEnd);
  });
  if (raw) stdin.setRawMode(false);
  stdin.pause();
  // Raw mode turns Ctrl+C into a byte instead of SIGINT.
  if (key?.[0] === 3) throw new Interrupted();
}

/**
 * Ready once the URL answers anything but a 5xx: a bot's own URL answers a GET
 * with 405 or 404, so any bot can be waited for, health route or not; a proxy
 * in front of a bot still starting answers 502 or 503.
 */
async function waitForReady(url: string): Promise<void> {
  const end = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      await response.body?.cancel();
      if (response.status < 500) return;
    } catch {
      // Not up yet.
    }
    if (Date.now() > end) throw new UsageError(`--ready-url: ${url} did not answer below 500 within ${READY_TIMEOUT_MS / 1000} s`);
    await sleep(500);
  }
}

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      "bot-url": { type: "string" },
      manifest: { type: "string" },
      "bot-jwk": { type: "string" },
      listen: { type: "string" },
      "public-url": { type: "string" },
      "ready-url": { type: "string" },
      answers: { type: "string" },
      say: { type: "string", multiple: true },
      only: { type: "string", multiple: true },
      skip: { type: "string", multiple: true },
      json: { type: "string" },
      "timeout-ms": { type: "string" },
      lang: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const lang = values.lang ?? "vi";
  if (lang !== "vi" && lang !== "en") throw new UsageError(`--lang: vi or en, got "${lang}"`);
  const say = (vi: string, en: string) => process.stdout.write(`${lang === "vi" ? vi : en}\n`);
  const botUrl = values["bot-url"];
  if (botUrl === undefined || values.manifest === undefined || values["bot-jwk"] === undefined) throw new UsageError("--bot-url, --manifest and --bot-jwk are required");
  if (!URL.canParse(botUrl)) throw new UsageError(`--bot-url: not a URL: ${botUrl}`);
  const timeout = values["timeout-ms"];
  if (timeout !== undefined && !/^[1-9]\d*$/.test(timeout)) throw new UsageError(`--timeout-ms: a whole number of milliseconds, got "${timeout}"`);
  const manifest = await readJson(values.manifest, "--manifest");
  const key = publicJwk(await readJson(values["bot-jwk"], "--bot-jwk"));
  if (key.private) {
    say(
      "Cảnh báo: tệp --bot-jwk chứa khoá bí mật (d hoặc priv). Kit chỉ dùng phần công khai; đừng gửi tệp này cho ai.",
      "Warning: the --bot-jwk file holds the private key (d or priv). The kit uses only the public part; do not share that file.",
    );
  }
  let answers: Answers | undefined;
  if (values.answers !== undefined) {
    const value = await readJson(values.answers, "--answers");
    if (!isRecord(value)) throw new UsageError(`--answers: ${values.answers} must hold a JSON object of question id → answer`);
    // An invalid Manifest is the report's to show (manifest.valid); answers are checked against a valid one.
    const valid = validateManifest(manifest);
    const checked = valid.ok ? hireAnswers(valid.value, value as Answers) : undefined;
    if (checked && !checked.ok) throw new UsageError(`--answers: ${checked.errors.map((e) => `${e.at || "/"} ${e.message}`).join("; ")}`);
    answers = value as Answers;
  }
  const { host, port } = listenOn(values.listen);
  const readyUrl = values["ready-url"];

  const report = await runConformance({
    botUrl,
    manifest,
    botJwk: key.jwk,
    port,
    ...(host !== undefined && { host }),
    ...(values["public-url"] !== undefined && { publicUrl: values["public-url"] }),
    ...(values.only !== undefined && { only: ids(values.only) ?? [] }),
    ...(values.skip !== undefined && { skip: ids(values.skip) ?? [] }),
    ...(timeout !== undefined && { timeoutMs: Number(timeout) }),
    ...(answers !== undefined && { answers }),
    ...(values.say !== undefined && { say: values.say }),
    ready: async (koltaUrl) => {
      say(`Kolta giả lập đang chạy tại: ${koltaUrl}`, `The mock Kolta is listening at: ${koltaUrl}`);
      say(`Khởi động bot với Kolta URL là ${koltaUrl}.`, `Start the bot with its Kolta URL set to ${koltaUrl}.`);
      if (readyUrl !== undefined) {
        say(`Đang chờ ${readyUrl} trả lời…`, `Waiting for ${readyUrl} to answer…`);
        await waitForReady(readyUrl);
      } else {
        say("Nhấn một phím khi bot đã chạy.", "Press a key once the bot is running.");
        await waitForKey();
      }
      say(`Đang kiểm tra ${botUrl}…\n`, `Checking ${botUrl}…\n`);
    },
  });
  process.stdout.write(formatReport(report, lang));
  if (values.json !== undefined) await writeFile(values.json, `${JSON.stringify(report, null, 2)}\n`);
  return report.ok ? 0 : 1;
}

let code: number;
try {
  code = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof Interrupted) {
    code = 130;
  } else {
    // parseArgs throws a TypeError with a code for a bad flag; that is a usage error too.
    const usage = error instanceof UsageError || (error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS"));
    process.stderr.write(`kolta-conformance: ${error instanceof Error ? error.message : String(error)}\n${usage ? USAGE : ""}`);
    code = 2;
  }
}
// fetch keeps idle sockets open for a few seconds; exit once the output is written.
process.stdout.write("", () => process.exit(code));
