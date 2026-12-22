//! Signatures of `kolta.bot/v1` (protocol section 4): ML-DSA-65, FIPS 204, pure, empty context.

use std::fmt;
use std::time::{SystemTime, UNIX_EPOCH};

use aws_lc_rs::digest;
use aws_lc_rs::signature::{KeyPair, ML_DSA_65, ML_DSA_65_SIGNING, PqdsaKeyPair, UnparsedPublicKey};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use http::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};

use crate::types::PublicJwk;

pub const PROTOCOL: &str = "kolta.bot/v1";
pub const SIGNATURE_ALGORITHM: &str = "ML-DSA-65";
/// How far a request's timestamp may be from the receiver's clock.
pub const TOLERANCE_SECONDS: u64 = 300;

const KEY_ID: HeaderName = HeaderName::from_static("kolta-key-id");
const TIMESTAMP: HeaderName = HeaderName::from_static("kolta-timestamp");
const REQUEST_ID: HeaderName = HeaderName::from_static("kolta-request-id");
const CONTENT_SHA256: HeaderName = HeaderName::from_static("kolta-content-sha256");
const SIGNATURE: HeaderName = HeaderName::from_static("kolta-signature");
const BOT: HeaderName = HeaderName::from_static("kolta-bot");

const BOT_TARGET: &str = "bot:";
const SIGNATURE_CHARS: usize = 4412;

/// A private ML-DSA-65 JWK with its `kid`. Its `Debug` leaves the seed out.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrivateJwk {
    #[serde(flatten)]
    pub public: PublicJwk,
    /// The 32-byte seed, base64url.
    #[serde(rename = "priv")]
    pub seed: String,
}

impl fmt::Debug for PrivateJwk {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PrivateJwk").field("kid", &self.public.kid).finish_non_exhaustive()
    }
}

impl PrivateJwk {
    /// A new key. Its `kid` is the RFC 7638 thumbprint.
    pub fn generate() -> Self {
        let key = PqdsaKeyPair::generate(&ML_DSA_65_SIGNING).expect("the system gives random bytes");
        let seed = key.seed().expect("a generated key has its seed");
        let public = URL_SAFE_NO_PAD.encode(key.public_key().as_ref());
        let thumbprint = digest::digest(&digest::SHA256, format!(r#"{{"alg":"ML-DSA-65","kty":"AKP","pub":"{public}"}}"#).as_bytes());
        let kid = URL_SAFE_NO_PAD.encode(thumbprint);
        let seed = URL_SAFE_NO_PAD.encode(seed.as_ref());
        Self { public: PublicJwk { kty: "AKP".into(), alg: SIGNATURE_ALGORITHM.into(), public, kid }, seed }
    }
}

/// A key that cannot be used, or a field that cannot be signed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignError(&'static str);

impl fmt::Display for SignError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for SignError {}

fn is_visible(value: &str) -> bool {
    (1..=128).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_graphic())
}

/// 2 to 32 characters: a lowercase letter, then lowercase letters, digits and hyphens.
pub fn is_bot_id(value: &str) -> bool {
    (2..=32).contains(&value.len())
        && value.as_bytes()[0].is_ascii_lowercase()
        && value.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// The target of a request Kolta sends to a bot.
pub fn bot_target(bot_id: &str) -> String {
    format!("{BOT_TARGET}{bot_id}")
}

/// The target of a request a bot sends to Kolta; `path_and_query` exactly as on the request line.
pub fn request_target(method: &http::Method, path_and_query: &str) -> String {
    format!("{method} {path_and_query}")
}

pub fn content_sha256(body: &[u8]) -> String {
    digest::digest(&digest::SHA256, body).as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

/// What is signed. The fields must not contain line breaks, or one signed string could read as another.
pub fn signing_string(timestamp: &str, request_id: &str, target: &str, content_sha256: &str) -> String {
    [PROTOCOL, timestamp, request_id, target, content_sha256].join("\n")
}

pub(crate) fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// Signs requests with one key, imported once.
pub struct RequestSigner {
    key: PqdsaKeyPair,
    kid: String,
}

impl fmt::Debug for RequestSigner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RequestSigner").field("kid", &self.kid).finish_non_exhaustive()
    }
}

impl RequestSigner {
    /// Refuses a JWK that is not ML-DSA-65, or whose public half is another key's.
    pub fn new(jwk: &PrivateJwk) -> Result<Self, SignError> {
        if jwk.public.kty != "AKP" || jwk.public.alg != SIGNATURE_ALGORITHM {
            return Err(SignError("not a private ML-DSA-65 JWK"));
        }
        if !is_visible(&jwk.public.kid) {
            return Err(SignError("kid must be 1..128 visible ASCII characters"));
        }
        // The cause is left out: nothing about a private key belongs in a log.
        let key = URL_SAFE_NO_PAD
            .decode(&jwk.seed)
            .ok()
            .and_then(|seed| PqdsaKeyPair::from_seed(&ML_DSA_65_SIGNING, &seed).ok())
            .ok_or(SignError("the JWK's priv is not the 32-byte seed of an ML-DSA-65 key"))?;
        if URL_SAFE_NO_PAD.encode(key.public_key().as_ref()) != jwk.public.public {
            return Err(SignError("the JWK's pub is not the public half of its priv"));
        }
        Ok(Self { key, kid: jwk.public.kid.clone() })
    }

