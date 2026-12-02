import assert from "node:assert/strict";
import test from "node:test";

import {
  DENY_ALL,
  PublicationConfigError,
  RateLimiter,
  SHADOW_BANNER,
  createPublicationServer,
  loadPublicationConfig,
  staticTestAuthenticator
} from "../../apps/publication/dist/index.js";

const TOKEN = "t".repeat(40);
const SIGNAL = { publicId: "sg_" + "a".repeat(24), issuedAt: "2026-01-05T00:01:00.000Z", label: SHADOW_BANNER, outcome: "win" };

/** In-memory reader that records every call (to prove inputs are validated before they reach it). */
function fakeReader() {
  const calls = [];
  return {
    calls,
    verifyToken: async () => false,
    status: async () => ({ mode: "test_demo", asOf: "2026-02-01T00:00:00.000Z", publishedAt: "2026-02-01T00:00:00.000Z", signalCount: 1, snapshotCount: 0 }),
    methodology: async () => ({ label: SHADOW_BANNER }),
    listReports: async (...args) => { calls.push(["listReports", ...args]); return []; },
    report: async () => null,
    latestReports: async () => [],
    listSignals: async (...args) => { calls.push(["listSignals", ...args]); return [SIGNAL]; },
    signal: async id => (id === SIGNAL.publicId ? SIGNAL : null),
    dataQuality: async () => ({ signals: {}, reportLimitations: {} })
  };
}

async function withServer(options, fn) {
  const server = createPublicationServer({ rateLimiter: new RateLimiter({ windowMs: 60_000, maxRequests: 1000 }), ...options });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  try {
    await fn(base);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

const auth = { authorization: "Bearer " + TOKEN };

// 49
test("unauthorized viewers are denied; a missing authenticator denies everyone (fail closed)", async () => {
  const reader = fakeReader();
  await withServer({ reader, authenticator: staticTestAuthenticator(TOKEN) }, async base => {
    assert.equal((await fetch(base + "/api/v1/signals")).status, 401);
    assert.equal((await fetch(base + "/api/v1/signals", { headers: { authorization: "Bearer " + "x".repeat(40) } })).status, 401);
    assert.equal((await fetch(base + "/api/v1/signals", { headers: { authorization: "Basic abc" } })).status, 401);
    const ok = await fetch(base + "/api/v1/signals", { headers: auth });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.label, SHADOW_BANNER);
  });
  await withServer({ reader, authenticator: DENY_ALL }, async base => {
    assert.equal((await fetch(base + "/api/v1/overview", { headers: auth })).status, 401);
  });
});

// 51, 52
test("no administrative, write, order, position or exchange endpoint exists", async () => {
  await withServer({ reader: fakeReader(), authenticator: staticTestAuthenticator(TOKEN) }, async base => {
    for (const path of ["/admin", "/api/v1/admin", "/api/v1/orders", "/api/v1/positions", "/api/v1/settings", "/api/v1/watchlists",
      "/api/v1/policy", "/api/v1/publish", "/api/v1/exchange", "/api/v1/accounts", "/api/v2/signals", "/metrics", "/.env"]) {
      const res = await fetch(base + path, { headers: auth });
      assert.equal(res.status, 404, path);
    }
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      for (const path of ["/api/v1/signals", "/api/v1/reports", "/", "/api/v1/signals/" + SIGNAL.publicId]) {
        const res = await fetch(base + path, { method, headers: auth, ...(method === "POST" || method === "PUT" || method === "PATCH" ? { body: "{}" } : {}) });
        assert.equal(res.status, 405, method + " " + path);
        assert.equal(res.headers.get("allow"), "GET, HEAD");
      }
    }
  });
});

