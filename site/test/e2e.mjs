// End-to-end checks for the built consulta de handicap worker (node 24, no dependencies).
// Default mode routes all upstream fetches to local fixtures; --live keeps the real fetch.
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const distWorker = path.resolve(here, "..", "dist", "worker");
const fixturesDir = path.resolve(here, "fixtures");
const LIVE = process.argv.includes("--live");
const STUB_CSS = "/* stub stylesheet */\n";
const STUB_WASM = "wasm stub\n";
const STUB_RUNTIME = "// blood-dom stub\n";
const STUB_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"></svg>\n';
const AAG_PREFIX = "https://www.aag.org.ar/cake/Usuarios/getTarjetas/";
const VISTA_URL = "http://www.vistagolf.com.ar/handicap/FiltroArg.asp";

async function loadWorker() {
  try {
    const mod = await import(pathToFileURL(path.join(distWorker, "index.js")).href);
    if (mod.default && typeof mod.default.fetch === "function") return mod.default;
  } catch {
    // Node cannot import .wasm as a module without flags; fall back to explicit compilation.
  }
  const { createWorker } = await import(pathToFileURL(path.join(distWorker, "blood-worker.js")).href);
  const wasm = await readFile(path.join(distWorker, "server.wasm"));
  const compiled = await WebAssembly.compile(wasm);
  return createWorker(compiled);
}

const env = {
  ASSETS: {
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/styles.css") {
        return new Response(STUB_CSS, { headers: { "content-type": "text/css; charset=utf-8" } });
      }
      if (url.pathname === "/favicon.ico") {
        return new Response("ico", { headers: { "content-type": "image/x-icon" } });
      }
      if (url.pathname === "/favicon.svg") {
        return new Response(STUB_SVG, { headers: { "content-type": "image/svg+xml" } });
      }
      if (url.pathname === "/robots.txt") {
        return new Response("User-Agent: *\nAllow: /\n", { headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      if (url.pathname === "/blood-dom.js") {
        return new Response(STUB_RUNTIME, { headers: { "content-type": "text/javascript; charset=utf-8" } });
      }
      if (url.pathname === "/app.wasm") {
        return new Response(STUB_WASM, { headers: { "content-type": "application/wasm" } });
      }
      return new Response("not found", { status: 404 });
    },
  },
};

const EXPECTED_CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'";

let failed = 0;
let passed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`not ok - ${name}: ${(e && e.message) || e}`);
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function deepEqual(a, b, label) {
  const sa = JSON.stringify(a);
  const sb = JSON.stringify(b);
  assert(sa === sb, `${label || "mismatch"}: got ${sa}, expected ${sb}`);
}

function assertSecurityHeaders(res) {
  assert(res.headers.get("x-content-type-options") === "nosniff", "missing X-Content-Type-Options: nosniff");
  assert(
    res.headers.get("referrer-policy") === "strict-origin-when-cross-origin",
    "missing Referrer-Policy",
  );
  assert(res.headers.get("cross-origin-opener-policy") === "same-origin", "missing COOP");
  assert(res.headers.get("content-security-policy") === EXPECTED_CSP, "CSP mismatch");
}

const worker = await loadWorker();

// ---------------------------------------------------------------------------
// Fixtures and JS oracles (independent re-implementations of the Blood parsers)
// ---------------------------------------------------------------------------

const fixtureBytes = async (name) => new Uint8Array(await readFile(path.join(fixturesDir, name)));
const aagBytes = await fixtureBytes("aag_100627.json");
const gomezBytes = await fixtureBytes("vista_gomez.html");
const vista100627Bytes = await fixtureBytes("vista_100627.html");
const vistaEmptyBytes = await fixtureBytes("vista_empty.html");

const ENTITIES = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  aacute: "á",
  eacute: "é",
  iacute: "í",
  oacute: "ó",
  uacute: "ú",
  Aacute: "Á",
  Eacute: "É",
  Iacute: "Í",
  Oacute: "Ó",
  Uacute: "Ú",
  ntilde: "ñ",
  Ntilde: "Ñ",
  uuml: "ü",
  ouml: "ö",
  auml: "ä",
  iuml: "ï",
  euml: "ë",
  iexcl: "¡",
  iquest: "¿",
};

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, body) => {
    if (body[0] === "#") {
      const cp =
        body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, body) ? ENTITIES[body] : m;
  });
}

function cellText(raw) {
  const stripped = raw.replace(/<[^>]*>/g, "");
  const decoded = decodeEntities(stripped);
  return decoded.replace(/[\s\u00a0]+/g, " ").trim();
}

function parseHandicapOracle(text) {
  const raw = text.replace(/,/g, ".");
  if (raw === "+50") return 54;
  if (raw.startsWith("+")) {
    if (raw.length <= 1) return null;
    const v = Number(raw.slice(1));
    return Number.isFinite(v) ? -v : null;
  }
  const v = Number(raw);
  return raw.length > 0 && Number.isFinite(v) ? v : null;
}

