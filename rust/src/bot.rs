//! A bot service as one HTTP handler.
//!
//! It verifies what Kolta sends (protocol section 4), reads it leniently (section 10), runs the handler at most once per
//! event id (section 5.3) and answers inline, as JSON or as a stream (section 5.2).

use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use bytes::{Bytes, BytesMut};
use futures_util::StreamExt;
use futures_util::future::BoxFuture;
use futures_util::stream;
use http::header::{ALLOW, CACHE_CONTROL, CONTENT_TYPE, RETRY_AFTER};
use http::{HeaderName, HeaderValue, Method, Request, Response, StatusCode};
use http_body::Frame;
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Full, Limited, StreamBody};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::client::{ClientError, HireClient, KoltaClient};
use crate::serve::empty;
use crate::signature::{PROTOCOL, PrivateJwk, Refused, SignedRequest, VerifyError, bot_target, unix_now};
use crate::store::{HireSeqStore, MemoryHireSeqStore, MemorySeenStore, RecordedAnswer, SeenRecord, SeenStore};
use crate::types::{
    ActionResolvedData, BotEvent, BotVersion, CardActionData, EventBatch, Hire, HireSyncData, HireToken, Jwks, MessageCreatedData,
    PublicJwk, ScheduleDueData, ViewActionAnswer, ViewActionData, ViewQueryAnswer, ViewQueryData,
};

const MAX_BODY_BYTES: usize = 1024 * 1024;
/// Section 5.2 allows 60 s of silence; a comment every 15 s keeps proxies and Kolta patient.
const KEEPALIVE: Duration = Duration::from_secs(15);
/// Section 4: refetch Kolta's keys on an unknown kid, at most once a minute, counted from the last fetch that worked.
const JWKS_REFETCH: Duration = Duration::from_secs(60);
/// After a failed fetch: soon enough that Kolta's next attempt of the same event finds the keys.
const JWKS_RETRY: Duration = Duration::from_secs(5);
const JWKS_TIMEOUT: Duration = Duration::from_secs(5);

/// What a handler fails with. A [`StatusError`] picks the answer; anything else is a 500 that Kolta retries.
pub type BoxError = Box<dyn std::error::Error + Send + Sync>;
/// The body of an answer. An error in it means the stream was cut: the server must drop the connection without ending it.
pub type BotBody = UnsyncBoxBody<Bytes, BoxError>;

type OnError = Arc<dyn Fn(&BoxError, Option<&str>) + Send + Sync>;
type Handler<D, A> = Box<dyn Fn(EventContext<D>) -> BoxFuture<'static, Result<A, BoxError>> + Send + Sync>;

/// What a handler gets.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct EventContext<D> {
    /// The event's id, the same on every redelivery.
    pub event_id: String,
    pub attempt: u64,
    pub time: String,
    /// How long Kolta waits for the answer.
    pub deadline: Duration,
    pub bot: BotVersion,
    pub hire: Hire,
    pub data: D,
    /// The hire token for the MCP Gateway (section 9).
    pub token: HireToken,
    /// The Bot API, bound to this hire.
    pub kolta: HireClient,
    /// Cancelled when Kolta closes the connection: the owner pressed Stop, or Kolta gave up on this attempt.
    pub stopped: CancellationToken,
}

impl<D> EventContext<D> {
    /// For a handler that returns its answer: `ctx.check_stopped()?` keeps nothing, so the next attempt does the work.
    pub fn check_stopped(&self) -> Result<(), Stopped> {
        if self.stopped.is_cancelled() { Err(Stopped) } else { Ok(()) }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stopped;

impl fmt::Display for Stopped {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Kolta closed the connection")
    }
}

impl std::error::Error for Stopped {}

/// Where a streaming handler sends its events.
#[derive(Debug, Clone)]
pub struct Out(mpsc::Sender<BotEvent>);

impl Out {
    /// Waits until the connection takes it, so the handler runs no further ahead than the owner reads.
    pub async fn send(&self, event: BotEvent) -> Result<(), Stopped> {
        self.0.send(event).await.map_err(|_| Stopped)
    }
}

struct Producer {
    work: BoxFuture<'static, Result<(), BoxError>>,
    events: mpsc::Receiver<BotEvent>,
}

/// What a turn answers: nothing (204), events as one JSON answer, or a stream of them. `()`, a `Vec` and one event convert into it.
pub struct Turn(Answer);

enum Answer {
    Nothing,
    Events(Vec<BotEvent>),
    Stream(Producer),
}

impl fmt::Debug for Turn {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.0 {
            Answer::Nothing => f.write_str("Nothing"),
            Answer::Events(events) => f.debug_tuple("Events").field(events).finish(),
            Answer::Stream(_) => f.write_str("Stream"),
        }
    }
}

