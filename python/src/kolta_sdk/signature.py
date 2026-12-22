"""Signatures of kolta.bot/v1 (protocol section 4): ML-DSA-65, FIPS 204, pure, empty context."""

from __future__ import annotations

import base64
import binascii
import hashlib
import inspect
import re
import time
from collections.abc import Awaitable, Callable, Iterable, Mapping
from dataclasses import dataclass
from typing import Any, Literal, TypeGuard

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA65PrivateKey, MLDSA65PublicKey

from .types import PrivateJwk, PublicJwk

PROTOCOL = "kolta.bot/v1"
SIGNATURE_ALGORITHM = "ML-DSA-65"

KEY_ID = "Kolta-Key-Id"
TIMESTAMP = "Kolta-Timestamp"
REQUEST_ID = "Kolta-Request-Id"
CONTENT_SHA256 = "Kolta-Content-SHA256"
SIGNATURE = "Kolta-Signature"
BOT = "Kolta-Bot"

_VISIBLE = re.compile(r"[\x21-\x7e]{1,128}")
_TIMESTAMP = re.compile(r"[0-9]{1,12}")
_SHA256_HEX = re.compile(r"[0-9a-f]{64}")
_SIGNATURE = re.compile(r"v1=([A-Za-z0-9_-]{4412})")
_BOT_ID = re.compile(r"[a-z][a-z0-9-]{1,31}")
_BOT_TARGET = "bot:"

VerifyError = Literal["bad_signature", "stale", "unknown_key"]
Headers = Mapping[str, str] | Iterable[tuple[str, str]]
ResolveKey = Callable[[str, str | None], "PublicJwk | Awaitable[PublicJwk | None] | None"]


def _encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _decode(text: str) -> bytes:
    # altchars with validate: urlsafe_b64decode would drop characters outside the alphabet.
    return base64.b64decode(text + "=" * (-len(text) % 4), altchars=b"-_", validate=True)


def is_bot_id(value: str) -> bool:
    return _BOT_ID.fullmatch(value) is not None


def bot_target(bot_id: str) -> str:
    """The target of a request Kolta sends to a bot."""
    return f"{_BOT_TARGET}{bot_id}"


def request_target(method: str, path_and_query: str) -> str:
    """The target of a request a bot sends to Kolta; ``path_and_query`` exactly as on the request line."""
    if re.fullmatch(r"[A-Za-z]+", method) is None:
        raise ValueError(f"bad method {method!r}")
    if re.fullmatch(r"/\S*", path_and_query) is None:
        raise ValueError(f"bad path {path_and_query!r}")
    return f"{method.upper()} {path_and_query}"


def content_sha256(body: bytes = b"") -> str:
    return hashlib.sha256(body).hexdigest()


def signing_string(*, timestamp: int | str, request_id: str, target: str, content_sha256: str) -> str:
    fields = [str(timestamp), request_id, target, content_sha256]
    # A line break inside a field would let one signed string read as another.
    if any("\n" in f or "\r" in f for f in fields):
        raise ValueError("signing string fields must not contain line breaks")
    return "\n".join([PROTOCOL, *fields])


def is_private_jwk(value: Any) -> TypeGuard[PrivateJwk]:
    """A private ML-DSA-65 JWK with its kid, by shape."""
    return (
        isinstance(value, Mapping)
        and value.get("kty") == "AKP"
        and value.get("alg") == SIGNATURE_ALGORITHM
        and all(isinstance(value.get(k), str) for k in ("pub", "priv", "kid"))
        and value["kid"] != ""
    )


def import_private_key(jwk: PrivateJwk) -> MLDSA65PrivateKey:
    """The key that signs. Raises ValueError when it is not one, or when its public half is another key's."""
    if not is_private_jwk(jwk):
        raise ValueError("not a private ML-DSA-65 JWK with its kid")
    try:
        key = MLDSA65PrivateKey.from_seed_bytes(_decode(jwk["priv"]))
    except (ValueError, binascii.Error):
        # The cause is left out: nothing about a private key belongs in a log.
        raise ValueError("the JWK's priv is not the 32-byte seed of an ML-DSA-65 key") from None
    if _encode(key.public_key().public_bytes_raw()) != jwk["pub"]:
        raise ValueError("the JWK's pub is not the public half of its priv")
    return key


def import_public_key(jwk: PublicJwk) -> MLDSA65PublicKey:
    if jwk.get("kty") != "AKP" or jwk.get("alg") != SIGNATURE_ALGORITHM:
        raise ValueError("not an ML-DSA-65 JWK")
    return MLDSA65PublicKey.from_public_bytes(_decode(jwk["pub"]))


def public_jwk_of(jwk: PrivateJwk) -> PublicJwk:
    """The public half, built from the public members alone, so nothing secret can ride along."""
    return {"kty": "AKP", "alg": "ML-DSA-65", "pub": jwk["pub"], "kid": jwk["kid"]}


def generate_key_pair() -> PrivateJwk:
    """A new key as its private JWK (``public_jwk_of`` gives the half to register). Its kid is the RFC 7638 thumbprint."""
    key = MLDSA65PrivateKey.generate()
    pub = _encode(key.public_key().public_bytes_raw())
    kid = _encode(hashlib.sha256(f'{{"alg":"ML-DSA-65","kty":"AKP","pub":"{pub}"}}'.encode()).digest())
    return {"kty": "AKP", "alg": "ML-DSA-65", "pub": pub, "kid": kid, "priv": _encode(key.private_bytes_raw())}