// 53
test("viewer input is validated: no injection, unknown parameters or unbounded queries reach the database", async () => {
  const reader = fakeReader();
  await withServer({ reader, authenticator: staticTestAuthenticator(TOKEN) }, async base => {
    const bad = [
      "/api/v1/signals?symbol=" + encodeURIComponent("BTC' OR 1=1 --"),
      "/api/v1/signals?venue=" + encodeURIComponent("binance;DROP TABLE x"),
      "/api/v1/signals?limit=100000",
      "/api/v1/signals?limit=0",
      "/api/v1/signals?limit=-1",
      "/api/v1/signals?cursor=" + encodeURIComponent("'; SELECT 1"),
      "/api/v1/signals?cursor=" + Buffer.from(JSON.stringify(["not-a-date", "sg_x"])).toString("base64url"),
      "/api/v1/signals?userId=1",
      "/api/v1/signals?symbol=BTCUSDT&symbol=ETHUSDT",
      "/api/v1/reports?kind=decade",
      "/api/v1/reports/month/" + encodeURIComponent("2026-13x"),
      "/api/v1/signals/" + encodeURIComponent("sg_' OR '1'='1")
    ];
    for (const path of bad) {
      const res = await fetch(base + path, { headers: auth });
      assert.ok([400, 404].includes(res.status), path + " → " + res.status);
      const text = await res.text();
      assert.ok(!/stack|Error:|at \//.test(text), "no internals leaked");
    }
    assert.equal(reader.calls.length, 0, "nothing invalid reached the reader");
    const ok = await fetch(base + "/api/v1/signals?symbol=BTCUSDT&venue=binance&limit=100", { headers: auth });
    assert.equal(ok.status, 200);
    assert.deepEqual(reader.calls.at(-1).slice(1, 3), [{ symbol: "BTCUSDT", venue: "binance" }, 100]);
    assert.equal((await fetch(base + "/api/v1/signals?" + "a=".repeat(1200), { headers: auth })).status, 414);
  });
});

test("rate limits apply per client and responses carry security headers", async () => {
  await withServer({ reader: fakeReader(), authenticator: staticTestAuthenticator(TOKEN), rateLimiter: new RateLimiter({ windowMs: 60_000, maxRequests: 3 }) }, async base => {
    const statuses = [];
    for (let i = 0; i < 5; i += 1) statuses.push((await fetch(base + "/api/v1/overview", { headers: auth })).status);
    assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
    const page = await fetch(base + "/");
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes("SHADOW / SIMULATED — NOT LIVE TRADING PERFORMANCE"));
    for (const header of ["content-security-policy", "x-content-type-options", "x-frame-options", "referrer-policy"]) assert.ok(page.headers.get(header), header);
    assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.equal(page.headers.get("access-control-allow-origin"), null, "no CORS");
  });
});

test("the dashboard never writes: its script only issues GET requests and inserts text safely", async () => {
  const { DASHBOARD_JS } = await import("../../apps/publication/dist/index.js");
  assert.ok(!/method:\s*"(POST|PUT|PATCH|DELETE)"/i.test(DASHBOARD_JS));
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/.test(DASHBOARD_JS));
  assert.match(DASHBOARD_JS, /method: "GET"/);
});

test("publication service is disabled by default and refuses test authentication in production", () => {
  assert.throws(() => loadPublicationConfig({}), PublicationConfigError);
  const base = { VIE_PUBLICATION_ENABLED: "true", VIE_PUBLICATION_DATABASE_URL: "postgres://reader@db/vie", VIE_DATABASE_SSL_MODE: "verify-full" };
  assert.equal(loadPublicationConfig(base).auth.kind, "database_viewer_grants");
  assert.equal(loadPublicationConfig(base).host, "127.0.0.1");
  assert.throws(() => loadPublicationConfig({ ...base, VIE_PUBLICATION_AUTH: "static_test_token", VIE_PUBLICATION_TEST_TOKEN: "x".repeat(40) }), /refused in production/);
  assert.throws(() => loadPublicationConfig({ ...base, VIE_DATABASE_SSL_MODE: "disable" }), /verify-full/);
  assert.equal(loadPublicationConfig({ ...base, VIE_PUBLICATION_ENVIRONMENT: "test", VIE_DATABASE_SSL_MODE: "disable", VIE_PUBLICATION_AUTH: "static_test_token", VIE_PUBLICATION_TEST_TOKEN: "x".repeat(40) }).auth.kind, "static_test_token");
});
