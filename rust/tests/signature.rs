//! The protocol's known-answer vectors, and what they leave to the code around them.

mod kit;

use http::{HeaderMap, HeaderName, HeaderValue, Method};
use kit::contract;
use kolta_sdk::signature::{content_sha256, signing_string};
use kolta_sdk::types::PublicJwk;
use kolta_sdk::{PrivateJwk, Refused, RequestSigner, SignedRequest, Verified, VerifyError, request_target};
use serde_json::Value;

fn headers(value: &Value) -> HeaderMap {
    let mut out = HeaderMap::new();
    for (name, value) in value.as_object().unwrap() {
        let values = value.as_array().cloned().unwrap_or_else(|| vec![value.clone()]);
        for value in values {
            out.append(name.parse::<HeaderName>().unwrap(), HeaderValue::from_str(value.as_str().unwrap()).unwrap());
        }
    }
    out
}

fn verify(vectors: &Value, vector: &Value, headers: &HeaderMap, now: u64) -> Result<Verified, Refused> {
    let signed = SignedRequest::read(headers, vector["target"].as_str().unwrap())?;
    let known = signed.kid() == vectors["key"]["kid"] && signed.bot_id().is_none_or(|b| b == "cally");
    if !known {
        return Err(Refused { error: VerifyError::UnknownKey, detail: None });
    }
    let key: PublicJwk = serde_json::from_value(vectors["key"]["publicJwk"].clone()).unwrap();
    signed.verify(&key, vector["body"].as_str().unwrap_or("").as_bytes(), now)
}

#[test]
fn accepted_vectors() {
    let vectors = contract("fixtures/signature-vectors.json");
    let key: PrivateJwk = serde_json::from_value(vectors["key"]["privateJwk"].clone()).unwrap();
    let signer = RequestSigner::new(&key).unwrap();
    let accepted = vectors["vectors"].as_array().unwrap();
    assert_eq!(accepted.len(), 3);
    for vector in accepted {
        let text = |name: &str| vector[name].as_str().unwrap();
        let body = vector["body"].as_str().unwrap_or("").as_bytes();
        let timestamp = vector["timestamp"].as_u64().unwrap();
        let bot_id = vector["botId"].as_str();
        assert_eq!(content_sha256(body), text("contentSha256"));
        let string = signing_string(&timestamp.to_string(), text("requestId"), text("target"), text("contentSha256"));
        assert_eq!(string, text("signingString"));

        let want =
            Verified { kid: key.public.kid.clone(), request_id: text("requestId").into(), timestamp, bot_id: bot_id.map(Into::into) };
        let theirs = headers(&vector["headers"]);
        assert_eq!(verify(&vectors, vector, &theirs, timestamp).as_ref(), Ok(&want), "{}", vector["name"]);
        // Signing is randomised, so everything but the signature is known.
        let mine = signer.sign(text("target"), text("requestId"), body, bot_id, timestamp).unwrap();
        assert_eq!(verify(&vectors, vector, &mine, timestamp), Ok(want));
        let known = |h: &HeaderMap| {
            let mut h = h.clone();
            h.remove("kolta-signature");
            h
        };
        assert_eq!(known(&mine), known(&theirs));
    }
}

#[test]
fn rejected_vectors() {
    let vectors = contract("fixtures/signature-vectors.json");
    let rejected = vectors["rejected"].as_array().unwrap();
    assert_eq!(rejected.len(), 14);
    for vector in rejected {
        let refused = verify(&vectors, vector, &headers(&vector["headers"]), vector["now"].as_u64().unwrap()).unwrap_err();
        let got = (refused.error.code(), refused.detail);
        assert_eq!(got, (vector["error"].as_str().unwrap(), vector["detail"].as_str()), "{}", vector["name"]);
    }
}

#[test]
fn generated_keys() {
    let key = PrivateJwk::generate();
    assert!(RequestSigner::new(&key).is_ok());
    assert!(!format!("{key:?}").contains(&key.seed));
    let json = serde_json::to_value(&key).unwrap();
    assert_eq!(json.as_object().unwrap().keys().collect::<Vec<_>>(), ["alg", "kid", "kty", "priv", "pub"]);
    assert_eq!(serde_json::from_value::<PrivateJwk>(json).unwrap(), key);
    assert!(RequestSigner::new(&PrivateJwk { public: PrivateJwk::generate().public, ..key.clone() }).is_err());
    let error = RequestSigner::new(&PrivateJwk { seed: key.seed[2..].into(), ..key.clone() }).unwrap_err();
    assert!(!error.to_string().contains(&key.seed[2..]));
}

#[test]
fn sign_refuses() {
    let signer = RequestSigner::new(&PrivateJwk::generate()).unwrap();
    let target = request_target(&Method::GET, "/bot/v1/me");
    assert!(signer.sign(&target, "r", b"", Some("cally"), 1).is_ok());
    for (target, id, bot, at) in [
        (target.as_str(), "a\nb", Some("cally"), 1),
        (&target, "", Some("cally"), 1),
        (&target, "r", None, 1),
        (&target, "r", Some("Cally"), 1),
        (&target, "r", Some("cally"), 1_000_000_000_000),
        ("GET /\n", "r", Some("cally"), 1),
        ("bot:cally", "r", Some("cally"), 1),
    ] {
        assert!(signer.sign(target, id, b"", bot, at).is_err(), "{target:?} {id:?}");
    }
}
