# Kolta SDK

Build a bot for Kolta in TypeScript, Python or Rust. A bot is a web service of your own: Kolta sends it signed events
(a message, a button press, a scheduled run), and it answers. The SDK checks Kolta's signature, runs your handler at most
once per event, streams your answer, and signs your own calls to Kolta. The protocol between them is `kolta.bot/v1`
([protocol/v1.md](protocol/v1.md)).

| Language | Package | Needs | Folder |
| --- | --- | --- | --- |
| TypeScript | `@koltahq/bot-sdk` | Node 24.7+, or any runtime with `fetch` and WebCrypto ML-DSA-65 | [typescript/bot-sdk](typescript/bot-sdk) |
| Python | `kolta-sdk` | Python 3.11+ | [python](python) |
| Rust | `kolta-sdk` | Rust 1.88+ and a C compiler | [rust](rust) |

The conformance kit, `@koltahq/conformance`, tests a bot in any language, with or without an SDK.

## Install

TypeScript, from npmjs.com:

```sh
npm install @koltahq/bot-sdk
```

Python, from PyPI, or from a tag of this repository:

```sh
pip install "kolta-sdk[serve]"
pip install "kolta-sdk[serve] @ git+https://github.com/koltahq/kolta-sdk@v0.1.0#subdirectory=python"
```

Rust, from crates.io, or from a tag of this repository:

```sh
cargo add kolta-sdk
cargo add kolta-sdk --git https://github.com/koltahq/kolta-sdk --tag v0.1.0
```

The versions are on the [releases page](https://github.com/koltahq/kolta-sdk/releases).

## Hello bot

Make the bot's key first: `npx kolta-bot keygen` (in the folder where you installed `@koltahq/bot-sdk`), `kolta-bot keygen`
(Python), or `cargo install kolta-sdk` and then
`kolta-bot keygen`. It prints a private key, which the bot gets as `BOT_KEY`, and a public key, which you register on the bot
in Kolta.

TypeScript ([hello-bot.ts](typescript/bot-sdk/examples/hello-bot.ts)):

```ts
import { createBot, say } from "@koltahq/bot-sdk";
import { serve } from "@koltahq/bot-sdk/node";

const bot = createBot({
  botId: "hello",
  key: JSON.parse(process.env.BOT_KEY ?? "{}"),
  kolta: { url: process.env.KOLTA_URL ?? "http://127.0.0.1:4700" },
  handlers: {
    onMessage: ({ data }) => [say(`You said: ${data.message.text}`)],
  },
});

serve(bot, { port: Number(process.env.PORT ?? 4740), path: "/bot" });
```

Python ([hello_bot.py](python/examples/hello_bot.py)):

```python
import json
import os

from kolta_sdk import Bot, EventContext, say, serve
from kolta_sdk.types import BotEvent, MessageCreatedData

bot = Bot(
    bot_id="hello",
    key=json.loads(os.environ["BOT_KEY"]),
    kolta_url=os.environ.get("KOLTA_URL", "http://127.0.0.1:4700"),
)


@bot.on_message
async def reply(ctx: EventContext[MessageCreatedData]) -> list[BotEvent]:
    return [say(f"You said: {ctx.data['message']['text']}")]


if __name__ == "__main__":
    serve(bot, port=int(os.environ.get("PORT", "4740")), path="/bot")
```

Rust ([hello_bot.rs](rust/examples/hello_bot.rs); it also needs `serde_json`, and `tokio` with `macros` and
`rt-multi-thread`):

```rust
use std::env;

use kolta_sdk::{Bot, BoxError, say, serve};
use tokio::net::TcpListener;

#[tokio::main]
async fn main() -> Result<(), BoxError> {
    let url = env::var("KOLTA_URL").unwrap_or_else(|_| "http://127.0.0.1:4700".into());
    let bot = Bot::builder("hello", serde_json::from_str(&env::var("BOT_KEY")?)?, url)
        .on_message(|ctx| async move { Ok(say(format!("You said: {}", ctx.data.message.text))) })
        .build()?;

    let port: u16 = env::var("PORT").map_or(Ok(4740), |port| port.parse())?;
    serve(bot, TcpListener::bind(("0.0.0.0", port)).await?, "/bot").await?;
    Ok(())
}
```

Each folder also has an echo bot, which streams, sends a card, proposes an action and answers a scheduled run.

## Test your bot

The conformance kit stands in for Kolta and tests a running bot against the protocol. It needs Node 24.7+, whatever the bot
is written in. Save the public key in `public.jwk.json`, then:

```sh
npx @koltahq/conformance --lang en --listen 4700 --manifest hello/manifest.json --bot-jwk public.jwk.json \
  --bot-url http://127.0.0.1:4740/bot --ready-url http://127.0.0.1:4740/bot
```

Start the bot with `KOLTA_URL=http://127.0.0.1:4700`. More in [typescript/conformance](typescript/conformance).

## The same in every language

- Verify Kolta's signed requests, in the order the protocol sets, with replay protection.
- Sign the bot's own requests, and make its key (`kolta-bot keygen`).
- Handlers for every event, typed, and typed bot events to answer with, as JSON or as a stream.
- At most one run per event: a redelivery gets the answer already given, or waits for the run still going.
- The whole Bot API: events, actions, action results, hires, hire tokens, files.

All three pass the protocol's known-answer signature vectors
([signature-vectors.json](typescript/contract/fixtures/signature-vectors.json)) and the conformance kit on every push. Every week the
packages on npmjs.com, PyPI and crates.io are installed on a clean machine and pass it too
([published.yml](.github/workflows/published.yml)).

Two things differ. TypeScript and Python check an answer against the protocol's schemas before sending it, unless
`KOLTA_ENV=production`; Rust's types rule most of those mistakes out, and Kolta answers 422 to the rest (say, a card with four
metrics). And only TypeScript checks a Manifest (`validateManifest` in `@koltahq/contract`); the kit does it for a bot in any
language.

