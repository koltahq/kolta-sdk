// Its own file: it needs the validators not yet built in this module graph.
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterEach, expect, it, vi } from "vitest";
import { callyManifest, eventFixtures, validateEvent, validateManifest } from "../src/index.js";

afterEach(() => {
  vi.restoreAllMocks();
});

it("builds the validators again after a failed build, instead of reporting a schema as not loaded", () => {
  const original = Ajv2020.prototype.addSchema;
  let fail = true;
  vi.spyOn(Ajv2020.prototype, "addSchema").mockImplementation(function (this: Ajv2020, ...args: Parameters<Ajv2020["addSchema"]>) {
    // Our call passes all four schemas at once; ajv's own meta-schema calls pass one.
    if (fail && Array.isArray(args[0])) {
      fail = false;
      throw new EvalError("Code generation from strings disallowed for this context");
    }
    return original.apply(this, args);
  });
  expect(() => validateManifest(callyManifest)).toThrow(EvalError);
  expect(validateEvent(eventFixtures.ping)).toEqual({ ok: true, value: eventFixtures.ping });
});
