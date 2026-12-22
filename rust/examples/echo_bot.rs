//! The echo bot: streams a message back word by word, shows a card on "card", proposes an action on "act", and reports
//! once a day how much it repeated. Its Manifest is typescript/bot-sdk/examples/echo.manifest.json.

use std::collections::HashMap;
use std::env;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use kolta_sdk::types::{ActionOutcome, ActionRequest, ActionStatus, Button, Card, FinishReason, MessageComplete, Report};
use kolta_sdk::{Bot, BoxError, Turn, delta, say, serve};
use serde_json::json;
use tokio::net::TcpListener;

#[tokio::main]
async fn main() -> Result<(), BoxError> {
    // Messages each hire had repeated since its last scheduled run. In memory, for the example.
    let echoed = Arc::new(Mutex::new(HashMap::<String, u32>::new()));
    let counted = echoed.clone();

    let url = env::var("KOLTA_URL").unwrap_or_else(|_| "http://127.0.0.1:4700".into());
    let bot = Bot::builder("echo", serde_json::from_str(&env::var("BOT_KEY")?)?, url)
        .on_message(move |ctx| {
            let echoed = echoed.clone();
            async move {
                let message = &ctx.data.message;
                let text = message.text.trim().to_owned();
                if text == "card" {
                    let button = Button { id: "wave".into(), label: "Wave".into(), ..Button::default() };
                    let card = Card {
                        id: "hello".into(),
                        title: "Hello".into(),
                        body: Some("Try the button.".into()),
                        buttons: vec![button],
                        ..Card::default()
                    };
                    return Ok(Turn::from(vec![
                        MessageComplete { text: Some("A card:".into()), cards: vec![card], ..MessageComplete::default() }.into(),
                    ]));
                }
                if text == "act" {
                    // Kolta decides from the owner's settings; an "ask" arrives later as action.resolved.
                    let action = ActionRequest {
                        idempotency_key: message.id.clone(),
                        action: "send_echo".into(),
                        params: serde_json::from_value(json!({ "text": text }))?,
                        note: None,
                    };
                    let answer = ctx.kolta.propose_action(&action).await?;
                    return Ok(say(format!("Kolta answered: {:?} ({}).", answer.decision, answer.reason)).into());
                }
                *echoed.lock().unwrap().entry(ctx.hire.id).or_default() += 1;
                // Each event reaches the owner as it is sent. Stop drops this at what it awaits.
                Ok(Turn::stream(|out| async move {
                    for word in text.split_whitespace() {
                        out.send(delta(format!("{word} "))).await?;
                        tokio::time::sleep(Duration::from_millis(150)).await;
                    }
                    out.send(MessageComplete { finish_reason: Some(FinishReason::Stop), ..MessageComplete::default() }.into()).await?;
                    Ok(())
                }))
            }
        })
        .on_card_action(|ctx| async move { Ok(say(format!("You pressed \"{}\".", ctx.data.button_id))) })
        .on_action_resolved(|ctx| async move {
            let action = &ctx.data.action;
            // An approved via-"bot" action is the bot's to run, then to report.
            if action.status == ActionStatus::Approved {
                ctx.kolta.action_result(&action.id, ActionOutcome::Done, format!("Repeated: {}", action.params["text"])).await?;
            }
            Ok(say(format!("Action {}: {:?}.", action.action, action.status)))
        })
        // A run with nothing to tell answers an empty Vec, which closes it at once as "nothing new".
        .on_schedule_due(move |ctx| {
            let count = counted.lock().unwrap().remove(&ctx.hire.id);
            async move {
                let report = count.map(|count| Report {
                    title: "Daily report".into(),
                    summary: format!("I repeated {count} messages."),
                    run_id: Some(ctx.data.run_id),
                    ..Report::default()
                });
                Ok(report.into_iter().map(Into::into).collect::<Vec<_>>())
            }
        })
        .build()?;

    let port: u16 = env::var("PORT").map_or(Ok(4730), |port| port.parse())?;
    serve(bot, TcpListener::bind(("0.0.0.0", port)).await?, "/echo").await?;
    Ok(())
}