impl Turn {
    /// Streams events as they come (`text/event-stream`). The stream ends when `work` does; an error in it cuts the
    /// stream, and Kolta marks the turn broken. When Kolta closes the connection, `work` is dropped at what it awaits.
    pub fn stream<F, Fut>(work: F) -> Self
    where
        F: FnOnce(Out) -> Fut,
        Fut: Future<Output = Result<(), BoxError>> + Send + 'static,
    {
        let (sender, events) = mpsc::channel(1);
        Self(Answer::Stream(Producer { work: Box::pin(work(Out(sender))), events }))
    }
}

impl From<()> for Turn {
    fn from((): ()) -> Self {
        Self(Answer::Nothing)
    }
}

impl From<Vec<BotEvent>> for Turn {
    fn from(events: Vec<BotEvent>) -> Self {
        Self(Answer::Events(events))
    }
}

impl From<BotEvent> for Turn {
    fn from(event: BotEvent) -> Self {
        Self(Answer::Events(vec![event]))
    }
}

/// Returned by a handler as its error, to answer Kolta with this status instead (section 5.2).
///
/// 409 when the bot does not know the hire (Kolta sends hire.sync and retries), 429 or 5xx to be retried, another 4xx for
/// a permanent failure. Nothing is kept, so a redelivery runs the handler again. A stream cannot use it: its 200 went out
/// before it ran.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatusError {
    status: StatusCode,
    code: String,
    message: Option<String>,
    retry_after: Option<Duration>,
}

impl StatusError {
    /// # Panics
    /// When `status` is not a 4xx or 5xx, or is 401, which belongs to the signature check.
    pub fn new(status: u16, code: impl Into<String>) -> Self {
        assert!((400..=599).contains(&status) && status != 401, "status must be a 4xx or 5xx other than 401, got {status}");
        let status = StatusCode::from_u16(status).expect("in range");
        Self { status, code: code.into(), message: None, retry_after: None }
    }

    #[must_use]
    pub fn message(mut self, message: impl Into<String>) -> Self {
        self.message = Some(message.into());
        self
    }

    /// Sent as Retry-After, in whole seconds.
    #[must_use]
    pub fn retry_after(mut self, wait: Duration) -> Self {
        self.retry_after = Some(wait);
        self
    }
}

impl fmt::Display for StatusError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} {}", self.status.as_u16(), self.code)
    }
}

impl std::error::Error for StatusError {}

#[derive(Default)]
struct Handlers {
    hire_sync: Option<Handler<HireSyncData, ()>>,
    message: Option<Handler<MessageCreatedData, Turn>>,
    card_action: Option<Handler<CardActionData, Turn>>,
    action_resolved: Option<Handler<ActionResolvedData, Turn>>,
    schedule_due: Option<Handler<ScheduleDueData, Turn>>,
    view_query: Option<Handler<ViewQueryData, Option<ViewQueryAnswer>>>,
    view_action: Option<Handler<ViewActionData, Option<ViewActionAnswer>>>,
}

fn boxed<D, F, Fut, A, B>(handler: F) -> Option<Handler<D, B>>
where
    F: Fn(EventContext<D>) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<A, BoxError>> + Send + 'static,
    A: Into<B>,
{
    Some(Box::new(move |context| {
        let work = handler(context);
        Box::pin(async move { work.await.map(Into::into) })
    }))
}

/// Every handler is optional. An event without one is answered 204; a view without one 404.
#[must_use]
pub struct BotBuilder {
    bot_id: String,
    key: PrivateJwk,
    url: String,
    http: Option<reqwest::Client>,
    jwks: Option<Jwks>,
    seen: Arc<dyn SeenStore>,
    hire_seq: Arc<dyn HireSeqStore>,
    on_error: OnError,
    handlers: Handlers,
}

impl fmt::Debug for BotBuilder {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BotBuilder").field("bot_id", &self.bot_id).field("url", &self.url).finish_non_exhaustive()
    }
}

