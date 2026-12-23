// The product runtime, configured as on Render, sends less than 3 MB an hour to its database while idle. The free
// plan allows 5 GB a month and suspends the service beyond it (docs/ALERT-LIFECYCLE.md, "Traffic").
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { countingProxy, enableTls, freePort, loadBuild, perHour, renderEnv, seed } from "./idle-traffic.mjs";

const url = process.env.VIE_TEST_DATABASE_URL, container = process.env.VIE_TEST_PG_CONTAINER;
if (!url || !container) throw new Error("VIE_TEST_DATABASE_URL and VIE_TEST_PG_CONTAINER are required (see test/postgres/run-integration.sh).");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const LIMIT = 3_000_000;
/** Every timer runs 60 times faster, so a minute shows an hour of polling: the bytes counted are the hour's bytes. */
const SCALE = 60;

test("[IT01] an idle hour of the production runtime sends less than 3 MB, over verified TLS, and never starts the baseline job", async () => {
  const build = await loadBuild(ROOT);
  const login = await seed(build, url);
  const tls = enableTls(container, decodeURIComponent(new URL(url).username), new URL(url).pathname.slice(1));
  const proxy = await countingProxy(Number(new URL(url).port));
  const events = [];
  try {
    // An engine login is configured, as in production: only the flag keeps the baseline job off.
    const config = build.app.loadRuntimeConfig(renderEnv(url, proxy.port, login, tls.rootCertificate,
      { SPATIUM_PRODUCT_PORT: String(await freePort()), SPATIUM_ENGINE_DB_USER: "spatium_engine_fixture", SPATIUM_ENGINE_DB_PASSWORD: "fixture-engine-password-0123456789" }));
    assert.equal(config.sslMode, "verify-full");
    const runtime = build.app.startRuntime(config, (e, d) => events.push([e, d]), code => { throw new Error("runtime stopped: " + code); }, { timeScale: SCALE });
    try {
      await new Promise(r => setTimeout(r, 3000));
      const from = proxy.snapshot(), t0 = performance.now();
      await new Promise(r => setTimeout(r, 40_000));
      const r = perHour(from, proxy.snapshot(), (performance.now() - t0) * SCALE);
      console.log("idle traffic per hour: " + JSON.stringify(r));
      assert.ok(r.payloadOutBytes > 50_000, "the runtime is polling");
      assert.ok(r.wireOutBytes < LIMIT, `${r.wireOutBytes} bytes an hour leave the service, packet headers included`);
    } finally { await runtime.stop(); }
    const names = events.map(([e]) => e);
    assert.ok(names.includes("singleton_acquired"), names.join());
    assert.deepEqual(events.filter(([e]) => e === "loop_error"), []);
    assert.ok(names.includes("baseline_engine_disabled"));
    assert.deepEqual(names.filter(n => n === "baseline_engine_check" || n.startsWith("engine_child")), [], "no baseline child process");
  } finally { await proxy.close(); tls.remove(); await login.remove(); }
});
