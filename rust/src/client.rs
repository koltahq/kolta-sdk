//! The Bot API (protocol section 6) as a bot calls it: every request signed with the bot's key.

use std::fmt;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use bytes::Bytes;
use http::header::{CONTENT_TYPE, RETRY_AFTER};
use http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::Serialize;
use serde::de::DeserializeOwned;
use uuid::Uuid;

use crate::signature::{PrivateJwk, RequestSigner, SignError, is_bot_id, request_target, unix_now};
use crate::types::{
    ActionOutcome, ActionRequest, ActionResponse, ActionResult, ActionResultAccepted, BotEvent, ErrorBody, EventBatch, EventsAccepted,
    FileUploaded, Hire, HireList, HireStatus, HireToken, Me,
};

const MAX_ATTEMPTS: u32 = 4;
/// A longer Retry-After is the caller's to wait out, not a hidden pause inside one call.
const MAX_RETRY_AFTER: Duration = Duration::from_secs(60);
const SEGMENT: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');

fn segment(value: &str) -> String {
    utf8_percent_encode(value, SEGMENT).to_string()
}

/// Kolta answered with an error status, or with something that is not v1 (`bad_response`).
///
/// For `propose_action`, 409 is an idempotency key used with another action or other params, and 422 at `/action` an
/// action declared via a connection, which the bot calls at the MCP Gateway instead.
#[derive(Debug, Clone)]
pub struct KoltaApiError {
    pub status: StatusCode,
    /// The `error` of the body, or `http_<status>` when it had none.
    pub code: String,
    pub message: String,
    /// JSON Pointer into the request body, when Kolta gave one.
    pub at: Option<String>,
    pub retry_after: Option<Duration>,
}

#[derive(Debug)]
pub enum ClientError {
    Api(KoltaApiError),
    /// Kolta could not be reached, or the connection broke.
    Network(reqwest::Error),
    /// The request could not be made: a bad key, bot id or URL.
    Invalid(String),
}

impl fmt::Display for ClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Api(error) => f.write_str(&error.message),
            Self::Network(error) => error.fmt(f),
            Self::Invalid(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for ClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Network(error) => error.source(),
            _ => None,
        }
    }
}

impl From<SignError> for ClientError {
    fn from(error: SignError) -> Self {
        Self::Invalid(error.to_string())
    }
}

/// Equal jitter: half the step fixed, half random, so retrying bots spread out.
fn backoff(attempt: u32) -> Duration {
    let step = Duration::from_millis(250) * 2_u32.pow(attempt - 1);
    let random = f64::from(Uuid::new_v4().as_fields().0) / f64::from(u32::MAX);
    step / 2 + (step / 2).mul_f64(random)
}

fn retry_after(headers: &HeaderMap) -> Option<Duration> {
    let text = headers.get(RETRY_AFTER)?.to_str().ok()?.trim();
    match text.parse() {
        Ok(seconds) => Some(Duration::from_secs(seconds)),
        Err(_) => Some(httpdate::parse_http_date(text).ok()?.duration_since(SystemTime::now()).unwrap_or_default()),
    }
}

#[derive(Debug)]
struct Inner {
    bot_id: String,
    signer: RequestSigner,
    base: String,
    http: reqwest::Client,
}

/// Safe calls are retried, at most 4 attempts in all, on a network error, 429 and 5xx. An upload is not. Cheap to clone.
#[derive(Debug, Clone)]
pub struct KoltaClient(Arc<Inner>);

