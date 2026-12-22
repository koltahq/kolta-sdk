//! The common bot events (protocol section 6.1). The rest are made from their type: `Report { .. }.into()`.

use crate::types::{BotEvent, BotEventKind, MessageComplete, Stat};

/// A whole message in one go. With cards or files: `MessageComplete { .. }.into()`.
pub fn say(text: impl Into<String>) -> BotEvent {
    MessageComplete { text: Some(text.into()), ..MessageComplete::default() }.into()
}

/// Appends text to the message being written; the first delta creates it.
pub fn delta(text: impl Into<String>) -> BotEvent {
    BotEventKind::MessageDelta { message_id: None, delta: text.into() }.into()
}

/// Finishes the message the deltas wrote: the terminal event of a streamed turn.
pub fn done() -> BotEvent {
    MessageComplete::default().into()
}

/// One status line under the chat; Kolta keeps nothing.
pub fn progress(text: impl Into<String>) -> BotEvent {
    BotEventKind::Progress { text: text.into() }.into()
}

/// The turn failed; the owner sees `message`. `code` is snake_case.
pub fn fail(code: impl Into<String>, message: impl Into<String>, retryable: bool) -> BotEvent {
    BotEventKind::Error { code: code.into(), message: message.into(), retryable }.into()
}

pub fn stats(items: Vec<Stat>) -> BotEvent {
    BotEventKind::Stats { items }.into()
}

pub fn clear_attention(code: impl Into<String>) -> BotEvent {
    BotEventKind::AttentionClear { code: code.into() }.into()
}
