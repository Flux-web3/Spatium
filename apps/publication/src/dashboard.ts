/**
 * Read-only VIE Bot Performance dashboard (static assets, no framework).
 * It only issues GET requests to /api/v1 with the viewer token held in
 * sessionStorage; every value is inserted with textContent / DOM APIs.
 * Chart colours: the validated reference palette (blue series / blue–red
 * polarity), checked for CVD separation and contrast in light and dark.
 */
export const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>VIE Bot Performance — SHADOW / SIMULATED</title>
<link rel="stylesheet" href="/assets/dashboard.css">
</head>
<body>
<header class="banner" role="banner">
  <strong>SHADOW / SIMULATED — NOT LIVE TRADING PERFORMANCE</strong>
  <span id="mode-note" class="mode"></span>
</header>
<main class="viz-root">
  <h1>VIE Bot Performance</h1>
  <p class="sub">Every eligible bot-generated forward-shadow signal, whether or not anyone followed it. Hypothetical candle-model fills; not market fills, not advice.</p>
  <form id="auth" class="auth" autocomplete="off">
    <label for="token">Viewer token</label>
    <input id="token" type="password" spellcheck="false" required minlength="16" maxlength="256">
    <button type="submit">Open</button>
    <button type="button" id="signout">Forget token</button>
    <span id="auth-status" role="status"></span>
  </form>
  <nav class="tabs" role="tablist">
    <button role="tab" data-tab="overview" aria-selected="true">Overview</button>
    <button role="tab" data-tab="reports">Reports</button>
    <button role="tab" data-tab="signals">Signals</button>
    <button role="tab" data-tab="quality">Data quality</button>
    <button role="tab" data-tab="method">Methodology</button>
  </nav>
  <section id="overview" class="panel"></section>
  <section id="reports" class="panel" hidden>
    <div class="filters">
      <label>Period <select id="kind"><option value="daily">Daily</option><option value="iso_week">ISO week</option><option value="month" selected>Month</option><option value="quarter">Quarter</option><option value="year">Year</option></select></label>
      <label>View <select id="view"><option value="independent">Per-signal (independent)</option><option value="portfolio">Benchmark portfolio</option></select></label>
    </div>
    <div id="period-chart" class="chart"></div>
    <div id="report-list"></div>
    <div id="report-detail"></div>
  </section>
  <section id="signals" class="panel" hidden>
    <div class="filters">
      <label>Symbol <input id="f-symbol" maxlength="30" pattern="[A-Z0-9]{2,30}"></label>
      <label>Venue <select id="f-venue"><option value="">All</option><option>binance</option><option>bybit</option></select></label>
      <label>Product <select id="f-product"><option value="">All</option><option value="spot">Spot</option><option value="linear_perpetual">Linear perpetual</option></select></label>
      <label>Timeframe <select id="f-timeframe"><option value="">All</option><option>1d</option><option>4h</option></select></label>
      <label>Outcome <select id="f-outcome"><option value="">All</option><option>win</option><option>loss</option><option>breakeven</option><option>open</option><option value="not_filled">not filled</option><option value="closed_net_unavailable">closed (net unavailable)</option></select></label>
      <button type="button" id="f-apply">Apply</button>
    </div>
    <div id="signal-list"></div>
    <button type="button" id="more" hidden>Load more</button>
    <div id="signal-detail"></div>
  </section>
  <section id="quality" class="panel" hidden></section>
  <section id="method" class="panel" hidden></section>
  <div id="tooltip" class="tooltip" role="tooltip" hidden></div>
