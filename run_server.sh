#!/usr/bin/env zsh
# dev.sh: rebuild, then start the proxy and Studio (with its executor). Ctrl+C stops everything.
set -e
DB=${DB:-postgres://postgres:postgres@127.0.0.1:5432/postgres}
VIA_PROXY=${DB/127.0.0.1:5432/127.0.0.1:6432}

npm run build
(cd proxy && cargo build --release -q)

./proxy/target/release/agentsql-proxy --listen 127.0.0.1:6432 --upstream 127.0.0.1:5432 &
trap 'kill %1 2>/dev/null' EXIT

node dist/src/cli.js studio --db "$DB" --executor --proxy "$VIA_PROXY"
