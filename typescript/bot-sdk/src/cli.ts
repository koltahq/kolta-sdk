#!/usr/bin/env node
// kolta-bot keygen: a new ML-DSA-65 key for a bot. Node 24 runs this
// file as it is (type stripping); it imports nothing but the signature entry.
import { generateKeyPair } from "@koltahq/contract/signature";

const [command] = process.argv.slice(2);
if (command === "keygen") {
  const { privateJwk, publicJwk } = await generateKeyPair();
  process.stdout.write(
    [
      "# Private JWK: keep it secret. It is createBot's `key`.",
      JSON.stringify(privateJwk),
      "# Public JWK: register it on the bot in Kolta.",
      JSON.stringify(publicJwk),
      "",
    ].join("\n"),
  );
} else {
  process.stderr.write("usage: kolta-bot keygen\n");
  process.exitCode = 2;
}
