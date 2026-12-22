"""The protocol's known-answer vectors, and what they leave to the code around them."""

import re
import subprocess
import sys

import pytest
from kit import fixture, run

from kolta_sdk import Refused, RequestSigner, Verified, generate_key_pair, public_jwk_of, request_target, sign_request, verify_request
from kolta_sdk.signature import content_sha256, import_private_key, signing_string

VECTORS = fixture("signature-vectors")
KEY = VECTORS["key"]


def resolve(kid, bot_id):
    return KEY["publicJwk"] if kid == KEY["kid"] and bot_id in (None, "cally") else None


def pairs(headers):
    return [(k, one) for k, v in headers.items() for one in (v if isinstance(v, list) else [v])]


@pytest.mark.parametrize("vector", VECTORS["vectors"], ids=lambda v: v["name"])
def test_accepted_vector(vector):
    body = vector.get("body", "").encode()
    assert content_sha256(body) == vector["contentSha256"]
    text = signing_string(
        timestamp=vector["timestamp"], request_id=vector["requestId"], target=vector["target"], content_sha256=content_sha256(body)
    )
    assert text == vector["signingString"]

    async def check():
        base = {"target": vector["target"], "body": body, "resolve_key": resolve, "now": vector["timestamp"]}
        want = Verified(KEY["kid"], vector["requestId"], vector["timestamp"], vector.get("botId"))
        assert await verify_request(headers=vector["headers"], **base) == want
        mine = sign_request(
            key=KEY["privateJwk"],
            target=vector["target"],
            request_id=vector["requestId"],
            body=body,
            timestamp=vector["timestamp"],
            bot_id=vector.get("botId"),
        )
        # Signing is randomised, so everything but the signature is known.
        assert {**mine, "Kolta-Signature": ""} == {**vector["headers"], "Kolta-Signature": ""}
        assert await verify_request(headers=mine, **base) == want

    run(check)


@pytest.mark.parametrize("vector", VECTORS["rejected"], ids=lambda v: v["name"])
def test_rejected_vector(vector):
    async def check():
        result = await verify_request(
            headers=pairs(vector["headers"]),
            body=vector.get("body", "").encode(),
            target=vector["target"],
            resolve_key=resolve,
            now=vector["now"],
        )
        assert result == Refused(vector["error"], vector.get("detail"))

    run(check)


def test_generated_keys():
    key = generate_key_pair()
    assert set(public_jwk_of(key)) == {"kty", "alg", "pub", "kid"}
    assert import_private_key(key)
    with pytest.raises(ValueError, match="public half"):
        import_private_key({**key, "pub": KEY["publicJwk"]["pub"]})
    with pytest.raises(ValueError, match="32-byte seed") as caught:
        import_private_key({**key, "priv": key["priv"][:-2]})
    assert key["priv"][:10] not in str(caught.value)
    with pytest.raises(ValueError):
        import_private_key(public_jwk_of(key))


@pytest.mark.parametrize(
    "wrong",
    [{"request_id": "a\nb"}, {"request_id": ""}, {"timestamp": 10**12}, {"timestamp": -1}, {"bot_id": None}, {"bot_id": "Cally"}],
)
def test_sign_refuses(wrong):
    with pytest.raises(ValueError):
        RequestSigner(KEY["privateJwk"]).sign(**{"target": "GET /bot/v1/me", "request_id": "r", "bot_id": "cally", **wrong})


def test_request_target():
    assert request_target("get", "/a?b=1") == "GET /a?b=1"
    for method, path in (("GET", "a"), ("GET", "/a b"), ("GET", "/a\n"), ("G T", "/")):
        with pytest.raises(ValueError):
            request_target(method, path)


def test_keygen_command():
    out = subprocess.run([sys.executable, "-m", "kolta_sdk.cli", "keygen"], capture_output=True, text=True, check=True).stdout.splitlines()
    assert len(out) == 4
    assert re.search(r'"priv":"[\w-]{43}"', out[1])
    assert '"priv"' not in out[3]
    assert subprocess.run([sys.executable, "-m", "kolta_sdk.cli"], capture_output=True).returncode != 0
