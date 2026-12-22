// The report quotes the protocol: every sentence it prints must be in
// protocol/v1.md, so the next amendment of the document fails here.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { R } from "../src/checks.js";

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const protocol = flat(readFileSync(new URL("../../../protocol/v1.md", import.meta.url), "utf8"));

it.each(Object.entries(R))("R.%s is quoted from protocol/v1.md", (_, rule) => {
  // Table cells are joined with " | ", skipped text is " … ".
  const pieces = rule.text.split(/ \| | … /).filter((piece) => piece !== "…" && piece !== "");
  for (const piece of pieces) expect(protocol, piece).toContain(flat(piece));
  expect(protocol).toContain(`## ${rule.section.slice(1).split(".")[0]}.`);
});
