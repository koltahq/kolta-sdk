// Builders for the common bot events of §6.1, and the development-mode check
// of what a bot sends.
import type {
  AttentionClearEvent,
  AttentionEvent,
  ErrorEvent,
  MessageCompleteEvent,
  MessageDeltaEvent,
  ProgressEvent,
  ReportEvent,
  StatsEvent,
  ValidationError,
} from "@koltahq/contract";

/** A whole message in one go, or the end of a streamed one when `text` is given there. */
export function say(text: string, extras: Omit<MessageCompleteEvent, "type" | "text"> = {}): MessageCompleteEvent {
  return { type: "message.complete", text, ...extras };
}

/** Appends text to the message being written; the first delta creates it. */
export function delta(text: string): MessageDeltaEvent {
  return { type: "message.delta", delta: text };
}

/** Finishes the message the deltas wrote: the terminal event of a streamed turn. */
export function done(extras: Omit<MessageCompleteEvent, "type"> = {}): MessageCompleteEvent {
  return { type: "message.complete", ...extras };
}

/** One status line under the chat; Kolta keeps nothing. */
export function progress(text: string): ProgressEvent {
  return { type: "progress", text };
}

/** The turn failed; the owner sees `message`. `code` is snake_case. */
export function fail(code: string, message: string, retryable = false): ErrorEvent {
  return { type: "error", code, message, retryable };
}

export function report(fields: Omit<ReportEvent, "type">): ReportEvent {
  return { type: "report", ...fields };
}

export function stats(items: StatsEvent["items"]): StatsEvent {
  return { type: "stats", items };
}

export function attention(fields: Omit<AttentionEvent, "type">): AttentionEvent {
  return { type: "attention", ...fields };
}

export function clearAttention(code: string): AttentionClearEvent {
  return { type: "attention.clear", code };
}

/** What the bot was about to send does not follow v1: Kolta would answer 422. */
export class InvalidBodyError extends Error {
  override readonly name = "InvalidBodyError";
  readonly errors: readonly ValidationError[];

  constructor(what: string, errors: readonly ValidationError[]) {
    const list = errors.map((e) => `${e.at === "" ? "(the value itself)" : e.at} ${e.message}`).join("; ");
    super(`${what} would be refused by Kolta (422): ${list}`);
    this.errors = errors;
  }
}

/** Read on every call: process may not exist outside Node, and a test may change it. */
function development(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.NODE_ENV !== "production";
}

export type OutgoingCheck =
  | "validateBotEvent"
  | "validateEventBatch"
  | "validateViewQueryAnswer"
  | "validateViewActionAnswer"
  | "validateActionRequest"
  | "validateActionResult";

/** ajv compiles the contract's validators with new Function. Asked once, before ajv would dump its source into the log. */
let codeGeneration: boolean | undefined;
function codeGenerationAllowed(): boolean {
  if (codeGeneration === undefined) {
    try {
      Function("");
      codeGeneration = true;
    } catch {
      codeGeneration = false;
      console.warn("kolta bot: this runtime forbids code generation from strings, so the development-mode check of what the bot sends is off. Kolta still refuses an invalid body (422).");
    }
  }
  return codeGeneration;
}

/** Outside production, throws InvalidBodyError naming each wrong field. */
export async function checkOutgoing(check: OutgoingCheck, value: unknown, what: string): Promise<void> {
  if (!development() || !codeGenerationAllowed()) return;
  // Imported here, so a bot in production never loads the validators (and ajv's compiler).
  const contract = await import("@koltahq/contract");
  const result = contract[check](value);
  if (!result.ok) throw new InvalidBodyError(what, result.errors);
}
