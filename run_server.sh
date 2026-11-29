#!/usr/bin/env zsh
# dev.sh: install packages if a pull changed them, rebuild, then start web search (SearXNG), the proxy and Studio (with its executor). Ctrl+C stops everything
# except SearXNG, which keeps running in Docker (stop it with: docker compose -f deploy/searxng/docker-compose.yml down).
#
#   DB=postgres://…          the database (default: local Postgres on 5432)
#   WEB_SEARCH=off           skip SearXNG; web_search then fails with "connection refused", everything else works
#   CHARTS=off               don't fetch or approve matplotlib for the Python sandbox (charts then come out as SVG/HTML)
#   PACKAGES=listed          run_python installs only packages allowed by name (default: any, with allow '*')
#   AGENTSQL_FILE_STORE=...  where files over 1 MB keep their bytes: a folder (default ~/.agentsql/files),
#                            s3://bucket/prefix (with AGENTSQL_S3_ENDPOINT for MinIO), or off (all in the database)
#   SEARXNG_URL=http://…     use a SearXNG you already run (with format json on) instead of starting one
set -e
DB=${DB:-postgres://postgres:postgres@127.0.0.1:5432/postgres}
VIA_PROXY=${DB/127.0.0.1:5432/127.0.0.1:6432}

# a pull that adds or changes packages updates package-lock.json; install them before building, or the build fails
# ("failed to resolve import")
if [[ ! -f node_modules/.package-lock.json || package-lock.json -nt node_modules/.package-lock.json ]]; then
  echo "packages changed: npm install"
  npm install --no-audit --no-fund
fi
npm run build
(cd proxy && cargo build --release -q)

# ---------------------------------------------------------------- web search: SearXNG (free, open source, no API key)
searxng_ok() { curl -fsS --max-time 3 "$1/search?q=test&format=json" 2>/dev/null | grep -q '"results"'; }
if [[ "${WEB_SEARCH:-on}" == "off" ]]; then
  echo "web search: off (WEB_SEARCH=off)"
elif [[ -n "$SEARXNG_URL" ]]; then
  if searxng_ok "$SEARXNG_URL"; then echo "web search: using $SEARXNG_URL"
  else echo "web search: $SEARXNG_URL doesn't answer /search?format=json; check it runs and has 'json' under search.formats in settings.yml"; fi
else
  export SEARXNG_URL=http://localhost:8080
  if searxng_ok "$SEARXNG_URL"; then
    echo "web search: SearXNG already running at $SEARXNG_URL"
  elif command -v docker >/dev/null && docker info >/dev/null 2>&1; then
    compose=(docker compose); docker compose version >/dev/null 2>&1 || compose=(docker-compose)
    # a secret kept between runs, so the container isn't recreated each time
    [[ -f deploy/searxng/.secret ]] || openssl rand -hex 32 > deploy/searxng/.secret
    echo "web search: starting SearXNG in Docker…"
    if SEARXNG_SECRET=$(<deploy/searxng/.secret) "${compose[@]}" -f deploy/searxng/docker-compose.yml up -d >/dev/null; then
      for i in {1..30}; do searxng_ok "$SEARXNG_URL" && break; sleep 1; done
      if searxng_ok "$SEARXNG_URL"; then echo "web search: SearXNG ready at $SEARXNG_URL"
      else echo "web search: SearXNG started but isn't answering yet; see: ${compose[*]} -f deploy/searxng/docker-compose.yml logs"; fi
    else
      echo "web search: couldn't start SearXNG (see the Docker error above); Studio starts without it"
    fi
  else
    echo "web search: Docker isn't running, so SearXNG wasn't started. To turn web search on, either"
    echo "  - start Docker Desktop and run this script again, or"
    echo "  - run SearXNG yourself with 'json' under search.formats (see deploy/searxng/settings.yml) and set SEARXNG_URL."
    echo "  Studio starts anyway; web_search fails with 'connection refused' until then."
  fi
fi

# ---------------------------------------------------------------- charts: matplotlib for run_python (optional)
# Pingu's run_python draws charts with matplotlib when it's fetched here and approved for the tenant; without it,
# everything else works (PDFs and Excel files need no packages). Fetched once, from Pyodide's release.
CHART_PACKAGES=(matplotlib numpy pandas)
if [[ "${CHARTS:-on}" != "off" ]]; then
  if ! node dist/src/cli.js python-packages list 2>/dev/null | grep -qi '^matplotlib'; then
    echo "charts: fetching ${CHART_PACKAGES[*]} for the Python sandbox (once)…"
    node dist/src/cli.js python-packages fetch "${CHART_PACKAGES[@]}" >/dev/null 2>&1 \
      && echo "charts: fetched" || echo "charts: couldn't fetch them (offline?); charts fall back to SVG/HTML. Retry: node dist/src/cli.js python-packages fetch ${CHART_PACKAGES[*]}"
  fi
  for p in "${CHART_PACKAGES[@]}"; do node dist/src/cli.js python-packages allow "$p" --db "$DB" >/dev/null 2>&1 || true; done
fi

# ---------------------------------------------------------------- file libraries for run_python
# openpyxl, python-docx, python-pptx, pypdf, xlsxwriter (pinned PyPI wheels) and Pillow/lxml: allowed by default and
# fetched the first time code imports one; fetched here once so the first .docx or .pptx doesn't wait for them.
FILE_PACKAGES=(openpyxl xlsxwriter python-docx python-pptx pypdf)
# a task's run_python installs the packages it needs (requirements): any of Pyodide's or any pure-Python one from
# PyPI. PACKAGES=listed keeps to the ones allowed by name.
if [[ "${PACKAGES:-any}" != "listed" ]]; then node dist/src/cli.js python-packages allow '*' --db "$DB" >/dev/null 2>&1 || true; fi
if ! node dist/src/cli.js python-packages list 2>/dev/null | grep -qi '^python-pptx'; then
  echo "files: fetching ${FILE_PACKAGES[*]} for the Python sandbox (once)…"
  node dist/src/cli.js python-packages fetch "${FILE_PACKAGES[@]}" >/dev/null 2>&1 \
    && echo "files: fetched" || echo "files: couldn't fetch them now; they're fetched when first used"
fi

./proxy/target/release/agentsql-proxy --listen 127.0.0.1:6432 --upstream 127.0.0.1:5432 &
trap 'kill %1 2>/dev/null' EXIT

node dist/src/cli.js studio --db "$DB" --executor --proxy "$VIA_PROXY"
