// ajv's errors as { at, message }: shared by the validators built at run
// time and the generated readers.
import type { ErrorObject } from "ajv";
import { pointerToken } from "./gate.js";
import type { ValidationError } from "./types.js";

// ajv's text for this oneOf ("must match exactly one schema in oneOf") does not say which fields.
const ONE_OF_MESSAGES: Record<string, string> = {
  "#/properties/then/properties/limit/oneOf": "must have exactly one of max and max_from",
};

const under = (e: ErrorObject, x: ErrorObject) => e.instancePath === x.instancePath || e.instancePath.startsWith(`${x.instancePath}/`);

export function toErrors(errors: ErrorObject[]): ValidationError[] {
  const out = new Map<string, ValidationError>();
  const explained = errors.filter((e) => ONE_OF_MESSAGES[e.schemaPath] !== undefined);
  // An anyOf whose schema has a description and no other keyword (Cell): the description says
  // what is allowed, and every other error at or under it comes from one of its branches.
  const described = errors.filter((e) => e.keyword === "anyOf" && typeof e.parentSchema?.description === "string");
  for (const e of errors) {
    // An "if" failure only says that its "then" failed; that error is reported on its own.
    // A propertyNames failure is reported by the error inside it, at the name.
    if (e.keyword === "if" || e.keyword === "propertyNames") continue;
    // The branches of an explained oneOf are replaced by its message.
    if (explained.some((x) => x.instancePath === e.instancePath && e.schemaPath.startsWith(`${x.schemaPath}/`))) continue;
    if (described.some((x) => x !== e && under(e, x))) continue;
    let at = e.instancePath;
    let message = ONE_OF_MESSAGES[e.schemaPath] ?? e.message ?? e.keyword;
    const params = e.params as Record<string, unknown>;
    const description: unknown = e.parentSchema?.description;
    if (e.propertyName !== undefined) at += `/${pointerToken(e.propertyName)}`;
    if (e.keyword === "required") {
      at += `/${pointerToken(String(params.missingProperty))}`;
      message = "is required";
    } else if (e.keyword === "additionalProperties") {
      at += `/${pointerToken(String(params.additionalProperty))}`;
      message = "is not allowed";
    } else if (e.keyword === "discriminator") {
      at += `/${pointerToken(String(params.tag))}`;
      message = params.tagValue === undefined ? "is required" : "is not a known value";
    } else if (e.keyword === "false schema") {
      message = "is not allowed";
    } else if (e.keyword === "const") {
      message = `must be ${JSON.stringify(params.allowedValue)}`;
    } else if (e.keyword === "enum") {
      message = `must be one of ${(params.allowedValues as unknown[]).map((v) => JSON.stringify(v)).join(", ")}`;
    } else if ((e.keyword === "pattern" || e.keyword === "format" || e.keyword === "anyOf" || e.keyword === "not") && typeof description === "string") {
      message = `must be ${description}`;
    }
    if (e.propertyName !== undefined) message = `is not a valid name: ${message}`;
    out.set(`${at}\n${message}`, { at, message });
  }
  return [...out.values()];
}
