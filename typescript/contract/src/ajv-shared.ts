// What the validators built at run time (validate.ts) and the generated
// readers (receive.gen.ts) share, so both judge a value alike. Nothing
// here compiles code: the generated readers import it where code generation
// from strings is forbidden.
import { fullFormats } from "ajv-formats/dist/formats.js";
import equalModule from "ajv/dist/runtime/equal.js";
import ucs2lengthModule from "ajv/dist/runtime/ucs2length.js";

export const AJV_OPTIONS = {
  strict: true,
  allErrors: true,
  allowUnionTypes: true,
  discriminator: true,
  // For parentSchema.description in toErrors.
  verbose: true,
} as const;

/** manifest.schema.json Url: what the pattern there cannot say. */
function isHttpUrl(value: string): boolean {
  // Spaces and control characters: new URL() would silently strip them, so the stored text would not be the link drawn.
  // oxlint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f]/.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (url.protocol === "https:" || url.protocol === "http:") && url.hostname !== "" && url.username === "" && url.password === "";
}

export const formats = { "date-time": fullFormats["date-time"], "http-url": isHttpUrl };

/** ajv's helpers are CommonJS: Node hands over module.exports, a bundler may hand over exports.default. */
function commonJsDefault<T>(module: T): T {
  return (module as { default?: T }).default ?? module;
}

/** The ajv helpers the generated readers call. */
export const runtime = { equal: commonJsDefault(equalModule), ucs2length: commonJsDefault(ucs2lengthModule) };