</main>
<script type="module" src="/assets/dashboard.js"></script>
</body>
</html>
`;

export const DASHBOARD_CSS = `
.viz-root, body { color-scheme: light;
  --surface-1:#ffffff; --page:#f9f9f9; --text-primary:#191919; --text-secondary:#666666;
  --grid:#e7e7e7; --axis:#c2c2c2; --series-1:#257de0; --pos:#257de0; --neg:#ec4647; --neutral:#efefef; --border:rgba(11,11,11,0.10); }
@media (prefers-color-scheme: dark) {
  :root:where(:not([data-theme="light"])) body, :root:where(:not([data-theme="light"])) .viz-root { color-scheme: dark;
    --surface-1:#191919; --page:#0b0b0b; --text-primary:#efefef; --text-secondary:#9c9c9c;
    --grid:#303030; --axis:#474747; --series-1:#338ced; --pos:#338ced; --neg:#eb6263; --neutral:#383838; --border:rgba(255,255,255,0.10); }
}
* { box-sizing: border-box; }
body { margin:0; font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; background: var(--page); color: var(--text-primary); }
.banner { position: sticky; top:0; z-index:5; display:flex; gap:12px; align-items:center; padding:10px 20px; background:#2b2b2b; color:#ffffff; letter-spacing:.02em; }
.banner .mode { font-weight:600; color:#fbb315; }
main { max-width:1180px; margin:0 auto; padding:16px 20px 64px; }
h1 { margin:8px 0 4px; font-size:22px; }
h2 { font-size:16px; margin:20px 0 8px; }
.sub { color: var(--text-secondary); margin:0 0 12px; }
.auth, .filters { display:flex; flex-wrap:wrap; gap:10px; align-items:center; margin:10px 0; }
input, select, button { font: inherit; padding:5px 8px; border:1px solid var(--axis); border-radius:6px; background: var(--surface-1); color: var(--text-primary); }
button { cursor:pointer; }
.tabs { display:flex; gap:4px; border-bottom:1px solid var(--axis); margin:14px 0; }
.tabs button { border:none; border-bottom:2px solid transparent; border-radius:0; background:none; }
.tabs button[aria-selected="true"] { border-bottom-color: var(--series-1); font-weight:600; }
.panel { background: var(--surface-1); border:1px solid var(--border); border-radius:10px; padding:16px; }
.grid2 { display:grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap:16px; }
.card { border:1px solid var(--border); border-radius:8px; padding:12px; }
.card h3 { margin:0 0 6px; font-size:14px; }
.badge { display:inline-block; padding:1px 7px; border-radius:10px; border:1px solid var(--axis); font-size:12px; color: var(--text-secondary); margin:2px 4px 2px 0; }
.badge.warn { border-color:#f18a59; }
table { border-collapse: collapse; width:100%; font-variant-numeric: tabular-nums; }
th, td { text-align:left; padding:5px 8px; border-bottom:1px solid var(--grid); vertical-align: top; }
th { color: var(--text-secondary); font-weight:600; }
td.num { text-align:right; }
tr.clickable { cursor:pointer; }
tr.clickable:hover { background: var(--neutral); }
.muted { color: var(--text-secondary); }
.chart { margin:8px 0 16px; }
.chart svg { display:block; width:100%; height:auto; }
.tooltip { position:fixed; pointer-events:none; background: var(--surface-1); color: var(--text-primary); border:1px solid var(--border); border-radius:6px; padding:6px 8px; font-size:12px; box-shadow:0 2px 8px rgba(0,0,0,.15); }
dl.kv { display:grid; grid-template-columns: max-content 1fr; gap:2px 12px; margin:0; }
dl.kv dt { color: var(--text-secondary); }
@media (forced-colors: active) { .chart path, .chart rect { forced-color-adjust: auto; } }
`;

export const DASHBOARD_JS = `
const $ = id => document.getElementById(id);
const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  for (const c of children) node.append(c instanceof Node ? c : document.createTextNode(c === null || c === undefined ? "—" : String(c)));
  return node;
};
const svgEl = (tag, attrs = {}) => { const n = document.createElementNS("http://www.w3.org/2000/svg", tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); return n; };
const TOKEN_KEY = "vie-viewer-token";
let token = sessionStorage.getItem(TOKEN_KEY) || "";
let signalCursor = null;

async function api(path) {
  if (!token) throw new Error("Enter a viewer token.");
  const res = await fetch(path, { method: "GET", headers: { authorization: "Bearer " + token }, credentials: "omit", cache: "no-store" });
  if (res.status === 401) throw new Error("Access denied: the token is invalid, expired or revoked.");
  if (res.status === 429) throw new Error("Too many requests; wait a minute.");
  if (!res.ok) throw new Error("Request failed (" + res.status + ").");
  return res.json();
}

const pct = v => v === null || v === undefined ? "unavailable" : (Number(v) * 100).toFixed(2) + "%";
const num = (v, d = 2) => v === null || v === undefined ? "unavailable" : Number(v).toLocaleString(undefined, { maximumFractionDigits: d });
const kv = pairs => { const dl = el("dl", { class: "kv" }); for (const [k, v] of pairs) dl.append(el("dt", {}, k), el("dd", {}, v)); return dl; };
const badges = list => { const span = el("span"); for (const b of list || []) span.append(el("span", { class: "badge" + (/unavailable|insufficient|not_configured|partial|synthetic|test/.test(b) ? " warn" : "") }, b.replaceAll("_", " "))); return span; };

function showError(target, error) { target.replaceChildren(el("p", { role: "alert" }, error.message)); }

// ---------------------------------------------------------------- overview
async function loadOverview() {
  const panel = $("overview");
  try {
    const data = await api("/api/v1/overview");
    $("mode-note").textContent = data.publicationMode === "test_demo" ? "TEST / SYNTHETIC DATA — not a bot track record" : "";
    if (data.status !== "published") { panel.replaceChildren(el("p", {}, "No performance has been published yet. Nothing is shown until a sanitized publication exists.")); return; }
    const p = data.publication;
    const cards = el("div", { class: "grid2" });
    for (const r of data.latestReports) cards.append(reportCard(r));
    panel.replaceChildren(
      kv([["Publication mode", p.mode], ["Data as of", p.asOf], ["Last updated", p.publishedAt], ["Published signals", p.signalCount], ["Report snapshots", p.snapshotCount]]),
      el("h2", {}, "Latest period per report type"), cards);
  } catch (e) { showError(panel, e); }
}

function reportCard(r) {
  const ind = r.independent, port = r.portfolio;
  const card = el("div", { class: "card" });
  card.append(el("h3", {}, r.periodKind.replace("_", " ") + " " + r.periodLabel + (r.partial ? " (partial, cutoff " + r.cutoff + ")" : "")));
  card.append(badges([...(r.limitations || []), "sample: " + r.sampleAdequacy]));
  card.append(el("h3", {}, "Per-signal (independent, normalised)"));
  card.append(kv([["Basis", ind.basis], ["Completed / open", ind.completed + " / " + ind.open], ["Win rate", pct(ind.winRate)],
    ["Expectancy (net)", pct(ind.expectancy)], ["Profit factor (net)", ind.profitFactor === null ? "unavailable" : num(ind.profitFactor)],
    ["Gross expectancy", pct(ind.grossExpectancy)], ["Streaks (win/loss/current)", ind.longestWinningStreak + " / " + ind.longestLosingStreak + " / " + ind.currentStreak]]));
  card.append(el("h3", {}, "Benchmark portfolio"));
  card.append(port.status === "completed"
    ? kv([["Policy", port.policyId + "@" + port.policyVersion + (port.mode !== "official" ? " (TEST POLICY)" : "")], ["Period return", pct(port.periodReturn)],
        ["Max drawdown", pct(port.maxDrawdownInPeriod)], ["Realized net", num(port.realizedNetPnl) + " " + (port.currency || "")], ["Open positions", port.openPositionsAtCutoff]])
    : el("p", { class: "muted" }, "Not configured: the benchmark capital, sizing and limits await owner approval, so no monetary portfolio figures exist."));
  return card;
}

// ---------------------------------------------------------------- reports
async function loadReports() {
  const kind = $("kind").value;
  const list = $("report-list");
  try {
    const data = await api("/api/v1/reports?kind=" + encodeURIComponent(kind) + "&limit=100");
    const items = data.items;
    drawPeriodBars(items.slice().reverse(), $("view").value);
    const table = el("table", {}, el("thead", {}, el("tr", {}, ...["Period", "Partial", "Completed", "Win rate", "Basis", "Net return Σ", "Gross return Σ", "Portfolio", "Sample"].map(h => el("th", {}, h)))));
    const body = el("tbody");
    for (const r of items) {
      const row = el("tr", { class: "clickable", tabindex: 0 },
        el("td", {}, r.periodLabel), el("td", {}, r.partial ? "yes" : "no"), el("td", { class: "num" }, r.independent.completed),
        el("td", { class: "num" }, pct(r.independent.winRate)), el("td", {}, r.independent.basis), el("td", { class: "num" }, pct(r.independent.netReturnSum)),
        el("td", { class: "num" }, pct(r.independent.grossReturnSum)), el("td", {}, r.portfolio.status), el("td", {}, r.sampleAdequacy));
      row.addEventListener("click", () => showReport(r));
      row.addEventListener("keydown", e => { if (e.key === "Enter") showReport(r); });
      body.append(row);
    }
    table.append(body);
    list.replaceChildren(items.length === 0 ? el("p", {}, "No published reports of this type.") : table);
  } catch (e) { showError(list, e); }
}

function showReport(r) {
  const target = $("report-detail");
  const f = r.funnel;
  const funnel = kv([["Qualified (issued)", f.qualified], ["Pending entry", f.pendingEntry], ["Triggered", f.triggered], ["Missed (entry not executable)", f.missed],
    ["No-fill", f.noFill], ["Expired", f.expired], ["Invalidated", f.invalidated], ["Cancelled", f.cancelled], ["Open at cutoff", f.openAtCutoff],
    ["Closed in period", f.closedInPeriod], ["Suppressed / rejected", JSON.stringify(f.suppressedOrRejected)],
    ["Portfolio partially filled", f.portfolioPartiallyFilled === null ? "not configured" : f.portfolioPartiallyFilled],
    ["Skipped by portfolio capacity/policy", f.portfolioSkipped === null ? "not configured" : f.portfolioSkipped],
    ["Observations / developing", "not produced by current strategies"]]);
  const parts = [el("h2", {}, "Report " + r.periodKind + " " + r.periodLabel + " — revision " + r.revision), badges(r.limitations), el("h3", {}, "Signal funnel"), funnel, reportCard(r)];
  if (r.portfolio.status === "completed" && r.portfolio.equityCurve.length > 1) {
    const chart = el("div", { class: "chart" });
    parts.push(el("h3", {}, "Benchmark portfolio equity (" + (r.portfolio.currency || "") + ")"), chart);
    target.replaceChildren(...parts);
    drawEquity(chart, r.portfolio.equityCurve);
  } else {
    target.replaceChildren(...parts);
  }
  target.append(el("h3", {}, "Model versions"), kv(Object.entries(r.versions)), el("p", { class: "muted" }, "Content hash " + r.contentHash));
}

/** Diverging bars per period (blue = positive, red = negative) with a zero baseline, hover tooltip and table fallback. */
function drawPeriodBars(items, view) {
  const host = $("period-chart");
  const value = r => view === "portfolio" ? (r.portfolio.status === "completed" ? r.portfolio.periodReturn : null)
    : (r.independent.netReturnSum ?? r.independent.grossReturnSum);
  const points = items.map(r => ({ label: r.periodLabel, v: value(r), basis: view === "portfolio" ? "portfolio" : (r.independent.netReturnSum !== null ? "net" : "gross only") }))
    .filter(p => p.v !== null && p.v !== undefined);
  if (points.length === 0) { host.replaceChildren(el("p", { class: "muted" }, view === "portfolio" ? "Benchmark portfolio not configured: no portfolio returns to chart." : "No completed results to chart.")); return; }
  const W = 1100, H = 240, L = 56, R = 12, T = 12, B = 28;
  const vals = points.map(p => Number(p.v));
  const max = Math.max(0, ...vals), min = Math.min(0, ...vals);
  const span = (max - min) || 1;
  const y = v => T + (max - v) / span * (H - T - B);
  const band = (W - L - R) / points.length;
  const svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": "Return per period (" + view + ")" });
  for (const t of [max, 0, min]) {
    svg.append(svgEl("line", { x1: L, x2: W - R, y1: y(t), y2: y(t), stroke: t === 0 ? "var(--axis)" : "var(--grid)", "stroke-width": 1 }));
    const label = svgEl("text", { x: L - 6, y: y(t) + 4, "text-anchor": "end", "font-size": 11, fill: "var(--text-secondary)" }); label.textContent = (t * 100).toFixed(1) + "%"; svg.append(label);
  }
  points.forEach((p, i) => {
    const v = Number(p.v), x = L + i * band + 1, w = Math.max(1, band - 2);
    const top = Math.min(y(v), y(0)), h = Math.max(1, Math.abs(y(v) - y(0)));
    const rect = svgEl("rect", { x, y: top, width: w, height: h, rx: Math.min(4, w / 2), fill: v >= 0 ? "var(--pos)" : "var(--neg)" });
    const hit = svgEl("rect", { x: L + i * band, y: T, width: band, height: H - T - B, fill: "transparent" });
    hit.addEventListener("mousemove", ev => tip(ev, p.label + ": " + (v * 100).toFixed(2) + "% (" + p.basis + ")"));
    hit.addEventListener("mouseleave", hideTip);
    svg.append(rect, hit);
  });
  const caption = el("p", { class: "muted" }, "Blue: positive, red: negative. " + (view === "portfolio" ? "Benchmark portfolio period return." : "Sum of per-signal returns closed in each period (normalised quantity; net when complete, otherwise gross)."));
  host.replaceChildren(svg, caption);
}

/** Single-series equity line with crosshair tooltip. */
function drawEquity(host, curve) {
  const W = 1100, H = 260, L = 70, R = 12, T = 12, B = 28;
  const xs = curve.map(p => Date.parse(p.at)), ys = curve.map(p => Number(p.equity));
  // Pad the value domain so a flat (or near-flat) curve sits mid-chart instead of on an edge.
  const lo = Math.min(...ys), hi = Math.max(...ys), pad = Math.max((hi - lo) * 0.1, Math.abs(hi) * 0.005, 1);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = lo - pad, y1 = hi + pad;
  const sx = t => L + (t - x0) / ((x1 - x0) || 1) * (W - L - R), sy = v => T + (y1 - v) / ((y1 - y0) || 1) * (H - T - B);
  const svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": "Benchmark portfolio equity curve" });
  for (const v of [y0, (y0 + y1) / 2, y1]) {
    svg.append(svgEl("line", { x1: L, x2: W - R, y1: sy(v), y2: sy(v), stroke: "var(--grid)", "stroke-width": 1 }));
    const t = svgEl("text", { x: L - 6, y: sy(v) + 4, "text-anchor": "end", "font-size": 11, fill: "var(--text-secondary)" }); t.textContent = num(v, 0); svg.append(t);
  }
  svg.append(svgEl("path", { d: curve.map((p, i) => (i ? "L" : "M") + sx(xs[i]).toFixed(1) + " " + sy(ys[i]).toFixed(1)).join(" "), fill: "none", stroke: "var(--series-1)", "stroke-width": 2, "stroke-linejoin": "round" }));
  const cross = svgEl("line", { y1: T, y2: H - B, stroke: "var(--axis)", "stroke-width": 1, visibility: "hidden" });
  const dot = svgEl("circle", { r: 4, fill: "var(--series-1)", stroke: "var(--surface-1)", "stroke-width": 2, visibility: "hidden" });
  const hit = svgEl("rect", { x: L, y: T, width: W - L - R, height: H - T - B, fill: "transparent" });
  hit.addEventListener("mousemove", ev => {
    const box = svg.getBoundingClientRect(); const mx = (ev.clientX - box.left) / box.width * W;
    let best = 0; for (let i = 1; i < xs.length; i++) if (Math.abs(sx(xs[i]) - mx) < Math.abs(sx(xs[best]) - mx)) best = i;
    cross.setAttribute("x1", sx(xs[best])); cross.setAttribute("x2", sx(xs[best])); cross.setAttribute("visibility", "visible");
    dot.setAttribute("cx", sx(xs[best])); dot.setAttribute("cy", sy(ys[best])); dot.setAttribute("visibility", "visible");
    tip(ev, curve[best].at.slice(0, 16).replace("T", " ") + " UTC — equity " + num(ys[best]));
  });
  hit.addEventListener("mouseleave", () => { cross.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); hideTip(); });
  svg.append(cross, dot, hit);
  host.replaceChildren(svg);
}

function tip(ev, text) { const t = $("tooltip"); t.textContent = text; t.hidden = false; t.style.left = (ev.clientX + 12) + "px"; t.style.top = (ev.clientY + 12) + "px"; }
function hideTip() { $("tooltip").hidden = true; }

// ---------------------------------------------------------------- signals
function signalQuery() {
  const q = new URLSearchParams({ limit: "50" });
  for (const [id, key] of [["f-symbol", "symbol"], ["f-venue", "venue"], ["f-product", "product"], ["f-timeframe", "timeframe"], ["f-outcome", "outcome"]]) {
    const v = $(id).value.trim(); if (v) q.set(key, id === "f-symbol" ? v.toUpperCase() : v);
  }
  if (signalCursor) q.set("cursor", signalCursor);
  return "/api/v1/signals?" + q.toString();
}

async function loadSignals(append = false) {
  const list = $("signal-list");
  if (!append) { signalCursor = null; list.replaceChildren(); }
  try {
    const data = await api(signalQuery());
    let table = list.querySelector("table");
    if (!table) {
      table = el("table", {}, el("thead", {}, el("tr", {}, ...["Issued (UTC)", "Strategy", "Venue", "Product", "Symbol", "TF", "State", "Outcome", "Net return", "Gross return", "R", "Net"].map(h => el("th", {}, h)))), el("tbody"));
      list.append(table);
    }
    const body = table.querySelector("tbody");
    for (const s of data.items) {
      const row = el("tr", { class: "clickable", tabindex: 0 }, el("td", {}, s.issuedAt.slice(0, 16).replace("T", " ")), el("td", {}, s.strategyId + "@" + s.strategyVersion),
        el("td", {}, s.venue), el("td", {}, s.productType), el("td", {}, s.symbol), el("td", {}, s.timeframe), el("td", {}, s.lifecycleState), el("td", {}, s.outcome),
        el("td", { class: "num" }, pct(s.netReturn)), el("td", { class: "num" }, pct(s.grossReturn)), el("td", { class: "num" }, s.rMultiple === null ? "—" : num(s.rMultiple)), el("td", {}, s.netCompleteness));
      row.addEventListener("click", () => showSignal(s));
      row.addEventListener("keydown", e => { if (e.key === "Enter") showSignal(s); });
      body.append(row);
    }
    if (!append && data.items.length === 0) list.replaceChildren(el("p", {}, "No published signals match."));
    signalCursor = data.nextCursor; $("more").hidden = !signalCursor;
  } catch (e) { showError(list, e); }
}

function showSignal(s) {
  $("signal-detail").replaceChildren(el("h2", {}, "Signal " + s.publicId), el("p", { class: "muted" }, s.label), badges(s.flags),
    kv(Object.entries(s).filter(([k]) => !["flags", "label"].includes(k)).map(([k, v]) => [k, v === null ? "—" : String(v)])));
}

// ---------------------------------------------------------------- quality & methodology
async function loadQuality() {
  const panel = $("quality");
  try {
    const d = (await api("/api/v1/data-quality")).dataQuality;
    const parts = [el("h2", {}, "Signal data-quality and completeness")];
    for (const [group, counts] of Object.entries(d.signals)) parts.push(el("h3", {}, group), kv(Object.entries(counts)));
    parts.push(el("h2", {}, "Report limitations (count of published snapshots)"), kv(Object.entries(d.reportLimitations)));
    panel.replaceChildren(...parts);
  } catch (e) { showError(panel, e); }
}

async function loadMethod() {
  const panel = $("method");
  try {
    const m = (await api("/api/v1/methodology")).methodology || {};
    panel.replaceChildren(el("h2", {}, "Methodology"), kv(Object.entries(m).map(([k, v]) => [k, String(v)])));
  } catch (e) { showError(panel, e); }
}

// ---------------------------------------------------------------- wiring
const loaders = { overview: loadOverview, reports: loadReports, signals: () => loadSignals(false), quality: loadQuality, method: loadMethod };
function select(tab) {
  for (const b of document.querySelectorAll(".tabs button")) b.setAttribute("aria-selected", String(b.dataset.tab === tab));
  for (const p of document.querySelectorAll(".panel")) p.hidden = p.id !== tab;
  loaders[tab]();
}
for (const b of document.querySelectorAll(".tabs button")) b.addEventListener("click", () => select(b.dataset.tab));
$("kind").addEventListener("change", loadReports);
$("view").addEventListener("change", loadReports);
$("f-apply").addEventListener("click", () => loadSignals(false));
$("more").addEventListener("click", () => loadSignals(true));
$("auth").addEventListener("submit", e => { e.preventDefault(); token = $("token").value.trim(); sessionStorage.setItem(TOKEN_KEY, token); $("token").value = ""; $("auth-status").textContent = "Token set for this tab."; select("overview"); });
$("signout").addEventListener("click", () => { token = ""; sessionStorage.removeItem(TOKEN_KEY); $("auth-status").textContent = "Token forgotten."; });
if (token) select("overview"); else $("overview").replaceChildren(el("p", {}, "Enter a viewer token to load the shared track record."));
`;
