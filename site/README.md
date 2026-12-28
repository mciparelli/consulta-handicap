# consulta de handicap (Blood)

## What this is

The "Consulta de handicap" golf-handicap site rebuilt in pure Blood on [`anomalyco/blood-web`](https://github.com/anomalyco/blood-web) and deployed to Cloudflare Workers as a Worker + Static Assets stack, with [thermite](https://github.com/anomalyco/thermite) (`thermite.js`) declaring the deployment. The worker is pure Blood compiled to WASM (`server.wasm`) with a small JS host shim, and the typeahead is a separate Blood WASM island (`app.wasm` + `blood-dom.js`).

## Requirements

- Blood `0.0.23`
- `clang`, `wasm-ld` (lld) and `patch`
- `sha256sum`
- Node 24, only for `site/test/e2e.mjs`
- thermite `0.0.7`, only for deploys

## Build

From the repo root:

```sh
sh site/build.sh
```

Outputs `site/dist/worker/` (`index.js`, `blood-worker.js`, `server.wasm`) and `site/dist/assets/` (`styles.css`, `favicon.ico`, `robots.txt`, `blood-dom.js`, `app.wasm`).

Environment variables:

- `BLOOD_BIN` — the Blood binary to run (default `blood`).
- `BLOOD_WEB_DIR` — a local `blood-web` checkout to copy into `site/.blood-web/` instead of fetching the pinned commit.
- `BLOOD_DB` — Blood store path (default `target/blood-store`).
- `SKIP_TESTS=1` — skip the Blood test suite.

`build.sh` copies `blood-web` at commit `c5a040364734a80a847bca44cd63f6c66fcfdd15` into `site/.blood-web/` and applies `site/blood-web.patch` there (re-applying only when the patch checksum changes). A symlink does not work: Blood rejects a symlinked package path.

## Test

```sh
node site/test/e2e.mjs          # fixtures, mocked upstreams
node site/test/e2e.mjs --live   # real AAG and Vista
```

For a local runtime:

```sh
wrangler dev --config site/dev/wrangler.jsonc --local
```

## Deploy

```sh
thermite lock                            # once, pins the Cloudflare plugin
thermite plan --stage production
thermite apply --stage production --yes
```

`CLOUDFLARE_API_TOKEN` must be set with Workers Scripts:Edit on the account. State uses the local backend (`thermite.lock`, `"backend": "local"`). The stack adopts the existing `consulta-handicap` Worker, and enables its `workers.dev` subdomain.

## Layout

| Path | What it is |
|---|---|
| `worker/` | `server.wasm`: routing, AAG and Vista fetches, HTML/JSON responses, cache headers |
| `app/` | `app.wasm`: the `player-chooser` typeahead island over the plain GET form |
| `shared/` | Shared Blood package: date/format helpers, form encoding, query params |
| `public/` | Static assets copied verbatim into `dist/assets/` (`styles.css`, `favicon.ico`, `robots.txt`) |
| `test/` | `e2e.mjs` and `fixtures/` for fixture-mocked or `--live` end-to-end checks |
| `blood-web.patch` | Patch applied to the pinned `blood-web` checkout before building |
| `build.sh` | Patch, lint, test, compile both WASM modules, assemble `dist/` |
| `thermite.js` | Deploy program: `consulta-handicap` Worker, assets, `workers.dev` subdomain |
| `dev/wrangler.jsonc` | Local `wrangler dev` config pointing at `dist/worker` and `dist/assets` |
| `workspace.blood` | Blood workspace members: `.blood-web/pkg/web`, `shared`, `app`, `worker` |

## Routes

- `GET /` — search form; `?q=` searches and shows results. Cache: browser revalidates, CDN caches until the next Thursday.
- `GET /tarjetas/<matricula>` — player's cards; `?todas=1` adds historical cards. Non-numeric matrículas (or ones over 12 digits) answer 404.
- `GET /api/find-players?searchString=` — matching players as a JSON array.
- `GET /styles.css`, `/favicon.ico`, `/robots.txt`, `/blood-dom.js`, `/app.wasm` — static assets with a short shared cache window.
- Everything else answers 404; only `GET` and `HEAD` are accepted.

Upstream sources: AAG `https://www.aag.org.ar/cake/Usuarios/getTarjetas/<matricula>` (GET JSON) and Vista `http://www.vistagolf.com.ar/handicap/FiltroArg.asp` (POST form, ISO-8859-1).

The search term is sent to Vista percent-encoded as ISO-8859-1 (Vista decodes the form body as ISO-8859-1, so UTF-8 encoding makes accented surnames fail to match), while the API URL and the island keep UTF-8.

Cache headers follow the handicap update cycle: `/` and `/tarjetas/` set `Cache-Control: public, max-age=0, must-revalidate` and `CDN-Cache-Control` with the time until the next Thursday 04:00 UTC (`/tarjetas/` also serves stale while revalidating); `/api/find-players` caches in both browser and CDN until that same Thursday.

## The blood-web patch

Three changes to the pinned `blood-web` checkout, applied by `build.sh`:

1. **POST body on server-side fetches** — a `Fetch` action carries its body through to the host `fetch`, because Vista requires a form POST (`TxtNroMatricula=…` / `TxtApellido=…`).
2. **Raw response bytes** — the host shim returns `Uint8Array` response bytes (and caches bytes) instead of decoded text, so the ISO-8859-1 Vista page can be decoded inside Blood.
3. **`x-bw-now` request header** — the host shim adds the current epoch milliseconds to every worker request, so the pure worker can compute the Thursday-based cache TTLs without a clock.

## Differences from the Elysia version

- No Turso/libSQL database and no `/setup-db`: player name and handicap come from Vista on each request.
- The typeahead is a Blood island over the plain form instead of Datastar.
- The "Cargada" date is the real load date from AAG (the old code shifted evening loads to the next day).
- Non-numeric matrículas answer 404.
