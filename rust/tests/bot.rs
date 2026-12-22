mod kit;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use futures_util::future::BoxFuture;
use http_body_util::{BodyExt, Full};
use kit::{BOT_ID, Kolta, http, new_event_id, now, read, serve_kolta, signed};
use kolta_sdk::types::{ViewActionAnswer, ViewQueryAnswer};
use kolta_sdk::{
    Bot, BoxError, MemorySeenStore, PrivateJwk, RequestSigner, SeenRecord, SeenStore, StatusError, Turn, bot_target, delta, done, say,
    serve,
};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;

// ---------- the signature checks of section 4 ----------

#[tokio::test]
async fn signature_checks() {
    let kolta = Kolta::new();
    let bot = kolta.bot().build().unwrap();
    let ping = kolta.body("ping", "evt_1", 1).to_string();
    let sign = |signer: &RequestSigner, target: &str, at: u64| signer.sign(target, "evt_1", ping.as_bytes(), None, at).unwrap();
    let cally = bot_target(BOT_ID);

    let stranger = PrivateJwk::generate();
    let mut impostor = PrivateJwk::generate();
    impostor.public.kid = kolta.key.public.kid.clone();
    let (stranger, impostor) = (RequestSigner::new(&stranger).unwrap(), RequestSigner::new(&impostor).unwrap());
    let good = sign(&kolta.signer, &cally, now());
    for (request, error) in [
        (signed(sign(&impostor, &cally, now()), ping.clone()), "bad_signature"),
        (signed(good.clone(), format!("{ping} ")), "bad_signature"),
        (signed(sign(&kolta.signer, "bot:other", now()), ping.clone()), "bad_signature"),
        (signed(http::HeaderMap::new(), ping.clone()), "bad_signature"),
        (signed(sign(&kolta.signer, &cally, now() - 400), ping.clone()), "stale"),
        (signed(sign(&stranger, &cally, now()), ping.clone()), "unknown_key"),
    ] {
        let got = read(bot.handle(request).await).await;
        assert_eq!((got.status, got.json()), (401, json!({ "error": error })));
    }
    assert_eq!(bot.handle(signed(good.clone(), ping.clone())).await.status(), 204);
    let replay = read(bot.handle(signed(good, ping.clone())).await).await;
    assert_eq!((replay.status, replay.json()), (401, json!({ "error": "replayed" })));
}

