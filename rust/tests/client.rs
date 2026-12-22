mod kit;

use std::collections::HashSet;
use std::time::Duration;

use kit::{BOT_ID, HIRE_ID, Kolta, contract, http, serve_kolta};
use kolta_sdk::types::{ActionOutcome, ActionRequest, Decision, HireStatus};
use kolta_sdk::{ClientError, KoltaApiError, KoltaClient, say};
use serde_json::{Map, Value};

fn client(kolta: &Kolta, url: &str) -> KoltaClient {
    KoltaClient::with_http(BOT_ID, &kolta.bot_key, url, http()).unwrap()
}

fn api_error<T: std::fmt::Debug>(result: Result<T, ClientError>) -> KoltaApiError {
    match result.unwrap_err() {
        ClientError::Api(error) => error,
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn signs_and_reads_every_call() {
    let kolta = Kolta::new();
    let (url, served) = serve_kolta(&kolta).await;
    let client = client(&kolta, &url);
    let hire = client.for_hire(HIRE_ID);

    let mut mine = say("b");
    mine.id = Some("mine".into());
    assert_eq!(hire.post_events(vec![say("a"), mine]).await.unwrap().accepted, 2);
    let sent: Value = serde_json::from_slice(&served.calls.lock().unwrap()[0].body).unwrap();
    assert!(sent["events"][0]["id"].is_string());
    assert_eq!(sent["events"][1]["id"], "mine");

    let action = ActionRequest { idempotency_key: "k".into(), action: "send".into(), params: Map::new(), note: None };
    assert_eq!(hire.propose_action(&action).await.unwrap().decision, Decision::Ask);
    assert!(hire.action_result("act_1", ActionOutcome::Done, "ok").await.unwrap().ok);
    assert_eq!(hire.get_hire().await.unwrap().id, HIRE_ID);
    assert!(!hire.hire_token().await.unwrap().value.is_empty());
    assert!(hire.upload_file("báo cáo.png", "image/png", vec![0]).await.unwrap().file_id.starts_with("file_"));
    assert_eq!(served.calls.lock().unwrap().last().unwrap().headers["kolta-file-name"], "b%C3%A1o%20c%C3%A1o.png");
    assert!(hire.download_file("file_1").await.unwrap().status().is_success());
    assert_eq!(client.me().await.unwrap().id, BOT_ID);
    assert_eq!(client.all_hires(Some(HireStatus::Active)).await.unwrap().len(), 2);
    assert_eq!(served.calls.lock().unwrap().last().unwrap().path, "/bot/v1/hires?status=active&cursor=next");
    // An id is one path segment, whatever is in it.
    client.get_hire("a/b c?d").await.unwrap();
    assert_eq!(served.calls.lock().unwrap().last().unwrap().path, "/bot/v1/hires/a%2Fb%20c%3Fd");
    assert!(served.calls.lock().unwrap().iter().all(|c| c.signed));
}

#[tokio::test]
async fn signs_the_path_as_sent_when_the_url_has_one() {
    let kolta = Kolta::new();
    let (url, served) = serve_kolta(&kolta).await;
    client(&kolta, &format!("{url}/base/")).me().await.unwrap();
    let calls = served.calls.lock().unwrap();
    assert_eq!((calls[0].path.as_str(), calls[0].signed), ("/base/bot/v1/me", true));
}

#[tokio::test]
async fn retries_with_the_same_event_ids_and_fresh_request_ids() {
    let kolta = Kolta::new();
    let (url, served) = serve_kolta(&kolta).await;
    served.queue(500, None, "");
    served.queue(0, None, "");
    client(&kolta, &url).post_events(HIRE_ID, vec![say("a")]).await.unwrap();
    let calls = served.calls.lock().unwrap();
    assert_eq!(calls.iter().map(|c| c.body.clone()).collect::<HashSet<_>>().len(), 1);
    assert_eq!(calls.iter().map(|c| c.headers["kolta-request-id"].clone()).collect::<HashSet<_>>().len(), 3);
}

#[tokio::test]
async fn does_not_retry_a_422() {
    let kolta = Kolta::new();
    let (url, served) = serve_kolta(&kolta).await;
    served.queue(422, None, contract("fixtures/bot-api.json")["error"].to_string());
    let error = api_error(client(&kolta, &url).post_events(HIRE_ID, vec![say("a")]).await);
    assert_eq!((error.status.as_u16(), error.code.as_str(), error.at.as_deref()), (422, "invalid_body", Some("/events/0/cards/1/title")));
    assert!(error.message.contains("title is required"));
    assert_eq!(served.calls.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn retry_after() {
    let kolta = Kolta::new();
    let (url, served) = serve_kolta(&kolta).await;
    served.queue(429, Some("1"), "");
    let started = std::time::Instant::now();
    client(&kolta, &url).me().await.unwrap();
    assert!(started.elapsed() >= Duration::from_secs(1));
    served.queue(429, Some("61"), "");
    let error = api_error(client(&kolta, &url).me().await);
    assert_eq!((error.code.as_str(), error.retry_after), ("http_429", Some(Duration::from_secs(61))));
}

#[tokio::test]
async fn stops_after_four_attempts_and_never_repeats_an_upload() {
    let kolta = Kolta::new();
    let (url, served) = serve_kolta(&kolta).await;
    for _ in 0..5 {
        served.queue(503, None, "<html>");
    }
    assert_eq!(api_error(client(&kolta, &url).me().await).code, "http_503");
    assert_eq!(served.calls.lock().unwrap().len(), 4);
    api_error(client(&kolta, &url).upload_file(HIRE_ID, "a", "text/plain", "").await);
    assert_eq!(served.calls.lock().unwrap().len(), 5);
}

#[tokio::test]
async fn an_answer_that_is_not_v1() {
    let kolta = Kolta::new();
    let (url, served) = serve_kolta(&kolta).await;
    for body in ["<html>", "{}"] {
        served.queue(200, None, body);
        assert_eq!(api_error(client(&kolta, &url).me().await).code, "bad_response");
    }
}
