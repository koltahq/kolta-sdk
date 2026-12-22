# kolta-sdk for Rust

Build a bot service for Kolta: it checks Kolta's signature on every event, runs your handler at most once per event, answers as
JSON or as a stream, and signs your calls to the Bot API. The protocol is
[kolta.bot/v1](https://github.com/koltahq/kolta-sdk/blob/main/protocol/v1.md).

```sh
cargo add kolta-sdk serde_json
cargo add tokio --features macros,rt-multi-thread
cargo install kolta-sdk && kolta-bot keygen   # line 2: the private key, for the bot; line 4: the public one, to register in Kolta
```

It needs a C compiler, for the signature library
[aws-lc-rs](https://aws.github.io/aws-lc-rs/requirements/index.html).

```rust,no_run
use kolta_sdk::{Bot, BoxError, Turn, delta, done, say, serve};
use tokio::net::TcpListener;

#[tokio::main]
async fn main() -> Result<(), BoxError> {
    let key = serde_json::from_str(&std::env::var("BOT_KEY")?)?;
    let bot = Bot::builder("hello", key, std::env::var("KOLTA_URL")?)
        .on_message(|ctx| async move {
            let text = ctx.data.message.text;
            if text == "hi" {
                return Ok(Turn::from(say("Hello!")));
            }
            Ok(Turn::stream(|out| async move {
                for word in text.split_whitespace() {
                    out.send(delta(format!("{word} "))).await?;
                }
                out.send(done()).await?;
                Ok(())
            }))
        })
        .build()?;
    serve(bot, TcpListener::bind("0.0.0.0:4740").await?, "/bot").await?;
    Ok(())
}
```

More examples: [examples](https://github.com/koltahq/kolta-sdk/tree/main/rust/examples).

## Handlers

A handler is a closure that returns a future of `Result<_, BoxError>`. It gets one `ctx`: `hire`, `data`, `token` (for the MCP
Gateway), `kolta` (the Bot API for this hire), `stopped` and the event's `event_id`, `attempt`, `time` and `deadline`.

| Method | Event | Answer |
| --- | --- | --- |
| `on_message` | the owner wrote | a turn |
| `on_card_action` | a button of a card | a turn |
| `on_action_resolved` | an action was decided or done | a turn |
| `on_schedule_due` | a scheduled run | a turn; an empty `Vec` closes the run as "nothing new" |
| `on_hire_sync` | the hire changed | `()` |
| `on_view_query`, `on_view_action` | a data view | the view's answer, or `None` for a view the bot does not serve (404) |

A turn is `()` (nothing now), one event, a `Vec` of them, or `Turn::stream`. `say`, `delta`, `done`, `progress`, `fail`, `stats`
and `clear_attention` make the events; the others come from their type, `Report { .. }.into()`.

- **A status instead of an answer:** `Err(StatusError::new(409, "unknown_hire").into())`. Not from a stream: its 200 is already
  out. Any other error is a 500, which Kolta retries.
- **Stop.** When the owner presses Stop, Kolta closes the connection. A stream's work is dropped at what it awaits. A handler that
  returns its answer runs on, with `ctx.stopped` cancelled; `ctx.check_stopped()?` ends it.
- **Redelivery.** An event that comes again gets the answer already given, or waits for the run still going. A run that failed or
  was cut keeps nothing. This memory lives in the process, for 15 minutes; a bot on several instances passes `seen_store` and
  `hire_seq_store` backed by shared storage.
- **Mistakes.** The types rule out most invalid events. Kolta answers 422 to the rest, such as a card with four metrics; the
  conformance kit finds them.
- **Errors** go to `tracing`, or to `on_error`.

## The Bot API

`bot.kolta()`, or `KoltaClient::new(bot_id, &key, url)` alone; `ctx.kolta` is the same for one hire: `post_events`,
`propose_action`, `action_result`, `get_hire`, `list_hires`, `all_hires`, `hire_token`, `upload_file`, `download_file`, `me`.
Calls are tried at most 4 times, on a network error, 429 and 5xx; an upload only once. A refusal is a `ClientError::Api` with
`status`, `code` and `at`.

## In your own server

`bot.handle(request)` takes any `http::Request` and answers an `http::Response`. In axum:
`any(move |request: Request| async move { bot.handle(request).await })`. A proxy in front must not buffer the answer.
