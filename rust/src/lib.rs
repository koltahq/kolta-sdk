//! Build a bot service for Kolta (protocol `kolta.bot/v1`).
//!
//! [`Bot`] verifies what Kolta sends, runs a handler at most once per event and answers inline, as JSON or as a stream.
//! [`KoltaClient`] calls the Bot API with the bot's own signature. `cargo run --bin kolta-bot -- keygen` makes a key.

mod bot;
mod client;
mod events;
mod serve;
pub mod signature;
mod store;
pub mod types;

pub use bot::{Bot, BotBody, BotBuilder, BoxError, EventContext, Out, StatusError, Stopped, Turn};
pub use client::{ClientError, HireClient, KoltaApiError, KoltaClient};
pub use events::{clear_attention, delta, done, fail, progress, say, stats};
pub use serve::serve;
pub use signature::{PrivateJwk, Refused, RequestSigner, SignedRequest, Verified, VerifyError, bot_target, request_target};
pub use store::{HireSeqStore, MemoryHireSeqStore, MemorySeenStore, RecordedAnswer, SeenRecord, SeenStore};

/// The README's example, compiled.
#[cfg(doctest)]
#[doc = include_str!("../README.md")]
struct Readme;