impl KoltaClient {
    /// `url` is Kolta's base URL.
    pub fn new(bot_id: impl Into<String>, key: &PrivateJwk, url: &str) -> Result<Self, ClientError> {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(60))
            // A signature is for one address.
            .redirect(reqwest::redirect::Policy::none())
            .build();
        Self::with_http(bot_id, key, url, http.map_err(ClientError::Network)?)
    }

    pub fn with_http(bot_id: impl Into<String>, key: &PrivateJwk, url: &str, http: reqwest::Client) -> Result<Self, ClientError> {
        let bot_id = bot_id.into();
        if !is_bot_id(&bot_id) {
            return Err(ClientError::Invalid(format!("{bot_id:?} is not a bot id")));
        }
        reqwest::Url::parse(url).map_err(|e| ClientError::Invalid(format!("Kolta's URL {url:?}: {e}")))?;
        let base = url.trim_end_matches('/').to_owned();
        Ok(Self(Arc::new(Inner { bot_id, signer: RequestSigner::new(key)?, base, http })))
    }

    pub fn bot_id(&self) -> &str {
        &self.0.bot_id
    }

    pub(crate) fn http(&self) -> &reqwest::Client {
        &self.0.http
    }

    pub(crate) fn base(&self) -> &str {
        &self.0.base
    }

    /// Events without an id get one, so a retried batch cannot post them twice (Kolta ignores a repeated id).
    pub async fn post_events(&self, hire_id: &str, mut events: Vec<BotEvent>) -> Result<EventsAccepted, ClientError> {
        for event in &mut events {
            event.id.get_or_insert_with(|| Uuid::new_v4().to_string());
        }
        self.post(&format!("/hires/{}/events", segment(hire_id)), &EventBatch { events }).await
    }

    /// Section 7.2.
    pub async fn propose_action(&self, hire_id: &str, action: &ActionRequest) -> Result<ActionResponse, ClientError> {
        self.post(&format!("/hires/{}/actions", segment(hire_id)), action).await
    }

    /// How a `via: "bot"` action went. Kolta records one result per action, so repeating it is safe.
    pub async fn action_result(
        &self,
        action_id: &str,
        status: ActionOutcome,
        summary: impl Into<String>,
    ) -> Result<ActionResultAccepted, ClientError> {
        self.post(&format!("/actions/{}/result", segment(action_id)), &ActionResult { status, summary: summary.into() }).await
    }

    pub async fn get_hire(&self, hire_id: &str) -> Result<Hire, ClientError> {
        self.call(Method::GET, &format!("/hires/{}", segment(hire_id)), Bytes::new(), HeaderMap::new()).await
    }

    /// One page. To read every hire, pass each answer's `next_cursor` until it is None, or use [`all_hires`](Self::all_hires).
    pub async fn list_hires(&self, status: Option<HireStatus>, cursor: Option<&str>) -> Result<HireList, ClientError> {
        let status = status.map(|s| match s {
            HireStatus::Active => "status=active".to_owned(),
            HireStatus::Paused => "status=paused".to_owned(),
            HireStatus::Ended => "status=ended".to_owned(),
        });
        let query: Vec<_> = status.into_iter().chain(cursor.map(|c| format!("cursor={}", segment(c)))).collect();
        let path = if query.is_empty() { "/hires".to_owned() } else { format!("/hires?{}", query.join("&")) };
        self.call(Method::GET, &path, Bytes::new(), HeaderMap::new()).await
    }

    /// Every hire of this bot, page after page: what a bot reads to rebuild lost state.
    pub async fn all_hires(&self, status: Option<HireStatus>) -> Result<Vec<Hire>, ClientError> {
        let mut page = self.list_hires(status, None).await?;
        let mut hires = page.hires;
        while let Some(cursor) = page.next_cursor {
            page = self.list_hires(status, Some(&cursor)).await?;
            hires.append(&mut page.hires);
        }
        Ok(hires)
    }

    /// A fresh hire token for the MCP Gateway (section 9), outside an event.
    pub async fn hire_token(&self, hire_id: &str) -> Result<HireToken, ClientError> {
        self.call(Method::POST, &format!("/hires/{}/token", segment(hire_id)), Bytes::new(), HeaderMap::new()).await
    }

    /// Not retried: a second upload would store a second file.
    pub async fn upload_file(&self, hire_id: &str, name: &str, mime: &str, body: impl Into<Bytes>) -> Result<FileUploaded, ClientError> {
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_str(mime).map_err(|_| ClientError::Invalid(format!("bad mime {mime:?}")))?);
        let name = HeaderValue::from_str(&segment(name)).expect("percent-encoded");
        headers.insert(HeaderName::from_static("kolta-file-name"), name);
        let path = format!("/hires/{}/files", segment(hire_id));
        let response = self.send(&Method::POST, &path, body.into(), headers, false).await?;
        read(response, &Method::POST, &path).await
    }

    /// The 2xx response, its body unread. Its Content-Type is the file's.
    pub async fn download_file(&self, file_id: &str) -> Result<reqwest::Response, ClientError> {
        self.send(&Method::GET, &format!("/files/{}", segment(file_id)), Bytes::new(), HeaderMap::new(), true).await
    }

    pub async fn me(&self) -> Result<Me, ClientError> {
        self.call(Method::GET, "/me", Bytes::new(), HeaderMap::new()).await
    }

    pub fn for_hire(&self, hire_id: impl Into<String>) -> HireClient {
        HireClient { client: self.clone(), hire_id: hire_id.into() }
    }

    async fn post<T: DeserializeOwned>(&self, path: &str, body: &impl Serialize) -> Result<T, ClientError> {
        let body = serde_json::to_vec(body).map_err(|e| ClientError::Invalid(e.to_string()))?;
        let headers = HeaderMap::from_iter([(CONTENT_TYPE, HeaderValue::from_static("application/json"))]);
        self.call(Method::POST, path, body.into(), headers).await
    }

    async fn call<T: DeserializeOwned>(&self, method: Method, path: &str, body: Bytes, headers: HeaderMap) -> Result<T, ClientError> {
        let response = self.send(&method, path, body, headers, true).await?;
        read(response, &method, path).await
    }

    async fn send(
        &self,
        method: &Method,
        path: &str,
        body: Bytes,
        headers: HeaderMap,
        retry: bool,
    ) -> Result<reqwest::Response, ClientError> {
        let url = format!("{}/bot/v1{path}", self.base());
        let mut attempt = 0;
        loop {
            attempt += 1;
            let last = !retry || attempt >= MAX_ATTEMPTS;
            let request = self.http().request(method.clone(), &url).headers(headers.clone()).body(body.clone()).build();
            let mut request = request.map_err(ClientError::Network)?;
            // Signed exactly as it goes on the request line. A fresh request id every attempt: Kolta refuses one it has
            // seen; event ids and idempotency keys make the retry safe.
            let sent = request.url();
            let target = request_target(method, &sent.query().map_or(sent.path().to_owned(), |q| format!("{}?{q}", sent.path())));
            let signed = self.0.signer.sign(&target, &Uuid::new_v4().to_string(), &body, Some(self.bot_id()), unix_now())?;
            request.headers_mut().extend(signed);
            let response = match self.http().execute(request).await {
                Ok(response) => response,
                Err(error) if last => return Err(ClientError::Network(error)),
                Err(_) => {
                    tokio::time::sleep(backoff(attempt)).await;
                    continue;
                }
            };
            let status = response.status();
            if status.is_success() {
                return Ok(response);
            }
            let limited = status == StatusCode::TOO_MANY_REQUESTS;
            let after = if limited { retry_after(response.headers()) } else { None };
            let wait = after.unwrap_or_else(|| backoff(attempt));
            if last || !(limited || status.is_server_error()) || wait > MAX_RETRY_AFTER {
                return Err(ClientError::Api(api_error(response, method, path, after).await));
            }
            tokio::time::sleep(wait).await;
        }
    }
}