function tidyNameCommas(s) {
  return s.replace(/ ,/g, ",").replace(/,/g, ", ").replace(/\s+/g, " ").trim();
}

function parsePlayersOracle(bytes) {
  const html = new TextDecoder("windows-1252").decode(bytes);
  const marker = html.indexOf('id="table19"');
  if (marker === -1) return [];
  const end = html.indexOf("</table>", marker);
  const table = html.slice(marker, end === -1 ? html.length : end);
  const rows = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) => m[1]);
  const players = [];
  for (let i = 2; i < rows.length; i++) {
    const cells = [...rows[i].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => cellText(m[1]));
    if (cells.length < 4) continue;
    const digits = (cells[0].match(/\d+/g) || []).join("");
    if (!digits) continue;
    const handicap = parseHandicapOracle(cells[2]);
    if (handicap === null) continue;
    players.push({
      matricula: Number(digits),
      fullName: tidyNameCommas(cells[1].toLowerCase()),
      handicapIndex: handicap,
      clubName: cells[3].toLowerCase(),
    });
  }
  return players;
}

function parseCardsOracle(bytes) {
  const raw = JSON.parse(new TextDecoder("utf-8").decode(bytes));
  return raw.map((c, i) => {
    const clubRaw = String(c.NombreClub || "");
    const sep = clubRaw.indexOf(" - ");
    const clubName = (sep === -1 ? clubRaw : clubRaw.slice(sep + 3)).trim().toLowerCase();
    return {
      id: i,
      date: String(c.FechaTorneo || "").slice(0, 10),
      cargaDate: String(c.FechaCarga || "").slice(0, 10),
      clubName,
      diferencial: c.Diferencial,
      score: c.Score,
      adjusted: c.ScoreAjustado,
      courseRating: c.CourseRating,
      slope: c.SlopeRating,
      pcc: c.PCC,
      is9: c.TipoTarjeta === "9",
      processed: c.Procesado === true,
    };
  });
}

function selectBestOracle(cards) {
  const nine = cards.filter((c) => c.is9).map((c) => ({ diff: c.diferencial, id: c.id }));
  const sorted9 = [...nine].sort((a, b) => {
    if (a.diff < b.diff) return -1;
    if (a.diff > b.diff) return 1;
    return a.id - b.id;
  });
  const cands = [];
  for (let p = 0; p + 1 < sorted9.length; p += 2) {
    const a = sorted9[p];
    const b = sorted9[p + 1];
    cands.push({ key: a.diff + b.diff, minId: Math.min(a.id, b.id), ids: [a.id, b.id] });
  }
  for (const c of cards) {
    if (!c.is9) cands.push({ key: c.diferencial, minId: c.id, ids: [c.id] });
  }
  const used = new Set();
  const out = [];
  for (let k = 0; k < 8 && k < cands.length; k++) {
    let best = -1;
    for (let i = 0; i < cands.length; i++) {
      if (used.has(i)) continue;
      if (best === -1) {
        best = i;
        continue;
      }
      const a = cands[i];
      const b = cands[best];
      if (a.key < b.key || (a.key === b.key && a.minId < b.minId)) best = i;
    }
    if (best === -1) break;
    used.add(best);
    for (const id of cands[best].ids) out.push(id);
  }
  return out;
}

function buildRowsOracle(cards, todas) {
  const processed = cards.filter((c) => c.processed);
  const unprocessed = cards.filter((c) => !c.processed);
  const last20 = processed.slice(0, 20);
  const selected = new Set(last20.length > 0 ? selectBestOracle(last20) : []);
  const rows = [];
  for (const c of unprocessed) {
    rows.push({ card: c, cls: "row-next", historica: false });
  }
  processed.forEach((c, idx) => {
    if (idx < 20) {
      rows.push({ card: c, cls: selected.has(c.id) ? "row-best" : "", historica: false });
    } else if (todas) {
      rows.push({ card: c, cls: "row-old", historica: true });
    }
  });
  return { rows, selectedIds: [...selected].sort((a, b) => a - b) };
}

function fmtTrim(x) {
  const s = Number(x).toFixed(1);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
}

function tableRows(html) {
  const tbody = html.match(/<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i);
  if (!tbody) return [];
  return [...tbody[1].matchAll(/<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi)].map((m) => {
    const classMatch = m[1].match(/class="([^"]*)"/);
    const idMatch = m[1].match(/id="([^"]*)"/);
    return {
      classes: classMatch ? classMatch[1].split(/\s+/).filter(Boolean) : [],
      id: idMatch ? idMatch[1] : null,
      html: m[2],
    };
  });
}

const oraclePlayers = parsePlayersOracle(gomezBytes);
const oracleCards = parseCardsOracle(aagBytes);