#[tokio::test]
async fn method_size_and_body() {
    let kolta = Kolta::new();
    let bot = kolta.bot().build().unwrap();
    let get = bot.handle(http::Request::get("/").body(Full::<Bytes>::default()).unwrap()).await;
    assert_eq!((get.status().as_u16(), get.headers()["allow"].to_str().unwrap()), (405, "POST"));
    assert_eq!(bot.handle(signed(http::HeaderMap::new(), vec![b'x'; 1024 * 1024 + 1])).await.status(), 413);
    let deep = "[".repeat(200_000);
    for body in
        ["not json", "[]", r#"{"id":"other","attempt":1}"#, r#"{"id":"evt_1","attempt":0}"#, r#"{"id":"evt_1","attempt":1.5}"#, &deep]
    {
        let headers = kolta.signer.sign(&bot_target(BOT_ID), "evt_1", body.as_bytes(), None, now()).unwrap();
        let got = read(bot.handle(signed(headers, body.to_owned())).await).await;
        assert_eq!((got.status, &got.json()["error"]), (400, &json!("bad_event")));
    }
}

// ---------- answers (section 5.2) ----------

#[tokio::test]
async fn json_answers() {
    let kolta = Kolta::new();
    let bot = kolta
        .bot()
        .on_message(|ctx| async move { Ok(say(ctx.data.message.text)) })
        .on_schedule_due(|_| async { Ok(vec![]) })
        .on_card_action(|_| async { Ok(()) })
        .build()
        .unwrap();
    let send = |request| async { read(bot.handle(request).await).await };
    let message = send(kolta.event("message.created", &new_event_id(), 1)).await;
    assert_eq!((message.status, &message.json()["events"][0]["type"]), (200, &json!("message.complete")));
    assert_eq!(message.headers["content-type"], "application/json");
    assert_eq!(send(kolta.event("schedule.due", &new_event_id(), 1)).await.json(), json!({ "events": [] }));
    for kind in ["card.action", "action.resolved", "hire.sync", "later.event"] {
        assert_eq!(send(kolta.event(kind, &new_event_id(), 1)).await.status, 204, "{kind}");
    }
    let mut wrong = kolta.body("message.created", &new_event_id(), 1);
    wrong["data"] = json!({});
    assert_eq!(send(kolta.request(&wrong)).await.status, 400);
    let mut wrong = kolta.body("message.created", &new_event_id(), 1);
    wrong["hire"] = Value::Null;
    assert_eq!(send(kolta.request(&wrong)).await.status, 400);
    assert!(kolta.errors.lock().unwrap().is_empty());
}

#[tokio::test]
async fn views() {
    let kolta = Kolta::new();
    let none = kolta.bot().build().unwrap();
    let got = read(none.handle(kolta.event("view.query", "evt_1", 1)).await).await;
    assert_eq!((got.status, got.json()), (404, json!({ "error": "unknown_view" })));
    assert_eq!(kolta.errors.lock().unwrap().len(), 1);
    let bot = kolta
        .bot()
        .on_view_query(|_| async { Ok(ViewQueryAnswer { total: Some(0), ..Default::default() }) })
        .on_view_action(|_| async { Ok(None::<ViewActionAnswer>) })
        .build()
        .unwrap();
    assert_eq!(read(bot.handle(kolta.event("view.query", "evt_1", 1)).await).await.json(), json!({ "rows": [], "total": 0 }));
    assert_eq!(bot.handle(kolta.event("view.action", "evt_2", 1)).await.status(), 404);
    assert_eq!(kolta.errors.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_failure_keeps_nothing_and_a_redelivery_runs_again() {
    let kolta = Kolta::new();
    let runs = AtomicUsize::new(0);
    let bot = kolta
        .bot()
        .on_message(move |_| {
            let run = runs.fetch_add(1, Ordering::SeqCst);
            async move {
                match run {
                    0 => Err(StatusError::new(429, "busy").retry_after(Duration::from_secs(3)).into()),
                    1 => Err(StatusError::new(409, "unknown_hire").message("who?").into()),
                    2 => Err("boom".into()),
                    3 => panic!("no"),
                    _ => Ok(say("ok")),
                }
            }
        })
        .build()
        .unwrap();
    let mut answers = Vec::new();
    for attempt in 1..=5 {
        answers.push(read(bot.handle(kolta.event("message.created", "evt_1", attempt)).await).await);
    }
    assert_eq!(answers.iter().map(|a| a.status).collect::<Vec<_>>(), [429, 409, 500, 500, 200]);
    assert_eq!((answers[0].json(), &answers[0].headers["retry-after"]), (json!({ "error": "busy" }), &"3".parse().unwrap()));
    assert_eq!(answers[1].json(), json!({ "error": "unknown_hire", "message": "who?" }));
    let errors = kolta.errors.lock().unwrap();
    assert_eq!(errors.len(), 2);
    assert_eq!(errors[0], "boom");
}

// ---------- streams ----------

#[tokio::test(start_paused = true)]
async fn stream_with_keepalive() {
    let kolta = Kolta::new();
    let bot = kolta
        .bot()
        .on_message(|_| async {
            Ok(Turn::stream(|out| async move {
                out.send(delta("a")).await?;
                tokio::time::sleep(Duration::from_secs(40)).await;
                out.send(delta("b")).await?;
                out.send(done()).await?;
                Ok(())
            }))
        })
        .build()
        .unwrap();
    let got = read(bot.handle(kolta.event("message.created", "evt_1", 1)).await).await;
    assert_eq!(got.headers["content-type"], "text/event-stream");
    assert_eq!(got.headers["cache-control"], "no-cache");
    assert_eq!(got.headers["x-accel-buffering"], "no");
    let events = json!([delta("a"), delta("b"), done()]);
    assert_eq!((json!(got.streamed()), got.complete), (events.clone(), true));
    assert_eq!(got.body.matches(": keepalive\n\n").count(), 2);
    let again = read(bot.handle(kolta.event("message.created", "evt_1", 2)).await).await;
    assert_eq!(again.headers["content-type"], "application/json");
    assert_eq!(again.json(), json!({ "events": events }));
}

#[tokio::test]
async fn a_stream_that_fails_is_cut_and_keeps_nothing() {
    let kolta = Kolta::new();
    let bot = kolta
        .bot()
        .on_message(|ctx| async move {
            Ok(Turn::stream(move |out| async move {
                out.send(delta("a")).await?;
                if ctx.attempt == 1 { Err("boom".into()) } else { Ok(()) }
            }))
        })
        .build()
        .unwrap();
    let got = read(bot.handle(kolta.event("message.created", "evt_1", 1)).await).await;
    assert_eq!((got.streamed().len(), got.complete), (1, false));
    assert_eq!(*kolta.errors.lock().unwrap(), ["boom"]);
    let again = read(bot.handle(kolta.event("message.created", "evt_1", 2)).await).await;
    assert_eq!((again.streamed().len(), again.complete), (1, true));
}

struct OnDrop(Arc<Notify>);

impl Drop for OnDrop {
    fn drop(&mut self) {
        self.0.notify_one();
    }
}

#[tokio::test]
async fn a_disconnect_over_a_socket_drops_the_work_and_keeps_nothing() {
    let kolta = Kolta::new();
    let dropped = Arc::new(Notify::new());
    let stopped = Arc::new(Notify::new());
    let (on_drop, on_stop) = (dropped.clone(), stopped.clone());
    let bot = kolta
        .bot()
        .on_message(move |ctx| {
            let (on_drop, on_stop) = (OnDrop(on_drop.clone()), on_stop.clone());
            async move {
                let token = ctx.stopped.clone();
                tokio::spawn(async move {
                    token.cancelled().await;
                    on_stop.notify_one();
                });
                Ok(Turn::stream(move |out| async move {
                    let _on_drop = on_drop;
                    out.send(delta("a")).await?;
                    if ctx.attempt == 1 {
                        std::future::pending::<()>().await;
                    }
                    Ok(())
                }))
            }
        })
        .build()
        .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(serve(bot.clone(), listener, "/bot"));

    assert_eq!(http().post(format!("http://{address}/")).send().await.unwrap().status(), 404);
    let (parts, body) = kolta.event("message.created", "evt_1", 1).into_parts();
    let body = body.collect().await.unwrap().to_bytes();
    let mut request = format!("POST /bot HTTP/1.1\r\nhost: bot\r\ncontent-length: {}\r\n", body.len());
    for (name, value) in &parts.headers {
        request += &format!("{name}: {}\r\n", value.to_str().unwrap());
    }
    let mut socket = TcpStream::connect(address).await.unwrap();
    socket.write_all((request + "\r\n").as_bytes()).await.unwrap();
    socket.write_all(&body).await.unwrap();
    let mut seen = String::new();
    while !seen.contains("data: ") {
        let mut chunk = [0; 1024];
        let n = socket.read(&mut chunk).await.unwrap();
        assert!(n > 0, "{seen}");
        seen += std::str::from_utf8(&chunk[..n]).unwrap();
    }
    drop(socket);
    for signal in [dropped, stopped] {
        tokio::time::timeout(Duration::from_secs(5), signal.notified()).await.unwrap();
    }
    assert!(read(bot.handle(kolta.event("message.created", "evt_1", 2)).await).await.complete);
    assert!(kolta.errors.lock().unwrap().is_empty());
}

// ---------- redelivery (section 5.3) ----------

/// A bot whose message handler waits for `go`, counting its runs.
fn slow(kolta: &Kolta, go: &Arc<Notify>, runs: &Arc<AtomicUsize>, stops: &Arc<Mutex<Vec<bool>>>) -> Bot {
    let (go, runs, stops) = (go.clone(), runs.clone(), stops.clone());
    let handler = move |ctx: kolta_sdk::EventContext<kolta_sdk::types::MessageCreatedData>| {
        let (go, runs, stops) = (go.clone(), runs.clone(), stops.clone());
        async move {
            runs.fetch_add(1, Ordering::SeqCst);
            go.notified().await;
            stops.lock().unwrap().push(ctx.stopped.is_cancelled());
            Ok::<_, BoxError>(say("done"))
        }
    };
    kolta.bot().on_message(handler).build().unwrap()
}

async fn until(ready: impl Fn() -> bool) {
    let wait = async {
        while !ready() {
            tokio::task::yield_now().await;
        }
    };
    tokio::time::timeout(Duration::from_secs(5), wait).await.unwrap();
}

#[tokio::test]
async fn a_redelivery_waits_for_the_run_whose_cut_connection_loses_no_work() {
    let kolta = Kolta::new();
    let (go, runs, stops) = (Arc::new(Notify::new()), Arc::new(AtomicUsize::new(0)), Arc::default());
    let bot = slow(&kolta, &go, &runs, &stops);
    let send = |attempt| {
        let (bot, request) = (bot.clone(), kolta.event("message.created", "evt_1", attempt));
        tokio::spawn(async move { read(bot.handle(request).await).await })
    };
    let first = send(1);
    until(|| runs.load(Ordering::SeqCst) == 1).await;
    first.abort();
    let second = send(2);
    // The third is a copy of the second: one of them waits for the run, the other is a replay.
    let third = send(2);
    until(|| second.is_finished() || third.is_finished()).await;
    go.notify_one();
    let mut statuses = [second.await.unwrap().status, third.await.unwrap().status];
    statuses.sort_unstable();
    assert_eq!(statuses, [200, 401]);
    assert_eq!(runs.load(Ordering::SeqCst), 1);
    assert_eq!(*stops.lock().unwrap(), [true]);
    let kept = read(bot.handle(kolta.event("message.created", "evt_1", 3)).await).await;
    assert_eq!((kept.status, runs.load(Ordering::SeqCst)), (200, 1));
    assert_eq!(read(bot.handle(kolta.event("message.created", "evt_1", 3)).await).await.json(), json!({ "error": "replayed" }));
}

/// Reads a record at once, and answers with it only when `read` says so.
struct Slow(MemorySeenStore, Arc<Notify>);

impl SeenStore for Slow {
    fn get<'a>(&'a self, event_id: &'a str) -> BoxFuture<'a, Result<Option<SeenRecord>, BoxError>> {
        Box::pin(async move {
            let record = self.0.get(event_id).await?;
            if record.is_some() {
                self.1.notified().await;
            }
            Ok(record)
        })
    }

    fn set<'a>(&'a self, event_id: &'a str, record: SeenRecord) -> BoxFuture<'a, Result<(), BoxError>> {
        self.0.set(event_id, record)
    }
}

#[tokio::test]
async fn a_run_that_ends_while_a_slow_store_reads_is_not_repeated() {
    let kolta = Kolta::new();
    let (go, runs, read_now) = (Arc::new(Notify::new()), Arc::new(AtomicUsize::new(0)), Arc::new(Notify::new()));
    let (waits, count) = (go.clone(), runs.clone());
    let bot = kolta
        .bot()
        .seen_store(Slow(MemorySeenStore::default(), read_now.clone()))
        .on_message(move |_| {
            let (waits, count) = (waits.clone(), count.clone());
            async move {
                count.fetch_add(1, Ordering::SeqCst);
                waits.notified().await;
                Ok(say("done"))
            }
        })
        .build()
        .unwrap();
    let send = |attempt| {
        let (bot, request) = (bot.clone(), kolta.event("message.created", "evt_1", attempt));
        tokio::spawn(async move { bot.handle(request).await.status().as_u16() })
    };
    let first = send(1);
    until(|| runs.load(Ordering::SeqCst) == 1).await;
    let second = send(2);
    tokio::time::sleep(Duration::from_millis(20)).await;
    go.notify_one();
    assert_eq!(first.await.unwrap(), 200);
    read_now.notify_one();
    assert_eq!(second.await.unwrap(), 200);
    assert_eq!(runs.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn hire_sync_runs_in_order_and_drops_what_is_older() {
    let kolta = Kolta::new();
    let (go, started) = (Arc::new(Notify::new()), Arc::new(AtomicUsize::new(0)));
    let (seen, running) = (Arc::new(Mutex::new(Vec::new())), Arc::new(AtomicUsize::new(0)));
    let shared = (go.clone(), started.clone(), seen.clone(), running);
    let bot = kolta
        .bot()
        .on_hire_sync(move |ctx| {
            let (go, started, seen, running) = shared.clone();
            async move {
                assert_eq!(running.fetch_add(1, Ordering::SeqCst), 0);
                if started.fetch_add(1, Ordering::SeqCst) == 0 {
                    go.notified().await;
                }
                running.fetch_sub(1, Ordering::SeqCst);
                seen.lock().unwrap().push(ctx.hire.seq);
                Ok(())
            }
        })
        .build()
        .unwrap();
    let send = |seq: u64| {
        let mut event = kolta.body("hire.sync", &new_event_id(), 1);
        event["hire"]["seq"] = seq.into();
        let (bot, request) = (bot.clone(), kolta.request(&event));
        tokio::spawn(async move { bot.handle(request).await.status().as_u16() })
    };
    let first = send(1);
    until(|| started.load(Ordering::SeqCst) == 1).await;
    let rest = [send(2), send(3)];
    tokio::time::sleep(Duration::from_millis(20)).await;
    go.notify_one();
    assert_eq!(first.await.unwrap(), 204);
    for sent in rest {
        assert_eq!(sent.await.unwrap(), 204);
    }
    assert_eq!(*seen.lock().unwrap(), [1, 3]);
    assert_eq!(send(2).await.unwrap(), 204);
    assert_eq!(send(3).await.unwrap(), 204);
    assert_eq!(*seen.lock().unwrap(), [1, 3, 3]);
    assert!(kolta.errors.lock().unwrap().is_empty());
}

// ---------- Kolta's keys ----------

async fn pass(wait: Duration) {
    tokio::time::pause();
    tokio::time::advance(wait).await;
    tokio::time::resume();
}

#[tokio::test]
async fn keys_are_fetched_once_and_again_on_an_unknown_kid_once_a_minute() {
    const JWKS: &str = "/.well-known/jwks.json";
    let kolta = Kolta::new();
    let (url, served) = serve_kolta(&kolta).await;
    let bot = kolta.bot_at(&url).http(http()).build().unwrap();
    let (a, b) = (kolta.event("ping", "evt_1", 1), kolta.event("ping", "evt_2", 1));
    let (a, b) = tokio::join!(bot.handle(a), bot.handle(b));
    assert_eq!((a.status().as_u16(), b.status().as_u16(), served.count(JWKS)), (204, 204, 1));
    let stranger = Kolta::new();
    for (wait, fetches) in [(0, 1), (60, 2), (1, 2)] {
        pass(Duration::from_secs(wait)).await;
        let got = read(bot.handle(stranger.event("ping", "evt_3", 1)).await).await;
        assert_eq!((got.json(), served.count(JWKS)), (json!({ "error": "unknown_key" }), fetches));
    }
}

#[tokio::test]
async fn keys_that_cannot_be_read_are_a_503_until_they_can() {
    let kolta = Kolta::new();
    let (url, served) = serve_kolta(&kolta).await;
    served.queue(502, None, "");
    let bot = kolta.bot_at(&url).http(http()).build().unwrap();
    for (wait, status, fetches) in [(0, 503, 1), (0, 503, 1), (5, 204, 2)] {
        pass(Duration::from_secs(wait)).await;
        let got = bot.handle(kolta.event("ping", "evt_1", 1)).await;
        assert_eq!((got.status().as_u16(), served.count("/.well-known/jwks.json")), (status, fetches));
    }
}