## Signatures

Kolta and bots sign with ML-DSA-65 (FIPS 204), which stays safe against a quantum computer. Each SDK uses a library that others
maintain:

- TypeScript: the runtime's own WebCrypto.
- Python: [cryptography](https://cryptography.io), 48 or later.
- Rust: [aws-lc-rs](https://github.com/aws/aws-lc-rs), maintained by AWS. Its ML-DSA is part of the stable `signature` module
  since 1.18, where before it was marked unstable. The other choice, RustCrypto's `ml-dsa`, says in its README that it was never
  independently audited. The price is a C compiler at build time.

## Work on this repository

`scripts/check` runs everything CI runs; `scripts/check python` runs one language. `scripts/hello.sh rust` installs an SDK in
an empty folder and tests its example bots with the kit.

`protocol/v1.md`, the schemas and the fixtures are the protocol's. Kolta decides them; a change starts there and is copied
here. The tests fail when a language no longer matches the schemas.

### Releases

1. `scripts/version.mjs 0.2.0`, and land it on `main`.
2. Push the tag `v0.2.0`. The [release workflow](.github/workflows/release.yml) runs every check, publishes, and makes the
   GitHub Release with the Python wheel.

A push that changes the release workflow or a package's manifest rehearses the release: it builds the packages and publishes
nothing. So does "Run workflow".

No registry token is stored. Each registry trusts `release.yml` and one environment: `pypi` on PyPI, `npm` on npmjs.com,
`crates` on crates.io. npmjs.com and crates.io accept that setting only for a package that exists, so a person publishes the
first version of `@koltahq/contract`, `@koltahq/bot-sdk`, `@koltahq/conformance` (the `npm` artifact of a rehearsal, in this
order) and `kolta-sdk`. Then set the repository variables `PUBLISH_NPM` and `PUBLISH_CRATES` to `true`.

## License

Apache-2.0, see [LICENSE](LICENSE).