    /// The `Kolta-*` headers. `bot_id` is required on a request to Kolta and not allowed on one to a bot.
    /// `timestamp` is in unix seconds.
    pub fn sign(&self, target: &str, request_id: &str, body: &[u8], bot_id: Option<&str>, timestamp: u64) -> Result<HeaderMap, SignError> {
        if timestamp >= 1_000_000_000_000 {
            return Err(SignError("timestamp must have at most 12 digits"));
        }
        if !is_visible(request_id) {
            return Err(SignError("request_id must be 1..128 visible ASCII characters"));
        }
        if target.contains(['\n', '\r']) {
            return Err(SignError("target must not contain line breaks"));
        }
        if target.starts_with(BOT_TARGET) == bot_id.is_some() {
            return Err(SignError("bot_id is required on a request to Kolta and not allowed on a request to a bot"));
        }
        if bot_id.is_some_and(|id| !is_bot_id(id)) {
            return Err(SignError("bad bot_id"));
        }
        let (timestamp, sha256) = (timestamp.to_string(), content_sha256(body));
        let text = signing_string(&timestamp, request_id, target, &sha256);
        let mut signature = vec![0; self.key.algorithm().signature_len()];
        self.key.sign(text.as_bytes(), &mut signature).map_err(|_| SignError("signing failed"))?;
        let signature = format!("v1={}", URL_SAFE_NO_PAD.encode(signature));

        let mut headers = HeaderMap::new();
        let fields = [
            (KEY_ID, self.kid.as_str()),
            (TIMESTAMP, &timestamp),
            (REQUEST_ID, request_id),
            (CONTENT_SHA256, &sha256),
            (SIGNATURE, &signature),
        ];
        for (name, value) in fields.into_iter().chain(bot_id.map(|id| (BOT, id))) {
            headers.insert(name, HeaderValue::from_str(value).expect("checked above to be visible ASCII"));
        }
        Ok(headers)
    }
}

/// The `error` of a 401 body.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerifyError {
    BadSignature,
    Stale,
    UnknownKey,
}

impl VerifyError {
    pub fn code(self) -> &'static str {
        match self {
            Self::BadSignature => "bad_signature",
            Self::Stale => "stale",
            Self::UnknownKey => "unknown_key",
        }
    }
}

/// Why a request is refused. `detail` (`malformed` or `bad_digest`) is for logs, never for the wire.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refused {
    pub error: VerifyError,
    pub detail: Option<&'static str>,
}

