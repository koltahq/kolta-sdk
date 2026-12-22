//! The hello bot: repeats what the owner writes. BOT_KEY is the private JWK `kolta-bot keygen` printed.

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
