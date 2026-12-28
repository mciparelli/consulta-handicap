#!/bin/sh
# Build consulta de handicap (pure Blood via anomalyco/blood-web, zero Node/npm/Bun).
# Outputs dist/assets/ and dist/worker/ for site/dev/wrangler.jsonc.
set -eu

BLOOD_WEB_REPO="${BLOOD_WEB_REPO:-https://github.com/anomalyco/blood-web.git}"
BLOOD_WEB_REV="${BLOOD_WEB_REV:-c5a040364734a80a847bca44cd63f6c66fcfdd15}"
BLOOD_BIN="${BLOOD_BIN:-blood}"
BLOOD_DB="${BLOOD_DB:-target/blood-store}"

cd "$(dirname "$0")"

PATCH_SHA="$(sha256sum blood-web.patch | cut -d' ' -f1)"
if [ ! -d .blood-web/pkg/web ] || [ ! -f .blood-web/.patch-sha256 ] || [ "$(cat .blood-web/.patch-sha256)" != "$PATCH_SHA" ]; then
  rm -rf .blood-web
  if [ -n "${BLOOD_WEB_DIR:-}" ]; then
    cp -a "$BLOOD_WEB_DIR" .blood-web
  else
    git init -q .blood-web
    git -C .blood-web remote add origin "$BLOOD_WEB_REPO"
    git -C .blood-web fetch -q --depth 1 origin "$BLOOD_WEB_REV"
    git -C .blood-web checkout -q FETCH_HEAD
  fi
  (cd .blood-web && patch -p1 --forward < ../blood-web.patch)
  printf '%s\n' "$PATCH_SHA" > .blood-web/.patch-sha256
fi

mkdir -p target
export BLOOD_CALLS=off

"$BLOOD_BIN" --db "$BLOOD_DB" check --all-errors
"$BLOOD_BIN" --db "$BLOOD_DB" lint
if [ "${SKIP_TESTS:-0}" != "1" ]; then
  "$BLOOD_BIN" --db "$BLOOD_DB" test --engine native worker/worker_tests.blood worker/data_tests.blood app/app_tests.blood
fi

"$BLOOD_BIN" --db "$BLOOD_DB" build hcp_worker.root -o target/server.wasm --emit cdylib --target wasm32-unknown-unknown --opt z
"$BLOOD_BIN" --db "$BLOOD_DB" build hcp_app.root -o target/app.wasm --emit cdylib --target wasm32-unknown-unknown --opt z

rm -rf dist
mkdir -p dist/worker dist/assets
cp -a public/. dist/assets/
cp .blood-web/js/blood-dom.min.js dist/assets/blood-dom.js
cp target/app.wasm dist/assets/app.wasm
cp target/server.wasm dist/worker/server.wasm
cp .blood-web/js/blood-worker.js dist/worker/blood-worker.js
cat > dist/worker/index.js <<'EOF'
import wasm from "./server.wasm";
import { createWorker } from "./blood-worker.js";
export default createWorker(wasm);
EOF
