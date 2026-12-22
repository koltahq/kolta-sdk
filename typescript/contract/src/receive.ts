// A bot reading what Kolta sent (§10), without compiling anything at run time:
// the validation code is receive.gen.ts, ajv's standalone code for the
// schemas, so this entry also runs where code generation from strings is
// forbidden (Cloudflare Workers, Vercel Edge, a strict CSP).
import type { ErrorObject } from "ajv";
import eventsSchema from "../schema/events.schema.json" with { type: "json" };
import { toErrors } from "./errors.js";
import * as generated from "./receive.gen.js";
import type {
  ActionResultAccepted,
  ErrorBody,
  EventsAccepted,
  FileUploaded,
  Hire,
  HireList,
  HireToken,
  Jwks,
  ReceivedActionResponse,
  ReceivedEvent,
  ReceivedGatewayCallAnswer,
  ReceivedMe,
  Result,
  ValidationError,
} from "./types.js";

type Generated = ((value: unknown) => boolean) & { errors?: ErrorObject[] | null };

/**
 * Fields this version does not know are dropped from the returned copy (the
 * generated code removes them), and a value of a list §10 calls additive is
 * accepted: test/receive.test.ts names those lists when it generates the code.
 */
function reader<T>(validate: Generated): (value: unknown) => Result<T> {
  return (value) => {
    const input: unknown = structuredClone(value);
    // The generated code checks exactly the shape T describes.
    return validate(input) ? { ok: true, value: input as T } : { ok: false, errors: toErrors(validate.errors ?? []) };
  };
}

export type ParsedEvent =
  | { ok: true; value: ReceivedEvent }
  | {
      ok: false;
      /** The type is one this version does not know: answer 204 (§10). */
      unknownType: boolean;
      errors: ValidationError[];
    };

const EVENT_TYPES: readonly string[] = eventsSchema.properties.type.enum;
const parseKnownEvent = reader<ReceivedEvent>(generated.parseEvent);

/**
 * An event POSTed by Kolta, as a bot must read it (§10): fields this version
 * does not know are dropped from the returned copy, a hire.sync reason this
 * version does not list is accepted, and an unknown type is reported as such
 * so the bot can answer 204.
 */
export function parseEvent(value: unknown): ParsedEvent {
  const type: unknown = typeof value === "object" && value !== null ? (value as { type?: unknown }).type : undefined;
  if (typeof type === "string" && !EVENT_TYPES.includes(type)) {
    return { ok: false, unknownType: true, errors: [{ at: "/type", message: `unknown event type "${type}"` }] };
  }
  const result = parseKnownEvent(value);
  return result.ok ? result : { ...result, unknownType: false };
}

// The Bot API answers and JWKS a bot reads, read like parseEvent.
export const parseHire = reader<Hire>(generated.parseHire);
export const parseHireList = reader<HireList>(generated.parseHireList);
export const parseHireToken = reader<HireToken>(generated.parseHireToken);
export const parseActionResponse = reader<ReceivedActionResponse>(generated.parseActionResponse);
export const parseActionResultAccepted = reader<ActionResultAccepted>(generated.parseActionResultAccepted);
export const parseEventsAccepted = reader<EventsAccepted>(generated.parseEventsAccepted);
export const parseFileUploaded = reader<FileUploaded>(generated.parseFileUploaded);
export const parseMe = reader<ReceivedMe>(generated.parseMe);
export const parseErrorBody = reader<ErrorBody>(generated.parseErrorBody);
export const parseJwks = reader<Jwks>(generated.parseJwks);
/** §9: the MCP Gateway's answer to POST /v1/call (its 409 is an ErrorBody: parseErrorBody). */
export const parseGatewayCallAnswer = reader<ReceivedGatewayCallAnswer>(generated.parseGatewayCallAnswer);