macro_rules! handler {
    ($(#[$meta:meta])* $method:ident, $field:ident, $data:ty, $answer:ty) => {
        $(#[$meta])*
        pub fn $method<F, Fut, A>(mut self, handler: F) -> Self
        where
            F: Fn(EventContext<$data>) -> Fut + Send + Sync + 'static,
            Fut: Future<Output = Result<A, BoxError>> + Send + 'static,
            A: Into<$answer>,
        {
            self.handlers.$field = boxed(handler);
            self
        }
    };
}

impl BotBuilder {
    handler!(
        /// The hire changed. Runs of one hire never overlap, and a state older than one seen is dropped.
        on_hire_sync,
        hire_sync,
        HireSyncData,
        ()
    );
    handler!(
        /// The owner sent a message.
        on_message,
        message,
        MessageCreatedData,
        Turn
    );
    handler!(
        /// The owner pressed a button on one of the bot's cards.
        on_card_action,
        card_action,
        CardActionData,
        Turn
    );
    handler!(
        /// An action was decided, or Kolta executed it. Return the events rather than stream them: a failure is then retried.
        on_action_resolved,
        action_resolved,
        ActionResolvedData,
        Turn
    );
    handler!(
        /// A scheduled run is due. An empty `Vec` closes it at once as "nothing new"; `()` says a report follows later.
        on_schedule_due,
        schedule_due,
        ScheduleDueData,
        Turn
    );
    handler!(
        /// Kolta opened a data view. None: the bot does not serve it (404).
        on_view_query,
        view_query,
        ViewQueryData,
        Option<ViewQueryAnswer>
    );
    handler!(
        /// The owner pressed a row action. None: the bot does not serve the view (404).
        on_view_action,
        view_action,
        ViewActionData,
        Option<ViewActionAnswer>
    );

    /// Kolta's keys, instead of `<url>/.well-known/jwks.json`: for tests.
    pub fn jwks(mut self, jwks: Jwks) -> Self {
        self.jwks = Some(jwks);
        self
    }

    pub fn http(mut self, http: reqwest::Client) -> Self {
        self.http = Some(http);
        self
    }

    pub fn seen_store(mut self, store: impl SeenStore + 'static) -> Self {
        self.seen = Arc::new(store);
        self
    }

    pub fn hire_seq_store(mut self, store: impl HireSeqStore + 'static) -> Self {
        self.hire_seq = Arc::new(store);
        self
    }

    /// Hears of a handler that failed and a store or JWKS failure, with the event's id when there is one.
    /// Logged with `tracing` by default.
    pub fn on_error(mut self, on_error: impl Fn(&BoxError, Option<&str>) + Send + Sync + 'static) -> Self {
        self.on_error = Arc::new(on_error);
        self
    }

    pub fn build(self) -> Result<Bot, ClientError> {
        let client = match self.http {
            Some(http) => KoltaClient::with_http(self.bot_id, &self.key, &self.url, http)?,
            None => KoltaClient::new(self.bot_id, &self.key, &self.url)?,
        };
        Ok(Bot(Arc::new(Inner {
            target: bot_target(client.bot_id()),
            keys: KoltaKeys::new(client.clone(), self.jwks),
            client,
            seen: self.seen,
            hire_seq: self.hire_seq,
            on_error: self.on_error,
            handlers: self.handlers,
            runs: Mutex::default(),
            syncs: Mutex::default(),
        })))
    }
}

struct KoltaKeys {
    client: KoltaClient,
    fixed: bool,
    keys: RwLock<HashMap<String, PublicJwk>>,
    /// The last fetch and whether it worked. Locked while fetching, so events that need a key share one fetch.
    last: tokio::sync::Mutex<Option<(Instant, bool)>>,
}

impl KoltaKeys {
    fn new(client: KoltaClient, jwks: Option<Jwks>) -> Self {
        let fixed = jwks.is_some();
        let keys = RwLock::new(jwks.map(by_kid).unwrap_or_default());
        Self { client, fixed, keys, last: tokio::sync::Mutex::new(None) }
    }

    fn known(&self, kid: &str) -> Option<PublicJwk> {
        self.keys.read().unwrap().get(kid).cloned()
    }

    async fn find(&self, kid: &str) -> Result<Option<PublicJwk>, BoxError> {
        if let Some(key) = self.known(kid) {
            return Ok(Some(key));
        }
        if self.fixed {
            return Ok(None);
        }
        let mut last = self.last.lock().await;
        if let Some(key) = self.known(kid) {
            return Ok(Some(key));
        }
        if let Some((at, worked)) = *last
            && at.elapsed() < if worked { JWKS_REFETCH } else { JWKS_RETRY }
        {
            // Kolta could not be asked: a 503 lets it retry, where unknown_key would lose the event.
            return if worked { Ok(None) } else { Err("Kolta's JWKS could not be read a moment ago".into()) };
        }
        let fetched = tokio::time::timeout(JWKS_TIMEOUT, self.fetch()).await.unwrap_or_else(|_| Err("no answer in 5 s".into()));
        *last = Some((Instant::now(), fetched.is_ok()));
        let jwks = fetched.map_err(|error| format!("Kolta's JWKS could not be read: {error}"))?;
        *self.keys.write().unwrap() = by_kid(jwks);
        Ok(self.known(kid))
    }

    async fn fetch(&self) -> Result<Jwks, BoxError> {
        let url = format!("{}/.well-known/jwks.json", self.client.base());
        let response = self.client.http().get(url).send().await?.error_for_status()?;
        Ok(serde_json::from_slice(&response.bytes().await?)?)
    }
}

fn by_kid(jwks: Jwks) -> HashMap<String, PublicJwk> {
    jwks.keys.into_iter().map(|key| (key.kid.clone(), key)).collect()
}

#[derive(Debug, Clone)]
enum Outcome {
    Running,
    Answered(RecordedAnswer),
    /// The handler failed, or its stream was cut: the next attempt does the work.
    Nothing,
}

#[derive(Debug, Clone)]
struct Run {
    attempt: u64,
    outcome: watch::Receiver<Outcome>,
}

struct Inner {
    target: String,
    client: KoltaClient,
    keys: KoltaKeys,
    seen: Arc<dyn SeenStore>,
    hire_seq: Arc<dyn HireSeqStore>,
    on_error: OnError,
    handlers: Handlers,
    runs: Mutex<HashMap<String, Run>>,
    syncs: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl Inner {
    fn report(&self, error: &BoxError, event_id: Option<&str>) {
        (self.on_error)(error, event_id);
    }

    async fn keep(&self, event_id: &str, record: SeenRecord) {
        if let Err(error) = self.seen.set(event_id, record).await {
            self.report(&error, Some(event_id));
        }
    }
}

/// One run of a handler. Dropped before `finish`, it leaves nothing: the handler panicked, or its stream was cut.
struct RunGuard {
    bot: Arc<Inner>,
    event_id: String,
    outcome: watch::Sender<Outcome>,
}

impl RunGuard {
    /// A redelivery may have raised the run's attempt while it ran.
    fn attempt(&self) -> u64 {
        self.bot.runs.lock().unwrap().get(&self.event_id).map_or(1, |run| run.attempt)
    }

    async fn finish(self, answer: RecordedAnswer) {
        let record = SeenRecord { attempt: self.attempt(), answer: Some(answer.clone()) };
        self.bot.keep(&self.event_id, record).await;
        self.bot.runs.lock().unwrap().remove(&self.event_id);
        self.outcome.send_replace(Outcome::Answered(answer));
    }
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        // After finish, the map may already hold a newer run of the same id.
        if matches!(*self.outcome.borrow(), Outcome::Running) {
            self.bot.runs.lock().unwrap().remove(&self.event_id);
            self.outcome.send_replace(Outcome::Nothing);
        }
    }
}

enum Reply {
    Json(RecordedAnswer),
    Status(StatusError),
    Stream(StreamState),
}

fn failure(status: StatusCode, error: &str, message: Option<&str>) -> RecordedAnswer {
    let body = match message {
        Some(message) => json!({ "error": error, "message": message }),
        None => json!({ "error": error }),
    };
    RecordedAnswer { status, body: Some(body.to_string().into()) }
}

fn bad_event(message: &str) -> RecordedAnswer {
    failure(StatusCode::BAD_REQUEST, "bad_event", Some(message))
}

fn no_content() -> RecordedAnswer {
    RecordedAnswer { status: StatusCode::NO_CONTENT, body: None }
}

fn ok(value: &impl serde::Serialize) -> Result<RecordedAnswer, BoxError> {
    Ok(RecordedAnswer { status: StatusCode::OK, body: Some(serde_json::to_vec(value)?.into()) })
}

fn respond(answer: RecordedAnswer) -> Response<BotBody> {
    let Some(body) = answer.body else {
        let mut response = Response::new(empty());
        *response.status_mut() = answer.status;
        return response;
    };
    let mut response = Response::new(Full::new(body).map_err(|never| match never {}).boxed_unsync());
    *response.status_mut() = answer.status;
    response.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
}

#[derive(Deserialize)]
struct Envelope {
    protocol: String,
    id: String,
    #[serde(rename = "type")]
    kind: String,
    time: String,
    attempt: u64,
    deadline_ms: u64,
    bot: BotVersion,
    hire: Option<Hire>,
    token: Option<HireToken>,
    data: Value,
}

const KINDS: [&str; 8] =
    ["hire.sync", "message.created", "card.action", "action.resolved", "schedule.due", "view.query", "view.action", "ping"];

/// The bot. Cheap to clone. Serve it with [`serve`](crate::serve), or hand requests to [`handle`](Self::handle).
#[derive(Clone)]
pub struct Bot(Arc<Inner>);

impl fmt::Debug for Bot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Bot").field("client", &self.0.client).finish_non_exhaustive()
    }
}