// ---------------------------------------------------------------------------
// Default mode: fixture router that records every upstream request
// ---------------------------------------------------------------------------

if (!LIVE) {
  const router = { aag: "ok", vista: "ok" };
  let upstream = [];

  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url || String(input);
    const method = String(init.method || "GET").toUpperCase();
    const headers = {};
    if (init.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    }
    let body = "";
    if (init.body != null) {
      body = typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body);
    }
    upstream.push({ url, method, headers, body });

    if (url.startsWith(AAG_PREFIX)) {
      if (router.aag === "throw") throw new Error("aag unreachable");
      if (router.aag === "500") return new Response("upstream error", { status: 500 });
      const m = url.slice(AAG_PREFIX.length);
      const payload = m === "100627" ? aagBytes : new TextEncoder().encode("[]");
      return new Response(payload, { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === VISTA_URL) {
      if (router.vista === "throw") throw new Error("vista unreachable");
      if (router.vista === "500") return new Response("upstream error", { status: 500 });
      let payload = vistaEmptyBytes;
      if (body === "TxtNroMatricula=100627") payload = vista100627Bytes;
      else if (body === "TxtApellido=Gomez") payload = gomezBytes;
      else if (body === "TxtApellido=pe%F1a") payload = gomezBytes;
      return new Response(payload, { status: 200, headers: { "content-type": "text/html; charset=iso-8859-1" } });
    }
    throw new Error(`unexpected upstream request: ${method} ${url}`);
  };

  async function call(pathname, init) {
    upstream = [];
    const res = await worker.fetch(new Request(`https://handicap.example${pathname}`, init), env);
    const body = await res.text();
    return { res, body, reqs: [...upstream] };
  }

  async function withNow(ms, fn) {
    const original = Date.now;
    Date.now = () => ms;
    try {
      return await fn();
    } finally {
      Date.now = original;
    }
  }

  await check("GET / returns 200 text/html", async () => {
    const { res } = await call("/");
    assert(res.status === 200, `status ${res.status}`);
    const ct = res.headers.get("content-type") || "";
    assert(ct.toLowerCase().startsWith("text/html"), `content-type ${ct}`);
  });

  await check("GET / contains header, island form and main message", async () => {
    const { body } = await call("/");
    assert(
      /<link rel="icon" href="\/favicon\.svg\?v=[0-9a-f]{10}" type="image\/svg\+xml" sizes="any">/.test(body),
      "missing versioned SVG favicon link",
    );
    assert(/<link rel="icon" href="\/favicon\.ico\?v=[0-9a-f]{10}" sizes="48x48">/.test(body), "missing versioned ico favicon link");
    assert(/<link rel="stylesheet" href="\/styles\.css\?v=[0-9a-f]{10}">/.test(body), "missing versioned stylesheet link");
    assert(body.includes('<html lang="es">'), "missing lang=es");
    assert(body.includes("<title>Consulta de handicap</title>"), "missing title");
    assert(body.includes("<nav"), "missing nav");
    assert(body.includes('href="/"') && body.includes("Consulta de hándicap"), "missing header link text");
    assert(body.includes('data-bw-island="player-chooser"'), "missing island wrapper");
    assert(/data-bw-src="\/app\.wasm\?v=[0-9a-f]{10}"/.test(body), "missing versioned island src");
    assert(body.includes('data-bw-on="load"'), "missing island trigger");
    assert(body.includes('method="get"') && body.includes('action="/"'), "missing search form");
    assert(body.includes('class="chooser-input"') && body.includes('name="q"'), "missing search input");
    assert(body.includes('placeholder="Matrícula o apellido"'), "missing search placeholder");
    assert(body.includes('autocomplete="off"'), "missing input autocomplete");
    assert(body.includes('role="combobox"') && body.includes('aria-controls="player-results"'), "missing combobox aria");
    assert(body.includes('aria-expanded="false"'), "missing collapsed aria-expanded");
    assert(!body.includes("<button"), "unexpected submit button");
    assert(!body.includes("Buscar"), "unexpected Buscar button label");
    assert(body.includes('id="player-results"') && body.includes('class="chooser-results"'), "missing results panel");
    assert(body.includes("Elija un jugador para consultar sus últimas 20 tarjetas."), "missing main message");
    assert(body.includes('id="tarjetas-loader"'), "missing tarjetas-loader placeholder");
    assert(body.includes("Cargando tarjetas del jugador..."), "missing loader text");
    assert(
      /<script type="module" src="\/blood-dom\.js\?v=[0-9a-f]{10}"><\/script>/.test(body),
      "missing versioned blood-dom module script",
    );
    assert(!body.includes("__bw_q"), "unexpected inline island script");
    assert(!body.includes("<script>"), "unexpected inline script tag");
  });

  await check("GET / sets CSP and security headers", async () => {
    const { res } = await call("/");
    assertSecurityHeaders(res);
  });

  await check("view transitions are declared on every page and cards add types:tarjetas", async () => {
    const home = await call("/");
    assert(home.body.includes("@view-transition{navigation:auto}"), "missing home view-transition rule");
    const cards = await call("/tarjetas/100627");
    assert(cards.res.status === 200, `cards status ${cards.res.status}`);
    assert(cards.body.includes("@view-transition{navigation:auto;types:tarjetas}"), "missing tarjetas view-transition rule");
    assert(cards.body.includes("types:tarjetas"), "missing tarjetas view-transition type");
  });

  await check("cards page uses responsive table markup and home has no Buscar", async () => {
    const home = await call("/");
    assert(!home.body.includes("Buscar"), "home page should not contain Buscar");
    assert(!home.body.includes("<button"), "home page should not contain a button");
    const cards = await call("/tarjetas/100627");
    assert(cards.res.status === 200, `cards status ${cards.res.status}`);
    assert(cards.body.includes('class="card-extra"'), "missing card-extra span");
    assert(cards.body.includes('class="num col-extra"'), "missing col-extra class");
    assert(cards.body.includes('class="date"'), "missing date cell class");
    assert(cards.body.includes('class="num score"'), "missing score cell class");
    assert(cards.body.includes('class="num dif"'), "missing dif cell class");
    assert(cards.body.includes('<th class="num">Score (ajustado)</th>'), "missing plain Score header");
    assert(cards.body.includes(">Diferencial Ajustado</th>"), "missing plain Diferencial header");
    assert(!cards.body.includes("th-score"), "unexpected th-score span");
    assert(!cards.body.includes("th-full"), "unexpected th-full span");
    assert(!cards.body.includes("th-short"), "unexpected th-short span");
    assert(cards.body.includes('class="club-name"'), "missing club-name span");
    assert(cards.body.includes('class="legend-item"'), "missing legend-item wrapper");
    const results = await call("/?q=Gomez");
    assert(results.res.status === 200, `results status ${results.res.status}`);
    assert(results.body.includes('class="result-name"'), "missing result-name span");
    assert(results.body.includes('class="result-hcp"'), "missing result-hcp span");
    assert(results.body.includes('class="result-club"'), "missing result-club span");
  });

  await check("GET /styles.css serves the stub asset with cache header", async () => {
    const { res, body } = await call("/styles.css");
    assert(res.status === 200, `status ${res.status}`);
    assert(body === STUB_CSS, `unexpected body ${JSON.stringify(body)}`);
    assert(
      res.headers.get("cache-control") === "public, max-age=60, must-revalidate",
      `cache-control ${res.headers.get("cache-control")}`,
    );
    assert(
      res.headers.get("cdn-cache-control") === "public, max-age=3600, stale-while-revalidate=86400",
      `cdn-cache-control ${res.headers.get("cdn-cache-control")}`,
    );
    assertSecurityHeaders(res);
  });

  await check("GET /blood-dom.js serves the stub asset with cache header", async () => {
    const { res, body } = await call("/blood-dom.js");
    assert(res.status === 200, `status ${res.status}`);
    assert(body === STUB_RUNTIME, `unexpected body ${JSON.stringify(body)}`);
    assert(
      res.headers.get("cache-control") === "public, max-age=60, must-revalidate",
      `cache-control ${res.headers.get("cache-control")}`,
    );
    assert(
      res.headers.get("cdn-cache-control") === "public, max-age=3600, stale-while-revalidate=86400",
      `cdn-cache-control ${res.headers.get("cdn-cache-control")}`,
    );
    assertSecurityHeaders(res);
  });

  await check("GET /app.wasm serves the stub asset with cache header", async () => {
    const { res, body } = await call("/app.wasm");
    assert(res.status === 200, `status ${res.status}`);
    assert(body === STUB_WASM, `unexpected body ${JSON.stringify(body)}`);
    assert(
      res.headers.get("cache-control") === "public, max-age=60, must-revalidate",
      `cache-control ${res.headers.get("cache-control")}`,
    );
    assert(
      res.headers.get("cdn-cache-control") === "public, max-age=3600, stale-while-revalidate=86400",
      `cdn-cache-control ${res.headers.get("cdn-cache-control")}`,
    );
    assertSecurityHeaders(res);
  });

  await check("GET /favicon.svg serves the stub asset with cache header", async () => {
    const { res, body } = await call("/favicon.svg");
    assert(res.status === 200, `status ${res.status}`);
    assert(body === STUB_SVG, `unexpected body ${JSON.stringify(body)}`);
    assert(
      res.headers.get("cache-control") === "public, max-age=60, must-revalidate",
      `cache-control ${res.headers.get("cache-control")}`,
    );
    assert(
      res.headers.get("cdn-cache-control") === "public, max-age=3600, stale-while-revalidate=86400",
      `cdn-cache-control ${res.headers.get("cdn-cache-control")}`,
    );
    assertSecurityHeaders(res);
  });

  await check("versioned asset URLs are served immutable", async () => {
    const cases = [
      ["/styles.css", STUB_CSS],
      ["/favicon.ico", "ico"],
      ["/favicon.svg", STUB_SVG],
      ["/blood-dom.js", STUB_RUNTIME],
      ["/app.wasm", STUB_WASM],
    ];
    for (const [p, expected] of cases) {
      const { res, body } = await call(`${p}?v=abc1234567`);
      assert(res.status === 200, `${p} status ${res.status}`);
      assert(body === expected, `${p} unexpected body ${JSON.stringify(body)}`);
      assert(
        res.headers.get("cache-control") === "public, max-age=31536000, immutable",
        `${p} cache-control ${res.headers.get("cache-control")}`,
      );
      assert(
        res.headers.get("cdn-cache-control") === null,
        `${p} unexpected cdn-cache-control ${res.headers.get("cdn-cache-control")}`,
      );
      assertSecurityHeaders(res);
    }
  });

  await check("GET /nope returns 404 with the not-found message", async () => {
    const { res, body } = await call("/nope");
    assert(res.status === 404, `status ${res.status}`);
    const ct = res.headers.get("content-type") || "";
    assert(ct.toLowerCase().startsWith("text/html"), `content-type ${ct}`);
    assert(body.includes("Página no encontrada"), "missing not-found message");
    assert(body.includes("<nav"), "missing shared layout header");
    assert(res.headers.get("cache-control") === "no-store", `cache-control ${res.headers.get("cache-control")}`);
    assertSecurityHeaders(res);
  });

  await check("HEAD / returns 200 with an empty body", async () => {
    const { res, body } = await call("/", { method: "HEAD" });
    assert(res.status === 200, `status ${res.status}`);
    const ct = res.headers.get("content-type") || "";
    assert(ct.toLowerCase().startsWith("text/html"), `content-type ${ct}`);
    assert(body === "", `expected empty body, got ${body.length} bytes`);
    assertSecurityHeaders(res);
  });

  // 1
  await check("1. /?q=Gomez searches Vista and renders the decoded results", async () => {
    const { res, body, reqs } = await call("/?q=Gomez");
    assert(res.status === 200, `status ${res.status}`);
    assert(reqs.length === 1, `expected 1 upstream request, got ${reqs.length}`);
    const up = reqs[0];
    assert(up.method === "POST", `upstream method ${up.method}`);
    assert(up.url === VISTA_URL, `upstream url ${up.url}`);
    assert(up.body === "TxtApellido=Gomez", `upstream body ${up.body}`);
    assert(
      (up.headers["content-type"] || "").includes("application/x-www-form-urlencoded"),
      `upstream content-type ${up.headers["content-type"]}`,
    );
    assert(body.includes('href="/tarjetas/100627"'), "missing link to 100627");
    assert(body.includes("gomez, roberto juan"), "missing gomez name");
    assert(body.includes("peña") && body.includes("josé"), "entities were not decoded");
    assert(body.includes("(54)"), "missing +50 mapped to 54");
    assert(body.includes("(-1.2)"), "missing +1,2 mapped to -1.2");
    const linkIds = [...body.matchAll(/href="\/tarjetas\/(\d+)"/g)].map((m) => Number(m[1]));
    assert(linkIds.length === oraclePlayers.length, `link count ${linkIds.length} != oracle ${oraclePlayers.length}`);
    deepEqual(linkIds, oraclePlayers.map((p) => p.matricula), "result link order");
  });

  // 1b
  await check("1b. /?q=pe%C3%B1a sends the ISO-8859-1 form body to Vista and renders 200", async () => {
    const { res, body, reqs } = await call("/?q=pe%C3%B1a");
    assert(res.status === 200, `status ${res.status}`);
    assert(reqs.length === 1, `expected 1 upstream request, got ${reqs.length}`);
    assert(reqs[0].method === "POST", `upstream method ${reqs[0].method}`);
    assert(reqs[0].url === VISTA_URL, `upstream url ${reqs[0].url}`);
    assert(reqs[0].body === "TxtApellido=pe%F1a", `upstream body ${reqs[0].body}`);
    assert(body.includes("Matrícula") || body.includes('href="/tarjetas/100627"'), "missing rendered results");
  });

  // 2
  await check("2. /api/find-players?searchString=Gomez returns the oracle JSON list", async () => {
    const { res, body, reqs } = await call("/api/find-players?v=abc1234567&searchString=Gomez");
    assert(res.status === 200, `status ${res.status}`);
    const ct = res.headers.get("content-type") || "";
    assert(ct.toLowerCase().startsWith("application/json"), `content-type ${ct}`);
    const parsed = JSON.parse(body);
    deepEqual(parsed, oraclePlayers, "API players");
    assert(reqs.length === 1, `expected 1 upstream request, got ${reqs.length}`);
    assert(reqs[0].body === "TxtApellido=Gomez", `upstream body ${reqs[0].body}`);
  });

  // 3
  await check("3. /api/find-players?searchString=ab returns [] with no upstream call", async () => {
    const { res, body, reqs } = await call("/api/find-players?v=abc1234567&searchString=ab");
    assert(res.status === 200, `status ${res.status}`);
    deepEqual(JSON.parse(body), [], "empty API result");
    assert(reqs.length === 0, `expected no upstream requests, got ${reqs.length}`);
  });

  // 4
  await check("4. /tarjetas/100627 renders the cards page with the oracle best eight", async () => {
    const { res, body, reqs } = await call("/tarjetas/100627");
    assert(res.status === 200, `status ${res.status}`);
    assert(reqs.length === 2, `expected 2 upstream requests, got ${reqs.length}`);
    assert(reqs[0].method === "GET" && reqs[0].url === `${AAG_PREFIX}100627`, `AAG request ${reqs[0].method} ${reqs[0].url}`);
    assert(reqs[1].method === "POST" && reqs[1].url === VISTA_URL, `Vista request ${reqs[1].method} ${reqs[1].url}`);
    assert(reqs[1].body === "TxtNroMatricula=100627", `Vista body ${reqs[1].body}`);
    assert(body.includes("Matrícula 100627."), "missing matricula");
    assert(body.includes("gomez, roberto juan"), "missing player name");
    assert(body.includes("Hándicap Index: 27.1 (hasta el 24 de diciembre)"), "missing handicap line");
    assert(body.includes('href="/tarjetas/100627?todas=1#historica-0"'), "missing historic toggle link");

    const oracle = buildRowsOracle(oracleCards, false);
    assert(oracle.rows.length === 22, `oracle rows ${oracle.rows.length}`);
    const rendered = tableRows(body);
    assert(rendered.length === 22, `body rows ${rendered.length}, expected 22`);
    const nextCount = rendered.filter((r) => r.classes.includes("row-next")).length;
    assert(nextCount === 2, `row-next count ${nextCount}, expected 2`);
    const bestPositions = [];
    rendered.forEach((r, i) => {
      if (r.classes.includes("row-best")) bestPositions.push(i);
    });
    const renderedBestIds = bestPositions.map((pos) => oracle.rows[pos].card.id).sort((a, b) => a - b);
    assert(oracle.selectedIds.length === 8, `oracle selected ${oracle.selectedIds.length}`);
    deepEqual(renderedBestIds, oracle.selectedIds, "row-best card ids");
    for (let i = 0; i < oracle.rows.length; i++) {
      const expectedCls = oracle.rows[i].cls;
      if (expectedCls) {
        assert(rendered[i].classes.includes(expectedCls), `row ${i} expected class ${expectedCls}, got ${rendered[i].classes.join(" ")}`);
      }
      assert(!rendered[i].classes.includes("row-old"), `row ${i} should not be historical`);
      const card = oracle.rows[i].card;
      const extra = `Calif. ${fmtTrim(card.courseRating)} · Slope ${Math.round(card.slope)}`;
      assert(rendered[i].html.includes('class="card-extra"'), `row ${i} missing card-extra`);
      assert(rendered[i].html.includes(extra), `row ${i} missing card-extra text ${JSON.stringify(extra)}`);
    }
  });

  // 5
  await check("5. /tarjetas/100627?todas=1 shows historical rows and the hide link", async () => {
    const { res, body } = await call("/tarjetas/100627?todas=1");
    assert(res.status === 200, `status ${res.status}`);
    const rendered = tableRows(body);
    assert(rendered.length === 24, `body rows ${rendered.length}, expected 24`);
    assert(rendered.some((r) => r.id === "historica-0"), "missing historica-0 row id");
    assert(body.includes('id="historica-0"'), 'missing id="historica-0"');
    assert(body.includes('href="/tarjetas/100627"'), "missing hide link href");
    assert(body.includes("Ocultar históricas"), "missing Ocultar históricas link");
    assert(!body.includes("Ver históricas"), "unexpected Ver históricas link");
    const oldCount = rendered.filter((r) => r.classes.includes("row-old")).length;
    assert(oldCount === 2, `row-old count ${oldCount}, expected 2`);
  });

  // 6
  await check("6. /tarjetas/abc returns 404 with the not-found message and no upstream call", async () => {
    const { res, body, reqs } = await call("/tarjetas/abc");
    assert(res.status === 404, `status ${res.status}`);
    assert(body.includes("No se encontró ningún jugador con la matrícula abc"), "missing not-found message");
    assert(reqs.length === 0, `expected no upstream requests, got ${reqs.length}`);
  });

  // 7
  await check("7. /tarjetas/999 returns 200 with the empty cards message", async () => {
    const { res, body } = await call("/tarjetas/999");
    assert(res.status === 200, `status ${res.status}`);
    assert(body.includes("No se encontraron tarjetas para matrícula 999"), "missing empty cards message");
  });

  // 8
  await check("8a. AAG 500 returns 502 error page with no-store", async () => {
    router.aag = "500";
    try {
      const { res, body } = await call("/tarjetas/100627");
      assert(res.status === 502, `status ${res.status}`);
      assert(
        body.includes("Hubo un error al buscar las tarjetas de este jugador. Intente más tarde."),
        "missing cards error message",
      );
      assert(res.headers.get("cache-control") === "no-store", `cache-control ${res.headers.get("cache-control")}`);
      assertSecurityHeaders(res);
    } finally {
      router.aag = "ok";
    }
  });

  await check("8b. AAG fetch throwing returns 502 error page with no-store", async () => {
    router.aag = "throw";
    try {
      const { res, body } = await call("/tarjetas/100627");
      assert(res.status === 502, `status ${res.status}`);
      assert(
        body.includes("Hubo un error al buscar las tarjetas de este jugador. Intente más tarde."),
        "missing cards error message",
      );
      assert(res.headers.get("cache-control") === "no-store", `cache-control ${res.headers.get("cache-control")}`);
    } finally {
      router.aag = "ok";
    }
  });

  await check("8c. Vista 500 on search renders the search-failure notice with no-store", async () => {
    router.vista = "500";
    try {
      const { res, body } = await call("/?q=Gomez");
      assert(res.status === 200, `status ${res.status}`);
      assert(body.includes("No se pudo realizar la búsqueda. Intente más tarde."), "missing search failure notice");
      assert(res.headers.get("cache-control") === "no-store", `cache-control ${res.headers.get("cache-control")}`);
    } finally {
      router.vista = "ok";
    }
  });

  await check("8d. Vista 500 on the player step still renders the cards page", async () => {
    router.vista = "500";
    try {
      const { res, body } = await call("/tarjetas/100627");
      assert(res.status === 200, `status ${res.status}`);
      assert(body.includes("Matrícula 100627."), "missing matricula");
      assert(tableRows(body).length === 22, "expected 22 body rows");
    } finally {
      router.vista = "ok";
    }
  });

  // 9
  await check("9. cache headers follow the next-Thursday TTL", async () => {
    const WED = Date.parse("2026-12-30T12:00:00Z");
    const THU2 = Date.parse("2026-12-31T02:00:00Z");
    const THU5 = Date.parse("2026-12-31T05:00:00Z");

    await withNow(WED, async () => {
      let r = await call("/");
      assert(
        r.res.headers.get("cache-control") === "public, max-age=0, must-revalidate",
        `home cache-control ${r.res.headers.get("cache-control")}`,
      );
      assert(
        r.res.headers.get("cdn-cache-control") === "public, max-age=57600",
        `home cdn-cache-control ${r.res.headers.get("cdn-cache-control")}`,
      );
      r = await call("/tarjetas/100627");
      assert(
        r.res.headers.get("cache-control") === "public, max-age=0, must-revalidate",
        `cards cache-control ${r.res.headers.get("cache-control")}`,
      );
      assert(
        r.res.headers.get("cdn-cache-control") === "public, max-age=57600, stale-while-revalidate=57600",
        `cards cdn-cache-control ${r.res.headers.get("cdn-cache-control")}`,
      );
      r = await call("/api/find-players?searchString=Gomez");
      assert(
        r.res.headers.get("cache-control") === "public, max-age=300",
        `api cache-control ${r.res.headers.get("cache-control")}`,
      );
      assert(
        r.res.headers.get("cdn-cache-control") === "public, max-age=300",
        `api cdn-cache-control ${r.res.headers.get("cdn-cache-control")}`,
      );
    });

    await withNow(THU2, async () => {
      const r = await call("/");
      assert(
        r.res.headers.get("cdn-cache-control") === "public, max-age=7200",
        `thursday 02:00 cdn-cache-control ${r.res.headers.get("cdn-cache-control")}`,
      );
    });

    await withNow(THU5, async () => {
      const r = await call("/");
      assert(
        r.res.headers.get("cdn-cache-control") === "public, max-age=601200",
        `thursday 05:00 cdn-cache-control ${r.res.headers.get("cdn-cache-control")}`,
      );
    });
  });

  // 10
  await check("10. HEAD /tarjetas/100627 returns 200 with an empty body", async () => {
    const { res, body } = await call("/tarjetas/100627", { method: "HEAD" });
    assert(res.status === 200, `status ${res.status}`);
    const ct = res.headers.get("content-type") || "";
    assert(ct.toLowerCase().startsWith("text/html"), `content-type ${ct}`);
    assert(body === "", `expected empty body, got ${body.length} bytes`);
    assert(
      (res.headers.get("cdn-cache-control") || "").includes("stale-while-revalidate="),
      `missing cards cache header: ${res.headers.get("cdn-cache-control")}`,
    );
    assertSecurityHeaders(res);
  });

  // 11
  await check("11. /tarjetas/100627? redirects to the clean cards URL with no upstream fetch", async () => {
    const { res, reqs } = await call("/tarjetas/100627?");
    assert(res.status === 301, `status ${res.status}`);
    assert(res.headers.get("location") === "/tarjetas/100627", `location ${res.headers.get("location")}`);
    assert(reqs.length === 0, `expected no upstream requests, got ${reqs.length}`);
    const followed = await call("/tarjetas/100627");
    assert(followed.res.status === 200, `followed status ${followed.res.status}`);
    assert(followed.body.includes("Matrícula 100627."), "followed page is not the cards page");
    assert(followed.reqs.length === 2, `expected 2 upstream requests, got ${followed.reqs.length}`);
  });

  // 12
  await check("12. /? redirects to the home URL with no upstream fetch", async () => {
    const { res, reqs } = await call("/?");
    assert(res.status === 301, `status ${res.status}`);
    assert(res.headers.get("location") === "/", `location ${res.headers.get("location")}`);
    assert(reqs.length === 0, `expected no upstream requests, got ${reqs.length}`);
  });
}

