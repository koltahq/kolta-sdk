import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

it("every export points at what exists", () => {
  const { exports } = JSON.parse(read("package.json")) as { exports: Record<string, string> };
  for (const target of Object.values(exports)) {
    const path = target.replace("*", target.startsWith("./schema/") ? "manifest.schema.json" : "signature-vectors.json");
    expect(existsSync(new URL(`../${path}`, import.meta.url)), target).toBe(true);
  }
});

it("the gate, signature and cron entry points load no runtime code, so they do not pull in ajv", () => {
  for (const file of ["src/gate.ts", "src/signature.ts", "src/cron.ts", "src/fixtures.ts"]) {
    expect(read(file).match(/^import (?!type )/gm), file).toBeNull();
  }
});