class RequestSigner:
    """Signs requests with one key, imported once."""

    def __init__(self, key: PrivateJwk) -> None:
        self._key = import_private_key(key)
        self.kid = key["kid"]
        if _VISIBLE.fullmatch(self.kid) is None:
            raise ValueError("kid must be 1..128 visible ASCII characters")

    def sign(
        self, *, target: str, request_id: str, body: bytes = b"", timestamp: int | None = None, bot_id: str | None = None
    ) -> dict[str, str]:
        """The Kolta-* headers. ``bot_id`` is required on a request to Kolta and not allowed on one to a bot."""
        at = int(time.time()) if timestamp is None else timestamp
        if not 0 <= at < 10**12:
            raise ValueError(f"timestamp must be whole unix seconds of at most 12 digits, got {at}")
        if _VISIBLE.fullmatch(request_id) is None:
            raise ValueError("request_id must be 1..128 visible ASCII characters")
        if target.startswith(_BOT_TARGET) != (bot_id is None):
            raise ValueError("bot_id is required on a request to Kolta and not allowed on a request to a bot")
        if bot_id is not None and not is_bot_id(bot_id):
            raise ValueError(f"bad bot_id {bot_id!r}")
        digest = content_sha256(body)
        text = signing_string(timestamp=at, request_id=request_id, target=target, content_sha256=digest)
        headers = {
            KEY_ID: self.kid,
            TIMESTAMP: str(at),
            REQUEST_ID: request_id,
            CONTENT_SHA256: digest,
            SIGNATURE: f"v1={_encode(self._key.sign(text.encode()))}",
        }
        if bot_id is not None:
            headers[BOT] = bot_id
        return headers


def sign_request(
    *, key: PrivateJwk, target: str, request_id: str, body: bytes = b"", timestamp: int | None = None, bot_id: str | None = None
) -> dict[str, str]:
    """``RequestSigner(key).sign(...)`` for one request."""
    return RequestSigner(key).sign(target=target, request_id=request_id, body=body, timestamp=timestamp, bot_id=bot_id)


@dataclass(frozen=True, slots=True)
class Verified:
    kid: str
    request_id: str
    timestamp: int
    bot_id: str | None = None
    """Kolta-Bot, on a request from a bot."""


@dataclass(frozen=True, slots=True)
class Refused:
    """``error`` is the 401 body's code; ``detail`` is for logs, never for the wire."""

    error: VerifyError
    detail: Literal["malformed", "bad_digest"] | None = None


def _single(headers: Headers) -> dict[str, str | None]:
    """Header values by lowercase name; None when a name came more than once."""
    pairs = headers.items() if isinstance(headers, Mapping) else headers
    out: dict[str, str | None] = {}
    for name, value in pairs:
        lower = name.lower()
        out[lower] = None if lower in out else value
    return out


async def verify_request(
    *,
    headers: Headers,
    body: bytes,
    target: str,
    resolve_key: ResolveKey,
    now: float | None = None,
    tolerance_seconds: int = 300,
) -> Verified | Refused:
    """Checks in the order section 4 requires: key, signature, timestamp, body digest.

    ``target`` is what the receiver knows (``bot_target(own_id)``), never taken from the request.
    ``resolve_key(kid, bot_id)`` answers the public JWK or None, and may be async. Replay protection is the
    caller's: refuse a request id accepted in the last 10 minutes unless it is a redelivered event (section 5.3).
    """
    read = _single(headers)

    def get(name: str, grammar: re.Pattern[str]) -> re.Match[str] | None:
        return grammar.fullmatch(read.get(name.lower()) or "")

    kid, timestamp = get(KEY_ID, _VISIBLE), get(TIMESTAMP, _TIMESTAMP)
    request_id, digest, signature = get(REQUEST_ID, _VISIBLE), get(CONTENT_SHA256, _SHA256_HEX), get(SIGNATURE, _SIGNATURE)
    from_bot = not target.startswith(_BOT_TARGET)
    bot = get(BOT, _BOT_ID) if from_bot else None
    if not (kid and timestamp and request_id and digest and signature) or (from_bot and not bot):
        return Refused("bad_signature", "malformed")
    bot_id = bot[0] if bot else None

    found = resolve_key(kid[0], bot_id)
    jwk = await found if inspect.isawaitable(found) else found
    if jwk is None:
        return Refused("unknown_key")
    # The header's text, not int(timestamp): "0123" is what the sender signed.
    text = signing_string(timestamp=timestamp[0], request_id=request_id[0], target=target, content_sha256=digest[0])
    public = import_public_key(jwk)
    try:
        public.verify(_decode(signature[1]), text.encode())
    except InvalidSignature:
        return Refused("bad_signature")
    seconds = int(timestamp[0])
    if abs(int(time.time() if now is None else now) - seconds) > tolerance_seconds:
        return Refused("stale")
    if content_sha256(body) != digest[0]:
        return Refused("bad_signature", "bad_digest")
    return Verified(kid=kid[0], request_id=request_id[0], timestamp=seconds, bot_id=bot_id)