// ---------------------------------------------------------------------------
// --live mode: real fetch against the upstream services
// ---------------------------------------------------------------------------

if (LIVE) {
  await check("live: /tarjetas/100627 renders the cards page", async () => {
    const res = await worker.fetch(new Request("https://handicap.example/tarjetas/100627"), env);
    const body = await res.text();
    console.log(`live /tarjetas/100627 -> status ${res.status}, ${body.length} bytes`);
    console.log(`  contains "Matrícula 100627": ${body.includes("Matrícula 100627")}`);
    assert(res.status === 200, `status ${res.status}`);
    assert(body.includes("Matrícula 100627"), "missing Matrícula 100627");
  });

  await check("live: /api/find-players?searchString=Gomez returns more than 100 players", async () => {
    const res = await worker.fetch(new Request("https://handicap.example/api/find-players?searchString=Gomez"), env);
    const text = await res.text();
    const data = JSON.parse(text);
    console.log(`live /api/find-players -> status ${res.status}, ${Array.isArray(data) ? data.length : "non-array"} players`);
    if (Array.isArray(data)) {
      console.log(`  first entries: ${JSON.stringify(data.slice(0, 3))}`);
    }
    assert(res.status === 200, `status ${res.status}`);
    assert(Array.isArray(data), "response is not a JSON array");
    assert(data.length > 100, `expected more than 100 players, got ${data.length}`);
  });

  await check("live: /api/find-players?searchString=pe%C3%B1a returns more than 50 players", async () => {
    const res = await worker.fetch(new Request("https://handicap.example/api/find-players?searchString=pe%C3%B1a"), env);
    const text = await res.text();
    const data = JSON.parse(text);
    console.log(`live /api/find-players?searchString=pe%C3%B1a -> status ${res.status}, ${Array.isArray(data) ? data.length : "non-array"} players`);
    if (Array.isArray(data)) {
      console.log(`  first entries: ${JSON.stringify(data.slice(0, 2))}`);
    }
    assert(res.status === 200, `status ${res.status}`);
    assert(Array.isArray(data), "response is not a JSON array");
    assert(data.length > 50, `expected more than 50 players, got ${data.length}`);
  });

  await check("live: /api/find-players?searchString=n%C3%BA%C3%B1ez answers 200 with a JSON array", async () => {
    const res = await worker.fetch(new Request("https://handicap.example/api/find-players?searchString=n%C3%BA%C3%B1ez"), env);
    const text = await res.text();
    const data = JSON.parse(text);
    console.log(`live /api/find-players?searchString=n%C3%BA%C3%B1ez -> status ${res.status}, ${Array.isArray(data) ? data.length : "non-array"} players`);
    if (Array.isArray(data)) {
      console.log(`  first entries: ${JSON.stringify(data.slice(0, 2))}`);
    }
    assert(res.status === 200, `status ${res.status}`);
    assert(Array.isArray(data), "response is not a JSON array");
  });

  await check("live: /api/find-players?searchString=mu%C3%B1oz returns more than 50 players", async () => {
    const res = await worker.fetch(new Request("https://handicap.example/api/find-players?searchString=mu%C3%B1oz"), env);
    const text = await res.text();
    const data = JSON.parse(text);
    console.log(`live /api/find-players?searchString=mu%C3%B1oz -> status ${res.status}, ${Array.isArray(data) ? data.length : "non-array"} players`);
    if (Array.isArray(data)) {
      console.log(`  first entries: ${JSON.stringify(data.slice(0, 2))}`);
    }
    assert(res.status === 200, `status ${res.status}`);
    assert(Array.isArray(data), "response is not a JSON array");
    assert(data.length > 50, `expected more than 50 players, got ${data.length}`);
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