impl fmt::Display for Refused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.error.code())?;
        self.detail.map_or(Ok(()), |d| write!(f, " ({d})"))
    }
}

impl std::error::Error for Refused {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verified {
    pub kid: String,
    pub request_id: String,
    pub timestamp: u64,
    /// `Kolta-Bot`, on a request from a bot.
    pub bot_id: Option<String>,
}

/// The signature headers of a request, read but not verified yet. Verifying has two steps, so that the key can be
/// looked up in between, in the order section 4 requires: read, find the key of [`kid`](Self::kid) (none is
/// [`VerifyError::UnknownKey`]), then [`verify`](Self::verify).
#[derive(Debug, Clone)]
pub struct SignedRequest {
    target: String,
    kid: String,
    timestamp: String,
    request_id: String,
    sha256: String,
    signature: Vec<u8>,
    bot_id: Option<String>,
}

impl SignedRequest {
    /// `target` is what the receiver knows (`bot_target(own_id)`), never taken from the request.
    pub fn read(headers: &HeaderMap, target: &str) -> Result<Self, Refused> {
        Self::parse(headers, target).ok_or(Refused { error: VerifyError::BadSignature, detail: Some("malformed") })
    }

    fn parse(headers: &HeaderMap, target: &str) -> Option<Self> {
        let get = |name: HeaderName| {
            let mut values = headers.get_all(name).iter();
            // A header sent twice is malformed.
            values.next().filter(|_| values.next().is_none())?.to_str().ok()
        };
        let kid = get(KEY_ID).filter(|v| is_visible(v))?;
        let timestamp = get(TIMESTAMP).filter(|v| (1..=12).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_digit()))?;
        let request_id = get(REQUEST_ID).filter(|v| is_visible(v))?;
        let sha256 = get(CONTENT_SHA256).filter(|v| v.len() == 64 && v.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))?;
        let signature = get(SIGNATURE)?.strip_prefix("v1=").filter(|v| v.len() == SIGNATURE_CHARS)?;
        let bot_id = match target.starts_with(BOT_TARGET) {
            true => None,
            false => Some(get(BOT).filter(|v| is_bot_id(v))?.to_owned()),
        };
        Some(Self {
            target: target.to_owned(),
            kid: kid.to_owned(),
            timestamp: timestamp.to_owned(),
            request_id: request_id.to_owned(),
            sha256: sha256.to_owned(),
            signature: URL_SAFE_NO_PAD.decode(signature).ok()?,
            bot_id,
        })
    }

    pub fn kid(&self) -> &str {
        &self.kid
    }

    pub fn bot_id(&self) -> Option<&str> {
        self.bot_id.as_deref()
    }

    /// Checks the signature, then the timestamp against `now` (unix seconds), then the body's digest. Replay protection
    /// is the caller's: refuse a request id accepted in the last 10 minutes, unless it is a redelivered event
    /// (section 5.3).
    pub fn verify(self, key: &PublicJwk, body: &[u8], now: u64) -> Result<Verified, Refused> {
        let refused = |error, detail| Err(Refused { error, detail });
        let text = signing_string(&self.timestamp, &self.request_id, &self.target, &self.sha256);
        let good = key.kty == "AKP"
            && key.alg == SIGNATURE_ALGORITHM
            && URL_SAFE_NO_PAD
                .decode(&key.public)
                .is_ok_and(|public| UnparsedPublicKey::new(&ML_DSA_65, public).verify(text.as_bytes(), &self.signature).is_ok());
        if !good {
            return refused(VerifyError::BadSignature, None);
        }
        let timestamp: u64 = self.timestamp.parse().expect("at most 12 digits");
        if now.abs_diff(timestamp) > TOLERANCE_SECONDS {
            return refused(VerifyError::Stale, None);
        }
        if content_sha256(body) != self.sha256 {
            return refused(VerifyError::BadSignature, Some("bad_digest"));
        }
        Ok(Verified { kid: self.kid, request_id: self.request_id, timestamp, bot_id: self.bot_id })
    }
}
