#!/usr/bin/env node
// Measure what an idle product runtime sends to its database, in real time (docs/ALERT-LIFECYCLE.md, "Traffic").
// Disposable PostgreSQL only: the target schemas are dropped and rebuilt, so any host but 127.0.0.1 is refused.
//
//   VIE_TEST_DATABASE_URL=postgres://…@127.0.0.1:port/db VIE_TEST_PG_CONTAINER=name \
//     node scripts/ops/measure-idle-traffic.mjs [--root <checkout>] [--seconds 600] [--warmup 20]
import path from "node:path";
import { fileURLToPath } from "node:url";
import { countingProxy, enableTls, freePort, loadBuild, perHour, renderEnv, seed } from "../../test/integration/idle-traffic.mjs";

const arg = (n, d) => { const i = process.argv.indexOf(n); return i < 0 ? d : process.argv[i + 1]; };
const url = new URL(process.env.VIE_TEST_DATABASE_URL ?? "postgres://missing");
const container = process.env.VIE_TEST_PG_CONTAINER ?? "";
if (url.hostname !== "127.0.0.1" || container === "") throw new Error("VIE_TEST_DATABASE_URL must point to a disposable server on 127.0.0.1, and VIE_TEST_PG_CONTAINER must name its container.");
const seconds = Number(arg("--seconds", "600")), warmup = Number(arg("--warmup", "20"));
const build = await loadBuild(path.resolve(arg("--root", path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."))));

const login = await seed(build, url.href);
const tls = enableTls(container, decodeURIComponent(url.username), url.pathname.slice(1));
const proxy = await countingProxy(Number(url.port));
const events = {};
try {
  const config = build.app.loadRuntimeConfig(renderEnv(url.href, proxy.port, login, tls.rootCertificate, { SPATIUM_PRODUCT_PORT: String(await freePort()) }));
  const runtime = build.app.startRuntime(config, e => { events[e] = (events[e] ?? 0) + 1; }, code => { console.error("runtime stopped: " + code); process.exit(1); });
  await new Promise(r => setTimeout(r, warmup * 1000));
  const from = proxy.snapshot(), t0 = Date.now();
  await new Promise(r => setTimeout(r, seconds * 1000));
  const result = perHour(from, proxy.snapshot(), Date.now() - t0);
  await runtime.stop();
  console.log(JSON.stringify({ root: path.basename(build.root), seconds, perHour: result, wireOutMBPerHour: Number((result.wireOutBytes / 1e6).toFixed(3)), events }));
} finally {
  await proxy.close(); tls.remove(); await login.remove();
}