impl Bot {
    /// `key` is the bot's private JWK (`kolta-bot keygen`), `kolta_url` Kolta's base URL.
    pub fn builder(bot_id: impl Into<String>, key: PrivateJwk, kolta_url: impl Into<String>) -> BotBuilder {
        BotBuilder {
            bot_id: bot_id.into(),
            key,
            url: kolta_url.into(),
            http: None,
            jwks: None,
            seen: Arc::new(MemorySeenStore::default()),
            hire_seq: Arc::new(MemoryHireSeqStore::default()),
            on_error: Arc::new(|error, event_id| tracing::error!(%error, event_id, "kolta bot")),
            handlers: Handlers::default(),
        }
    }

    /// The Bot API, for work outside a handler.
    pub fn kolta(&self) -> &KoltaClient {
        &self.0.client
    }

    /// Answers one request from Kolta, on a Tokio runtime. Dropping the future tells the handler that Kolta went away;
    /// the handler itself runs on, and a redelivery gets its answer. In axum:
    /// `any(move |request: Request| async move { bot.handle(request).await })`.
    pub async fn handle<B>(&self, request: Request<B>) -> Response<BotBody>
    where
        B: http_body::Body + Send,
        B::Data: Send,
        B::Error: Into<BoxError>,
    {
        if request.method() != Method::POST {
            let mut response = respond(failure(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed", None));
            response.headers_mut().insert(ALLOW, HeaderValue::from_static("POST"));
            return response;
        }
        let (parts, body) = request.into_parts();
        let mut bytes = BytesMut::new();
        let mut body = std::pin::pin!(Limited::new(body, MAX_BODY_BYTES));
        while let Some(frame) = body.frame().await {
            match frame {
                Ok(frame) => {
                    if let Ok(data) = frame.into_data() {
                        bytes::BufMut::put(&mut bytes, data);
                    }
                }
                Err(error) if error.is::<http_body_util::LengthLimitError>() => {
                    let message = format!("the limit is {MAX_BODY_BYTES} bytes");
                    return respond(failure(StatusCode::PAYLOAD_TOO_LARGE, "too_large", Some(&message)));
                }
                Err(_) => return respond(bad_event("the body did not arrive whole")),
            }
        }

        let stopped = CancellationToken::new();
        let gone = stopped.clone().drop_guard();
        let bot = self.clone();
        // Its own task: a server that drops this future when the client goes away must not stop a handler half way.
        let work = tokio::spawn(async move { bot.answer(parts.headers, bytes.freeze(), stopped).await });
        let reply = work.await;
        gone.disarm();
        match reply {
            Ok(Reply::Json(answer)) => respond(answer),
            Ok(Reply::Status(StatusError { status, code, message, retry_after })) => {
                let mut response = respond(failure(status, &code, message.as_deref()));
                if let Some(wait) = retry_after {
                    response.headers_mut().insert(RETRY_AFTER, wait.as_secs().into());
                }
                response
            }
            Ok(Reply::Stream(state)) => {
                let frames = stream::unfold(Some(state), |state| async { state?.next().await });
                let mut response = Response::new(StreamBody::new(frames.map(|item| item.map(Frame::data))).boxed_unsync());
                let headers = response.headers_mut();
                headers.insert(CONTENT_TYPE, HeaderValue::from_static("text/event-stream"));
                headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
                // nginx would otherwise buffer the stream.
                headers.insert(HeaderName::from_static("x-accel-buffering"), HeaderValue::from_static("no"));
                response
            }
            Err(panicked) => {
                self.0.report(&format!("a handler panicked: {panicked}").into(), None);
                respond(failure(StatusCode::INTERNAL_SERVER_ERROR, "internal", None))
            }
        }
    }

    async fn answer(self, headers: http::HeaderMap, body: Bytes, stopped: CancellationToken) -> Reply {
        let bot = &self.0;
        let refused = |refused: Refused| Reply::Json(failure(StatusCode::UNAUTHORIZED, refused.error.code(), None));
        // Section 4, in its order: key, signature, timestamp, digest.
        let signed = match SignedRequest::read(&headers, &bot.target) {
            Ok(signed) => signed,
            Err(error) => return refused(error),
        };
        let key = match bot.keys.find(signed.kid()).await {
            Ok(Some(key)) => key,
            Ok(None) => return refused(Refused { error: VerifyError::UnknownKey, detail: None }),
            Err(error) => {
                bot.report(&error, None);
                return Reply::Json(failure(StatusCode::SERVICE_UNAVAILABLE, "unavailable", None));
            }
        };
        let verified = match signed.verify(&key, &body, unix_now()) {
            Ok(verified) => verified,
            Err(error) => return refused(error),
        };
        let Ok(raw) = serde_json::from_slice::<Value>(&body) else {
            return Reply::Json(bad_event("the body is not JSON"));
        };
        if raw["id"] != verified.request_id.as_str() {
            return Reply::Json(bad_event("Kolta-Request-Id is not the event id"));
        }
        let Some(attempt) = raw["attempt"].as_u64().filter(|a| *a >= 1) else {
            return Reply::Json(bad_event("/attempt must be an integer >= 1"));
        };
        self.deliver(verified.request_id, attempt, raw, stopped).await
    }

    /// Sections 4 and 5.3: a redelivery has the same id and a higher attempt; the same attempt again is a replay.
    async fn deliver(&self, event_id: String, attempt: u64, raw: Value, stopped: CancellationToken) -> Reply {
        let bot = &self.0;
        // A run may end while a slow store still reads the record from before it: its outcome counts, not that record.
        let mut before = bot.runs.lock().unwrap().get(&event_id).cloned();
        let prior = match bot.seen.get(&event_id).await {
            Ok(prior) => prior,
            Err(error) => {
                bot.report(&error, Some(&event_id));
                return Reply::Json(failure(StatusCode::SERVICE_UNAVAILABLE, "unavailable", None));
            }
        };
        let mut checked = false;
        let outcome = loop {
            // Checked and registered under one lock, so two copies of one request cannot both pass.
            let mut waiting = {
                let mut runs = bot.runs.lock().unwrap();
                let run = runs.get_mut(&event_id);
                if !checked {
                    let known = prior.as_ref().map_or(0, |p| p.attempt).max(run.as_deref().or(before.as_ref()).map_or(0, |r| r.attempt));
                    if attempt <= known {
                        return Reply::Json(failure(StatusCode::UNAUTHORIZED, "replayed", None));
                    }
                    checked = true;
                }
                match (run, before.take()) {
                    (None, Some(ended)) => ended.outcome,
                    (Some(run), _) => {
                        run.attempt = run.attempt.max(attempt);
                        run.outcome.clone()
                    }
                    (None, None) if prior.as_ref().is_some_and(|p| p.answer.is_some()) => break None,
                    (None, None) => {
                        let (sender, receiver) = watch::channel(Outcome::Running);
                        runs.insert(event_id.clone(), Run { attempt, outcome: receiver });
                        break Some(sender);
                    }
                }
            };
            // That run failed or lost its connection when there is no answer: this attempt does the work.
            if let Ok(outcome) = waiting.wait_for(|o| !matches!(o, Outcome::Running)).await
                && let Outcome::Answered(answer) = &*outcome
            {
                return Reply::Json(answer.clone());
            }
        };
        let Some(outcome) = outcome else {
            let answer = prior.and_then(|p| p.answer).expect("checked above");
            bot.keep(&event_id, SeenRecord { attempt, answer: Some(answer.clone()) }).await;
            return Reply::Json(answer);
        };

        let run = RunGuard { bot: bot.clone(), event_id: event_id.clone(), outcome };
        match self.run(&event_id, attempt, raw, &stopped).await {
            Ok(Done::Answer(answer)) => {
                // Kept once the handler returned, even if the connection was cut meanwhile: the work is done.
                run.finish(answer.clone()).await;
                Reply::Json(answer)
            }
            Ok(Done::Stream(Producer { work, events })) => {
                Reply::Stream(StreamState { work: Some(work), events, sent: Vec::new(), failed: None, run, _stopped: stopped.drop_guard() })
            }
            Err(error) => {
                drop(run);
                match error.downcast::<StatusError>() {
                    Ok(status) => Reply::Status(*status),
                    Err(error) => {
                        // A handler that fails after Stop is only noticing it.
                        if !stopped.is_cancelled() {
                            bot.report(&error, Some(&event_id));
                        }
                        Reply::Json(failure(StatusCode::INTERNAL_SERVER_ERROR, "internal", None))
                    }
                }
            }
        }
    }

    async fn run(&self, event_id: &str, attempt: u64, raw: Value, stopped: &CancellationToken) -> Result<Done, BoxError> {
        let bot = &self.0;
        bot.seen.set(event_id, SeenRecord { attempt, answer: None }).await?;
        // Section 10: an event type this version does not know is answered 204.
        if raw["type"].as_str().is_some_and(|kind| !KINDS.contains(&kind)) {
            return Ok(Done::Answer(no_content()));
        }
        match serde_json::from_value::<Envelope>(raw) {
            Ok(event) if event.protocol != PROTOCOL => Ok(Done::Answer(bad_event("/protocol must be kolta.bot/v1"))),
            Ok(event) => self.dispatch(event, stopped).await,
            Err(error) => Ok(Done::Answer(bad_event(&error.to_string()))),
        }
    }

    async fn dispatch(&self, event: Envelope, stopped: &CancellationToken) -> Result<Done, BoxError> {
        let bot = &self.0;
        let handlers = &bot.handlers;
        if event.kind == "ping" {
            return Ok(Done::Answer(no_content()));
        }
        let (Some(hire), Some(token)) = (event.hire, event.token) else {
            return Ok(Done::Answer(bad_event("hire and token are required")));
        };
        let context = Context {
            event_id: event.id,
            attempt: event.attempt,
            time: event.time,
            deadline: Duration::from_millis(event.deadline_ms),
            bot: event.bot,
            kolta: bot.client.for_hire(&hire.id),
            hire,
            data: (),
            token,
            stopped: stopped.clone(),
        };
        let data = event.data;
        match event.kind.as_str() {
            "hire.sync" => self.sync(context, data).await,
            "message.created" => self.turn(context, data, handlers.message.as_ref()).await,
            "card.action" => self.turn(context, data, handlers.card_action.as_ref()).await,
            "action.resolved" => self.turn(context, data, handlers.action_resolved.as_ref()).await,
            "schedule.due" => self.turn(context, data, handlers.schedule_due.as_ref()).await,
            "view.query" => self.view(context, data, handlers.view_query.as_ref()).await,
            _ => self.view(context, data, handlers.view_action.as_ref()).await,
        }
    }

    /// Section 5.3: every event carries the whole hire, so any of them shows the hire's seq.
    async fn advance(&self, hire: &Hire) -> Result<bool, BoxError> {
        self.0.hire_seq.advance(&hire.id, hire.seq).await
    }

    /// Only the newest state matters: a lower seq is answered 204 and dropped.
    async fn sync(&self, context: Context, data: Value) -> Result<Done, BoxError> {
        let context = match context.with(data) {
            Ok(context) => context,
            Err(bad) => return Ok(bad),
        };
        let fresh = self.advance(&context.hire).await?;
        let Some(handler) = self.0.handlers.hire_sync.as_ref().filter(|_| fresh) else {
            return Ok(Done::Answer(no_content()));
        };
        let turn = SyncTurn::new(&self.0, &context.hire.id);
        let _held = turn.lock.lock().await;
        // A newer hire.sync may have arrived while this one waited for its turn.
        if self.advance(&context.hire).await? {
            handler(context).await?;
        }
        Ok(Done::Answer(no_content()))
    }

    async fn turn<D: DeserializeOwned>(&self, context: Context, data: Value, handler: Option<&Handler<D, Turn>>) -> Result<Done, BoxError> {
        let context = match context.with(data) {
            Ok(context) => context,
            Err(bad) => return Ok(bad),
        };
        self.advance(&context.hire).await?;
        let Some(handler) = handler else { return Ok(Done::Answer(no_content())) };
        Ok(match handler(context).await?.0 {
            Answer::Nothing => Done::Answer(no_content()),
            Answer::Events(events) => Done::Answer(ok(&EventBatch { events })?),
            Answer::Stream(producer) => Done::Stream(producer),
        })
    }

    async fn view<D: DeserializeOwned, A: serde::Serialize>(
        &self,
        context: Context,
        data: Value,
        handler: Option<&Handler<D, Option<A>>>,
    ) -> Result<Done, BoxError> {
        let context = match context.with(data) {
            Ok(context) => context,
            Err(bad) => return Ok(bad),
        };
        self.advance(&context.hire).await?;
        let answer = match handler {
            Some(handler) => handler(context).await?,
            None => {
                self.0.report(&"Kolta asked for a view, but the bot has no handler: answered 404".into(), Some(&context.event_id));
                None
            }
        };
        Ok(Done::Answer(match answer {
            Some(answer) => ok(&answer)?,
            None => failure(StatusCode::NOT_FOUND, "unknown_view", None),
        }))
    }
}

type Context = EventContext<()>;

impl Context {
    fn with<D: DeserializeOwned>(self, data: Value) -> Result<EventContext<D>, Done> {
        let Self { event_id, attempt, time, deadline, bot, hire, data: (), token, kolta, stopped } = self;
        match serde_json::from_value(data) {
            Ok(data) => Ok(EventContext { event_id, attempt, time, deadline, bot, hire, data, token, kolta, stopped }),
            Err(error) => Err(Done::Answer(bad_event(&format!("/data: {error}")))),
        }
    }
}

enum Done {
    Answer(RecordedAnswer),
    Stream(Producer),
}

/// A hire.sync's place in its hire's queue. The queue goes away with the last one.
struct SyncTurn<'a> {
    bot: &'a Inner,
    hire_id: String,
    lock: Arc<tokio::sync::Mutex<()>>,
}

impl<'a> SyncTurn<'a> {
    fn new(bot: &'a Inner, hire_id: &str) -> Self {
        let lock = bot.syncs.lock().unwrap().entry(hire_id.to_owned()).or_default().clone();
        Self { bot, hire_id: hire_id.to_owned(), lock }
    }
}

impl Drop for SyncTurn<'_> {
    fn drop(&mut self) {
        let mut syncs = self.bot.syncs.lock().unwrap();
        // This one's and the map's.
        if Arc::strong_count(&self.lock) == 2 {
            syncs.remove(&self.hire_id);
        }
    }
}

