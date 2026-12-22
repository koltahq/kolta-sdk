#!/usr/bin/env node
// The five packages share one version.
//   scripts/version.mjs 0.2.0         writes it into every package
//   scripts/version.mjs check v0.2.0  fails unless every package has it (the release workflow, against the tag)
import { readFileSync, writeFileSync } from "node:fs";

const json = /^(  "version": ")([^"]+)(")/m;
const toml = /^(version = ")([^"]+)(")/m;
const files = [
  ["typescript/contract/package.json", json],
  ["typescript/bot-sdk/package.json", json],
  ["typescript/conformance/package.json", json],
  ["python/pyproject.toml", toml],
  ["rust/Cargo.toml", toml],
  ["rust/Cargo.lock", /^(name = "kolta-sdk"\nversion = ")([^"]+)(")/m],
];

const check = process.argv[2] === "check";
const version = (check ? process.argv[3] : process.argv[2])?.replace(/^v/, "");
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
  console.error("usage: scripts/version.mjs [check] <major.minor.patch>");
  process.exit(2);
}
for (const [file, pattern] of files) {
  const url = new URL(`../${file}`, import.meta.url);
  const text = readFileSync(url, "utf8");
  const found = pattern.exec(text)?.[2];
  if (check && found !== version) {
    console.error(`${file} has version ${found}, not ${version}`);
    process.exitCode = 1;
  }
  if (!check) writeFileSync(url, text.replace(pattern, `$1${version}$3`));
}
