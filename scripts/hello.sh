#!/usr/bin/env bash
# Installs one language's SDK in an empty folder, the way a bot's developer does, starts its example bots there and runs
# the conformance kit against each.
#
#   scripts/hello.sh <typescript|python|rust> [local|registry|git:<tag or branch>]
#
# local     what this checkout builds (the default); python and rust need no network but their dependencies
# registry  npmjs.com, PyPI and crates.io
# git:v1    the public repository at that tag (python and rust)
set -euo pipefail

lang=${1:?usage: scripts/hello.sh <typescript|python|rust> [local|registry|git:<ref>]}
from=${2:-local}
root=$(cd "$(dirname "$0")/.." && pwd)
repo=https://github.com/koltahq/kolta-sdk
version=$(node -p "require('$root/typescript/bot-sdk/package.json').version")
work=$(mktemp -d)
# Every bot and kit still running goes with this script.
trap 'jobs -p | xargs -r kill 2>/dev/null || true; rm -rf "$work"' EXIT

free_port() { node -e 'const s=require("node:net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }

# npm_install <folder> <package>...: from this checkout's packed packages, or from npmjs.com.
npm_install() {
  local folder=$1 name
  shift
  mkdir -p "$folder"
  printf '{ "private": true, "type": "module" }\n' >"$folder/package.json"
  local specs=()
  for name in "$@"; do
    if [ "$from" = registry ]; then
      specs+=("@koltahq/$name@$version")
    else
      (cd "$root/typescript/$name" && pnpm pack --pack-destination "$work/packed" >/dev/null)
      specs+=("$work/packed/koltahq-$name-$version.tgz")
    fi
  done
  (cd "$folder" && npm install --silent --no-audit --no-fund "${specs[@]}")
}

# One at a time: the languages may be checked at once, and they share the built packages.
exec 9>"$root/node_modules/.hello.lock"
flock 9
[ "$from" = registry ] || (cd "$root" && pnpm --silent build)
npm_install "$work/kit" contract bot-sdk conformance

app="$work/app"
case $lang in
  typescript)
    npm_install "$app" contract bot-sdk
    flock -u 9
    cp "$root"/typescript/bot-sdk/examples/*-bot.ts "$app"
    keygen=("$app/node_modules/.bin/kolta-bot" keygen)
    start() { exec node "$1-bot.ts"; }
    ;;
  python)
    flock -u 9
    python3 -m venv "$app"
    case $from in
      local) spec="kolta-sdk[serve] @ file://$root/python" ;;
      registry) spec="kolta-sdk[serve]==$version" ;;
      git:*) spec="kolta-sdk[serve] @ git+$repo@${from#git:}#subdirectory=python" ;;
    esac
    "$app/bin/pip" install --quiet --disable-pip-version-check "$spec"
    cp "$root"/python/examples/*_bot.py "$app"
    keygen=("$app/bin/kolta-bot" keygen)
    start() { exec bin/python "$1_bot.py"; }
    ;;
  rust)
    flock -u 9
    mkdir -p "$app/src/bin"
    case $from in
      local) spec=(--path "$root/rust") dependency="path = \"$root/rust\"" ;;
      registry) spec=("kolta-sdk@$version") dependency="version = \"$version\"" ;;
      git:*)
        ref=${from#git:}
        case $ref in v[0-9]*) kind=tag ;; *) kind=branch ;; esac
        spec=(--git "$repo" "--$kind" "$ref" kolta-sdk) dependency="git = \"$repo\", $kind = \"$ref\""
        ;;
    esac
    cat >"$app/Cargo.toml" <<TOML
[package]
name = "my-bot"
version = "0.0.0"
edition = "2024"

[dependencies]
kolta-sdk = { $dependency }
serde_json = "1"
tokio = { version = "1", features = ["macros", "rt-multi-thread"] }
TOML
    cp "$root"/rust/examples/*_bot.rs "$app/src/bin"
    # One folder for every build of these dependencies, so that a second run is quick.
    export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$root/rust/target}
    cargo install --quiet --debug --root "$app" "${spec[@]}"
    (cd "$app" && cargo build --quiet)
    keygen=("$app/bin/kolta-bot" keygen)
    start() { exec "$CARGO_TARGET_DIR/debug/$1_bot"; }
    ;;
  *)
    echo "scripts/hello.sh: no such language: $lang" >&2
    exit 2
    ;;
esac

# check <bot> <path> <manifest> [kit options]
check() {
  local bot=$1 path=$2 manifest=$3 port kolta_port key bot_pid
  shift 3
  port=$(free_port) kolta_port=$(free_port)
  key=$("${keygen[@]}")
  sed -n 4p <<<"$key" >"$work/$bot.jwk.json"
  echo "== $lang ($from): the $bot bot"
  (cd "$app" && export BOT_KEY="$(sed -n 2p <<<"$key")" KOLTA_URL="http://127.0.0.1:$kolta_port" PORT="$port" && start "$bot") &
  bot_pid=$!
  # shellcheck disable=SC2064 # now, while bot_pid is known
  trap "kill $bot_pid 2>/dev/null || true" EXIT
  "$work/kit/node_modules/.bin/kolta-conformance" --lang en --listen "$kolta_port" --manifest "$manifest" --bot-jwk "$work/$bot.jwk.json" \
    --bot-url "http://127.0.0.1:$port$path" --ready-url "http://127.0.0.1:$port$path" "$@"
}

# The local fakes are not the web proxy's business.
export NO_PROXY="127.0.0.1,localhost" no_proxy="127.0.0.1,localhost"
unset NODE_USE_ENV_PROXY
failed=0
(check hello /bot "$root/hello/manifest.json") >"$work/hello.log" 2>&1 &
hello=$!
(check echo /echo "$root/typescript/bot-sdk/examples/echo.manifest.json" --say card --say act) >"$work/echo.log" 2>&1 &
echo=$!
wait "$hello" || failed=1
wait "$echo" || failed=1
cat "$work/hello.log" "$work/echo.log"
exit "$failed"
