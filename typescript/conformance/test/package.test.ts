import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

it("declares every package the command and the sources import", () => {
  const { dependencies } = JSON.parse(read("package.json")) as { dependencies: Record<string, string> };
  const files = readdirSync(new URL("../src", import.meta.url)).map((f) => `src/${f}`);
  for (const file of files) {
    for (const [, spec = ""] of read(file).matchAll(/from "([^".][^"]*)"/g)) {
      if (spec.startsWith("node:")) continue;
      const name = spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");
      expect(Object.keys(dependencies), `${file} imports ${spec}`).toContain(name);
    }
  }
});