/// A stream being sent. The connection polls it, and drops it when Kolta goes away, and the handler's work with it.
struct StreamState {
    /// None once it ended well.
    work: Option<BoxFuture<'static, Result<(), BoxError>>>,
    events: mpsc::Receiver<BotEvent>,
    sent: Vec<BotEvent>,
    failed: Option<BoxError>,
    run: RunGuard,
    _stopped: tokio_util::sync::DropGuard,
}

type Step = (Result<Bytes, BoxError>, Option<StreamState>);

impl StreamState {
    async fn next(mut self) -> Option<Step> {
        let keepalive = tokio::time::sleep(KEEPALIVE);
        tokio::pin!(keepalive);
        // Over when the work ended and every Out is gone, in either order.
        let mut open = true;
        while open || self.work.is_some() {
            tokio::select! {
                biased;
                event = self.events.recv(), if open => {
                    let Some(event) = event else {
                        open = false;
                        continue;
                    };
                    let line = match serde_json::to_string(&event) {
                        Ok(json) => format!("data: {json}\n\n"),
                        Err(error) => return Some(self.cut(error.into())),
                    };
                    self.sent.push(event);
                    return Some((Ok(line.into()), Some(self)));
                }
                ended = async { self.work.as_mut().expect("the branch is guarded").await }, if self.work.is_some() => {
                    self.work = None;
                    if let Err(error) = ended {
                        // What it sent before still goes out.
                        self.events.close();
                        self.failed = Some(error);
                    }
                }
                () = &mut keepalive => return Some((Ok(Bytes::from_static(b": keepalive\n\n")), Some(self))),
            }
        }
        if let Some(error) = self.failed.take() {
            return Some(self.cut(error));
        }
        // Kept only when whole.
        match ok(&EventBatch { events: std::mem::take(&mut self.sent) }) {
            Ok(answer) => self.run.finish(answer).await,
            Err(error) => return Some(self.cut(error)),
        }
        None
    }

    /// Without a last chunk Kolta sees a cut stream and marks the turn broken (section 6.1).
    fn cut(self, error: BoxError) -> Step {
        self.run.bot.report(&error, Some(&self.run.event_id));
        (Err("the stream was cut".into()), None)
    }
}
