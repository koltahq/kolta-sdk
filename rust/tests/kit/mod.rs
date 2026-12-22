//! A Kolta for tests: it signs events with its own key, and serves the Bot API over a real socket.
#![allow(dead_code)]

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use http::{HeaderMap, Method, Request, Response};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use kolta_sdk::types::Jwks;
use kolta_sdk::{Bot, BotBody, BotBuilder, PrivateJwk, RequestSigner, SignedRequest, bot_target, request_target};
use serde_json::{Value, json};
use tokio::net::TcpListener;

pub const BOT_ID: &str = "cally";
pub const HIRE_ID: &str = "hire_01JDZK4R7W2M5Q8T3V6X9B1C4E";

pub fn contract(path: &str) -> Value {
    let path = format!("{}/../typescript/contract/{path}", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs()
}

pub fn new_event_id() -> String {
    format!("evt_{}", uuid::Uuid::new_v4().simple())
}

pub type Errors = Arc<Mutex<Vec<String>>>;

pub struct Kolta {
    pub key: PrivateJwk,
    pub bot_key: PrivateJwk,
    pub signer: RequestSigner,
    pub errors: Errors,
    events: Value,
}

impl Kolta {
    pub fn new() -> Self {
        let key = PrivateJwk::generate();
        let signer = RequestSigner::new(&key).unwrap();
        Self { signer, key, bot_key: PrivateJwk::generate(), errors: Errors::default(), events: contract("fixtures/events.json") }
    }

    pub fn jwks(&self) -> Jwks {
        Jwks { keys: vec![self.key.public.clone()] }
    }

    /// A bot at `url` that reads Kolta's keys there.
    pub fn bot_at(&self, url: &str) -> BotBuilder {
        let errors = self.errors.clone();
        Bot::builder(BOT_ID, self.bot_key.clone(), url).on_error(move |error, _| errors.lock().unwrap().push(error.to_string()))
    }

    pub fn bot(&self) -> BotBuilder {
        self.bot_at("http://127.0.0.1:1").jwks(self.jwks())
    }

    pub fn body(&self, kind: &str, id: &str, attempt: u64) -> Value {
        let mut event = self.events.get(kind).unwrap_or(&self.events["message.created"]).clone();
        event["type"] = kind.into();
        event["id"] = id.into();
        event["attempt"] = attempt.into();
        event
    }

    pub fn request(&self, event: &Value) -> Request<Full<Bytes>> {
        let body = event.to_string();
        let id = event["id"].as_str().unwrap_or("evt_1");
        signed(self.signer.sign(&bot_target(BOT_ID), id, body.as_bytes(), None, now()).unwrap(), body)
    }

    pub fn event(&self, kind: &str, id: &str, attempt: u64) -> Request<Full<Bytes>> {
        self.request(&self.body(kind, id, attempt))
    }
}

pub fn signed(headers: HeaderMap, body: impl Into<Bytes>) -> Request<Full<Bytes>> {
    let mut request = Request::post("/").body(Full::new(body.into())).unwrap();
    *request.headers_mut() = headers;
    request
}

pub struct Got {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: String,
    /// Whether the body ended well.
    pub complete: bool,
}

impl Got {
    pub fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap()
    }

    pub fn streamed(&self) -> Vec<Value> {
        self.body.split("\n\n").filter_map(|l| l.strip_prefix("data: ")).map(|l| serde_json::from_str(l).unwrap()).collect()
    }
}

pub async fn read(response: Response<BotBody>) -> Got {
    let (parts, mut body) = response.into_parts();
    let (mut text, mut complete) = (String::new(), true);
    while let Some(frame) = body.frame().await {
        match frame {
            Ok(frame) => text.push_str(std::str::from_utf8(&frame.into_data().unwrap()).unwrap()),
            Err(_) => complete = false,
        }
    }
    Got { status: parts.status.as_u16(), headers: parts.headers, body: text, complete }
}

pub struct Call {
    pub method: Method,
    /// Path and query as sent.
    pub path: String,
    pub headers: HeaderMap,
    pub body: Bytes,
    /// Whether the signature is the bot's.
    pub signed: bool,
}

#[derive(Default)]
pub struct Served {
    pub calls: Mutex<Vec<Call>>,
    /// Statuses to answer first, before routing. 0 drops the connection.
    pub queued: Mutex<VecDeque<(u16, Option<&'static str>, String)>>,
}

impl Served {
    pub fn queue(&self, status: u16, retry_after: Option<&'static str>, body: impl Into<String>) {
        self.queued.lock().unwrap().push_back((status, retry_after, body.into()));
    }

    pub fn count(&self, path: &str) -> usize {
        self.calls.lock().unwrap().iter().filter(|c| c.path == path).count()
    }
}

/// Serves the Bot API and the JWKS; answers its URL.
pub async fn serve_kolta(kolta: &Kolta) -> (String, Arc<Served>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let served = Arc::new(Served::default());
    let (out, bot_key, jwks) = (served.clone(), kolta.bot_key.public.clone(), json!(kolta.jwks()));
    let api = contract("fixtures/bot-api.json");
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let (served, bot_key, jwks, api) = (served.clone(), bot_key.clone(), jwks.clone(), api.clone());
            tokio::spawn(async move {
                let service = service_fn(|request: Request<Incoming>| {
                    let (served, bot_key, jwks, api) = (served.clone(), bot_key.clone(), jwks.clone(), api.clone());
                    async move {
                        let (parts, body) = request.into_parts();
                        let body = body.collect().await.unwrap().to_bytes();
                        let path = parts.uri.path_and_query().unwrap().to_string();
                        let target = request_target(&parts.method, &path);
                        let signed = SignedRequest::read(&parts.headers, &target)
                            .and_then(|s| s.verify(&bot_key, &body, now()))
                            .is_ok_and(|v| v.bot_id.as_deref() == Some(BOT_ID));
                        served.calls.lock().unwrap().push(Call {
                            method: parts.method,
                            path: path.clone(),
                            headers: parts.headers,
                            body: body.clone(),
                            signed,
                        });
                        if let Some((status, retry_after, body)) = served.queued.lock().unwrap().pop_front() {
                            if status == 0 {
                                return Err("dropped");
                            }
                            let mut response = Response::builder().status(status);
                            if let Some(after) = retry_after {
                                response = response.header("Retry-After", after);
                            }
                            return Ok(response.body(Full::new(Bytes::from(body))).unwrap());
                        }
                        let answer = match path.strip_prefix("/base").unwrap_or(&path) {
                            "/.well-known/jwks.json" => jwks,
                            "/bot/v1/me" => api["me"].clone(),
                            p if p.ends_with("/events") => json!({ "accepted": 2 }),
                            p if p.ends_with("/actions") => api["actionResponseAsk"].clone(),
                            p if p.ends_with("/result") => json!({ "ok": true }),
                            p if p.ends_with("/token") => api["hireToken"].clone(),
                            p if p.ends_with("/files") => api["fileUploaded"].clone(),
                            p if p.starts_with("/bot/v1/hires?") || p == "/bot/v1/hires" => {
                                let next = if p.contains("cursor=next") { Value::Null } else { "next".into() };
                                json!({ "hires": [api["hire"]], "next_cursor": next })
                            }
                            _ => api["hire"].clone(),
                        };
                        Ok::<_, &'static str>(Response::new(Full::from(answer.to_string())))
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(stream), service).await;
            });
        }
    });
    (url, out)
}

/// A client that ignores the machine's proxy.
pub fn http() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}
