"""kolta-bot keygen: a new ML-DSA-65 key for a bot."""

from __future__ import annotations

import json
import sys

from .signature import generate_key_pair, public_jwk_of


def main() -> None:
    if sys.argv[1:] != ["keygen"]:
        sys.exit("usage: kolta-bot keygen")
    key = generate_key_pair()
    print("# Private JWK: keep it secret. It is Bot's `key`.")
    print(json.dumps(key, separators=(",", ":")))
    print("# Public JWK: register it on the bot in Kolta.")
    print(json.dumps(public_jwk_of(key), separators=(",", ":")))


if __name__ == "__main__":
    main()