async fn read<T: DeserializeOwned>(response: reqwest::Response, method: &Method, path: &str) -> Result<T, ClientError> {
    let status = response.status();
    let body = response.bytes().await.map_err(ClientError::Network)?;
    serde_json::from_slice(&body).map_err(|error| {
        ClientError::Api(KoltaApiError {
            status,
            code: "bad_response".into(),
            message: format!("{method} {path}: Kolta's answer does not parse: {error}"),
            at: None,
            retry_after: None,
        })
    })
}

async fn api_error(response: reqwest::Response, method: &Method, path: &str, retry_after: Option<Duration>) -> KoltaApiError {
    let status = response.status();
    // Not Kolta's JSON: a proxy's page, say. The status is all there is.
    let body = response.bytes().await.ok().and_then(|b| serde_json::from_slice::<ErrorBody>(&b).ok());
    let (code, detail, at) = match body {
        Some(ErrorBody { error, message, at }) => (error, message, at),
        None => (format!("http_{}", status.as_u16()), None, None),
    };
    let detail = detail.map(|m| format!(": {m}")).unwrap_or_default();
    let place = at.as_ref().map(|at| format!(" (at {at})")).unwrap_or_default();
    KoltaApiError { status, message: format!("{method} {path} answered {} {code}{detail}{place}", status.as_u16()), code, at, retry_after }
}

/// The Bot API calls that name a hire, bound to one.
#[derive(Debug, Clone)]
pub struct HireClient {
    client: KoltaClient,
    hire_id: String,
}

impl HireClient {
    pub fn hire_id(&self) -> &str {
        &self.hire_id
    }

    pub async fn post_events(&self, events: Vec<BotEvent>) -> Result<EventsAccepted, ClientError> {
        self.client.post_events(&self.hire_id, events).await
    }

    pub async fn propose_action(&self, action: &ActionRequest) -> Result<ActionResponse, ClientError> {
        self.client.propose_action(&self.hire_id, action).await
    }

    pub async fn action_result(
        &self,
        action_id: &str,
        status: ActionOutcome,
        summary: impl Into<String>,
    ) -> Result<ActionResultAccepted, ClientError> {
        self.client.action_result(action_id, status, summary).await
    }

    pub async fn get_hire(&self) -> Result<Hire, ClientError> {
        self.client.get_hire(&self.hire_id).await
    }

    pub async fn hire_token(&self) -> Result<HireToken, ClientError> {
        self.client.hire_token(&self.hire_id).await
    }

    pub async fn upload_file(&self, name: &str, mime: &str, body: impl Into<Bytes>) -> Result<FileUploaded, ClientError> {
        self.client.upload_file(&self.hire_id, name, mime, body).await
    }

    pub async fn download_file(&self, file_id: &str) -> Result<reqwest::Response, ClientError> {
        self.client.download_file(file_id).await
    }
}
