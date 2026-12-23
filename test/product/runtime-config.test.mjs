// The product runtime's startup guards (apps/product/src/config.ts). Fixture values only: the token and
// secrets below are syntactically valid fakes and never reach Telegram.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { engineEnv, ENGINE_RETRY_AFTER_MS, ENGINE_STALE_RUN_MS, loadRuntimeConfig, ProductConfigError, shouldStartEngine } from "../../apps/product/dist/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const dir = mkdtempSync(path.join(tmpdir(), "spatium-config-"));
const file = (name, value) => { const p = path.join(dir, name); writeFileSync(p, value + "\n", { mode: 0o600 }); return p; };
const TOKEN = "123456789:AAFixtureTokenForTestsOnly_notReal0123";
const SECRET = "fixture-webhook-secret-not-real-0123456789";
const DB = "postgres://fixture_app:fixture-password@db.example.invalid:5432/spatium_telegram_test";
const base = () => ({ SPATIUM_PRODUCT_ENABLED: "true", SPATIUM_PRODUCT_ENVIRONMENT: "telegram_test", SPATIUM_PRODUCT_DATABASE_URL_FILE: file("db", DB), VIE_DATABASE_SSL_MODE: "require",
  SPATIUM_BOT_TOKEN_FILE: file("token", TOKEN), SPATIUM_WEBHOOK_SECRET_FILE: file("secret", SECRET), SPATIUM_MINIAPP_URL: "https://spatium-test.example.invalid/" });
const refused = (env, pattern) => assert.throws(() => loadRuntimeConfig(env), e => e instanceof ProductConfigError && pattern.test(e.message));

test("[P-CFG-01] the runtime stays disabled unless SPATIUM_PRODUCT_ENABLED=true", () => {
  for (const v of [undefined, "", "false", "1", "TRUE", "yes"]) refused({ ...base(), SPATIUM_PRODUCT_ENABLED: v }, /disabled/u);
});

test("[P-CFG-02] telegram_test: secrets come from files (database URL included), are validated, and are never optional", () => {
  const c = loadRuntimeConfig(base());
  assert.deepEqual([c.product.environment, c.product.botToken, c.webhookSecret, c.databaseUrl, c.trustProxy, c.product.publicationRights, c.host],
    ["telegram_test", TOKEN, SECRET, DB, false, false, "127.0.0.1"]);
  refused({ ...base(), SPATIUM_BOT_TOKEN_FILE: undefined }, /required outside the test environment/u);
  refused({ ...base(), SPATIUM_WEBHOOK_SECRET_FILE: undefined }, /required outside the test environment/u);
  refused({ ...base(), SPATIUM_BOT_TOKEN_FILE: file("bad-token", "not-a-token") }, /invalid format/u);
  refused({ ...base(), SPATIUM_WEBHOOK_SECRET_FILE: file("short", "too-short-0123") }, /32-256/u);
  refused({ ...base(), SPATIUM_PRODUCT_DATABASE_URL_FILE: undefined }, /DATABASE_URL/u);
  refused({ ...base(), SPATIUM_PRODUCT_DATABASE_URL_FILE: file("bad-db", "mysql://x") }, /postgres/u);
  refused({ ...base(), SPATIUM_MINIAPP_URL: "http://spatium-test.example.invalid/" }, /https/u);
  refused({ ...base(), SPATIUM_PRODUCT_ENVIRONMENT: "preview" }, /production, staging, telegram_test or test/u);
  refused({ ...base(), VIE_DATABASE_SSL_MODE: undefined }, /SSL_MODE/u);
});

test("[P-CFG-03] production defaults: the environment defaults to production and requires verify-full TLS to the database", () => {
  const env = { ...base(), SPATIUM_PRODUCT_ENVIRONMENT: undefined };
  refused(env, /verify-full/u);
  const runtime = loadRuntimeConfig({ ...env, VIE_DATABASE_SSL_MODE: "verify-full" });
  assert.equal(runtime.product.environment, "production");
  assert.equal(runtime.product.freeActiveDelaySeconds, 0, "Free active signals are immediate by default");
});

const PARTS = { SPATIUM_PRODUCT_DATABASE_URL_FILE: undefined, SPATIUM_PRODUCT_DB_HOST: "aws-0-eu-central-1.pooler.supabase.com", SPATIUM_PRODUCT_DB_PORT: "5432",
  SPATIUM_PRODUCT_DB_NAME: "postgres", SPATIUM_PRODUCT_DB_USER: "spatium_app.abcdefghijklmnopqrst" };
const CA = file("ca.pem", readFileSync(path.join(ROOT, "deploy/supabase/prod-ca-2021.crt"), "utf8").trim());
const production = () => ({ ...base(), ...PARTS, SPATIUM_PRODUCT_DB_PASSWORD_FILE: file("pw", "p@ss/word+with:reserved#chars"), SPATIUM_PRODUCT_ENVIRONMENT: "production",
  VIE_DATABASE_SSL_MODE: "verify-full", VIE_DATABASE_SSL_ROOT_CERT_PATH: CA });

test("[P-CFG-04] production on Supabase: URL assembled from parts (pooler user, reserved characters encoded), pinned CA, proxy hops, release locks", () => {
  const c = loadRuntimeConfig(production());
  const u = new URL(c.databaseUrl);
  assert.deepEqual([u.hostname, u.port, u.pathname, decodeURIComponent(u.username), decodeURIComponent(u.password)],
    ["aws-0-eu-central-1.pooler.supabase.com", "5432", "/postgres", "spatium_app.abcdefghijklmnopqrst", "p@ss/word+with:reserved#chars"]);
  assert.ok(c.sslRootCertificate?.includes("BEGIN CERTIFICATE"));
  assert.deepEqual([c.product.commercialRelease, c.product.publicationRights, c.proxyHops], [false, false, 1]);
  assert.equal(loadRuntimeConfig({ ...production(), SPATIUM_COMMERCIAL_RELEASE_AUTHORIZED: "true", SPATIUM_TRUST_PROXY_HOPS: "2" }).product.commercialRelease, true);
  refused({ ...production(), SPATIUM_TRUST_PROXY_HOPS: "0" }, /HOPS/u);
  refused({ ...production(), VIE_DATABASE_SSL_ROOT_CERT_PATH: file("not-pem", "hello") }, /PEM/u);
  refused({ ...production(), SPATIUM_PRODUCT_DATABASE_URL_FILE: file("db2", DB) }, /either/u);
  refused({ ...production(), SPATIUM_PRODUCT_DB_USER: "Spatium App" }, /must all be set/u);
  refused({ ...production(), SPATIUM_PRODUCT_DB_PASSWORD_FILE: undefined }, /must all be set/u);
  refused({ ...production(), VIE_DATABASE_SSL_MODE: "require" }, /verify-full/u);
  // Staging can neither sell nor publish, and never runs without TLS.
  const staging = { ...production(), SPATIUM_PRODUCT_ENVIRONMENT: "staging" };
  refused({ ...staging, SPATIUM_COMMERCIAL_RELEASE_AUTHORIZED: "true" }, /never sells/u);
  refused({ ...staging, SPATIUM_PUBLICATION_RIGHTS_APPROVED: "true" }, /never publishes/u);
  refused({ ...staging, VIE_DATABASE_SSL_MODE: "disable" }, /require or verify-full/u);
  // Provider-generated base64 webhook secrets are normalized to Telegram's secret_token alphabet.
  // Edge intake (free hosting): no webhook secret on the web service; the Edge Function URL is validated.
  const edge = { ...production(), SPATIUM_WEBHOOK_SECRET_FILE: undefined, SPATIUM_WEBHOOK_INTAKE: "edge" };
  const e = loadRuntimeConfig({ ...edge, SPATIUM_WEBHOOK_URL: "https://xvlahjereqrwamjhnqhc.supabase.co/functions/v1/telegram-webhook" });
  assert.deepEqual([e.webhookIntake, e.webhookSecret, e.webhookUrl], ["edge", null, "https://xvlahjereqrwamjhnqhc.supabase.co/functions/v1/telegram-webhook"]);
  refused({ ...edge, SPATIUM_WEBHOOK_SECRET_FILE: file("edge-secret", SECRET) }, /not used with SPATIUM_WEBHOOK_INTAKE=edge/u);
  refused({ ...edge, SPATIUM_WEBHOOK_INTAKE: "poll" }, /edge or direct/u);
  for (const bad of ["http://x.supabase.co/functions/v1/telegram-webhook", "https://x.supabase.co/functions/v1/other", "https://x.supabase.co:8443/functions/v1/telegram-webhook", "https://x.supabase.co/functions/v1/telegram-webhook?a=1"]) {
    refused({ ...edge, SPATIUM_WEBHOOK_URL: bad }, /SPATIUM_WEBHOOK_URL/u);
  }
  refused({ ...production(), SPATIUM_WEBHOOK_URL: "https://x.supabase.co/functions/v1/telegram-webhook" }, /only with SPATIUM_WEBHOOK_INTAKE=edge/u);
  refused({ ...edge, SPATIUM_BOT_TOKEN_FILE: undefined }, /SPATIUM_BOT_TOKEN is required/u);
  const b64 = "ab+cd/ef".repeat(5) + "==";
  assert.equal(loadRuntimeConfig({ ...production(), SPATIUM_WEBHOOK_SECRET_FILE: file("b64", b64) }).webhookSecret, "ab-cd_ef".repeat(5));
});

test("[P-CFG-05] render.yaml: Render Free, production, one instance, edge intake, no secret values, every commercial lock off, publication unlocked by the owner, every key read by the runtime", () => {
  const text = readFileSync(path.join(ROOT, "render.yaml"), "utf8");
  const entries = [...text.matchAll(/- key: ([A-Z0-9_]+)\n\s+(value|sync|generateValue): (.+)/gu)].map(m => ({ key: m[1], kind: m[2], value: m[3].replace(/^"|"$/gu, "") }));
  const vars = Object.fromEntries(entries.map(e => [e.key, e]));
  assert.match(text, /numInstances: 1\n/u);
  assert.match(text, /dockerCommand: node apps\/product\/dist\/main\.js\n/u);
  assert.equal(vars.SPATIUM_PRODUCT_ENVIRONMENT.value, "production");
  assert.equal(vars.VIE_DATABASE_SSL_MODE.value, "verify-full");
  assert.equal(vars.SPATIUM_PUBLICATION_RIGHTS_APPROVED.value, "true", "publication unlocked by the owner (Stage 12)");
  assert.equal(vars.SPATIUM_COMMERCIAL_RELEASE_AUTHORIZED.value, "false");
  assert.equal(vars.SPATIUM_FREE_ACTIVE_DELAY_SECONDS.value, "0", "production does not delay Free active signals");
  assert.equal(vars.DATABASE_URL, undefined, "the web service never holds the database owner's credentials");
  for (const k of ["SPATIUM_BOT_TOKEN", "SPATIUM_PRODUCT_DB_PASSWORD", "SPATIUM_PRODUCT_DB_USER", "SPATIUM_PRODUCT_DB_HOST"]) assert.equal(vars[k].kind, "sync", k + " is entered in the dashboard");
  // Free plan only: no paid plan, disk, worker, cron or database service; deploys only after CI passes.
  assert.match(text, /\n    plan: free\n/u);
  assert.equal((text.match(/plan:/gu) ?? []).length, 1, "exactly one service, on the free plan");
  for (const paid of [/plan: (starter|standard|pro)/u, /\bdisk:/u, /type: (worker|cron|pserv)/u, /databases:/u, /preDeployCommand/u]) assert.doesNotMatch(text, paid);
  // Owner decision: auto-deploy stays on, and always behind CI, which is where an unsafe deploy is stopped.
  assert.match(text, /autoDeployTrigger: checksPass\n/u);
  assert.doesNotMatch(text, /autoDeployTrigger: "?(commit|off)/u, "never off, never before the checks");
  assert.doesNotMatch(text, /\bautoDeploy:/u, "no legacy auto-deploy switch");
  assert.equal((text.match(/^ +autoDeployTrigger:/gmu) ?? []).length, 1, "exactly one deploy trigger, on the one service");
  // Everything else Render reads is pinned, so an edit cannot quietly alter the build or the runtime.
  for (const [k, v] of [["region", "frankfurt"], ["branch", "main"], ["runtime", "docker"], ["dockerfilePath", "./Dockerfile"],
    ["dockerCommand", "node apps/product/dist/main.js"], ["healthCheckPath", "/api/app/v1/health"], ["numInstances", "1"]]) {
    assert.match(text, new RegExp("\\n    " + k + ": " + v.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&") + "\\n", "u"), k);
  }
  const ignored = /buildFilter:\n(?:\s*#[^\n]*\n)?\s*ignoredPaths:\n((?:\s*- "[^"]+"\n)+)/u.exec(text);
  assert.ok(ignored, "buildFilter.ignoredPaths present");
  assert.deepEqual([...ignored[1].matchAll(/"([^"]+)"/gu)].map(m => m[1]),
    ["docs/**", "research/**", "test/**", "supabase/**", ".github/**", "**/*.md"], "build filter unchanged");
  assert.equal(vars.SPATIUM_BASELINE_ENGINE_ENABLED.value, "false", "no baseline research on the 5 GB web service");
  assert.equal(vars.SPATIUM_WEBHOOK_INTAKE.value, "edge", "Telegram updates go to the Supabase Edge Function, not the sleeping web service");
  assert.equal(vars.SPATIUM_WEBHOOK_SECRET, undefined, "no webhook secret on the web service in edge mode");
  assert.doesNotThrow(() => loadRuntimeConfig({ ...production(), SPATIUM_WEBHOOK_SECRET_FILE: undefined, SPATIUM_WEBHOOK_INTAKE: "edge" }));
  for (const e of entries) {
    if (e.kind === "value") assert.equal(/\d{5,15}:[A-Za-z0-9_-]{30,64}/u.test(e.value) || /:\/\/[^/\s]*:[^@/\s]+@/u.test(e.value), false, e.key + " carries a secret");
  }
  const config = readFileSync(path.join(ROOT, "apps/product/src/config.ts"), "utf8");
  for (const k of Object.keys(vars)) assert.ok(config.includes('"' + k + '"') || config.includes("env." + k), k + " is read by the runtime");
});

test("[P-CFG-06] forward-shadow engine: off unless both its login and password are set; its own login (pooler suffix added), never the product role; the child gets no product secret", () => {
  assert.equal(loadRuntimeConfig(production()).engine, null, "no engine secret: the engine stays disabled and surge alerts still run");
  assert.equal(loadRuntimeConfig(production()).strategyEngineEnabled, false, "retired S05 strategy is disabled by default");
  assert.equal(loadRuntimeConfig(production()).baselineEngineEnabled, false, "baseline research is disabled by default");
  assert.equal(loadRuntimeConfig({ ...production(), SPATIUM_BASELINE_ENGINE_ENABLED: "true" }).baselineEngineEnabled, true, "baseline research requires explicit opt-in");
  refused({ ...production(), SPATIUM_BASELINE_ENGINE_ENABLED: "yes please" }, /SPATIUM_BASELINE_ENGINE_ENABLED/u);
  assert.equal(loadRuntimeConfig({ ...production(), SPATIUM_STRATEGY_ENGINE_ENABLED: "true" }).strategyEngineEnabled, true, "replacement strategy execution requires explicit opt-in");
  const c = loadRuntimeConfig({ ...production(), SPATIUM_ENGINE_DB_USER: "spatium_engine", SPATIUM_ENGINE_DB_PASSWORD_FILE: file("engine-pw", "engine/pw+with:reserved#chars") });
  const u = new URL(c.engine.databaseUrl);
  assert.deepEqual([u.hostname, u.port, u.pathname, decodeURIComponent(u.username), decodeURIComponent(u.password), u.search],
    ["aws-0-eu-central-1.pooler.supabase.com", "5432", "/postgres", "spatium_engine.abcdefghijklmnopqrst", "engine/pw+with:reserved#chars", ""]);
  assert.equal(c.engine.script, "apps/worker/dist/engine.js");
  refused({ ...production(), SPATIUM_ENGINE_DB_USER: "spatium_engine" }, /both be set/u);
  refused({ ...production(), SPATIUM_ENGINE_DB_PASSWORD_FILE: file("engine-pw2", "x".repeat(24)) }, /both be set/u);
  refused({ ...production(), SPATIUM_ENGINE_DB_USER: "Spatium Engine", SPATIUM_ENGINE_DB_PASSWORD_FILE: file("engine-pw3", "x".repeat(24)) }, /both be set/u);
  refused({ ...production(), SPATIUM_ENGINE_DB_USER: "spatium_app", SPATIUM_ENGINE_DB_PASSWORD_FILE: file("engine-pw4", "x".repeat(24)) }, /different login/u);

  const parent = { PATH: "/usr/bin", TZ: "UTC", VIE_COST_FEE_BPS: "", SPATIUM_BOT_TOKEN: TOKEN, SPATIUM_PRODUCT_DB_PASSWORD: "p", DATABASE_URL: "postgres://owner:pw@h/db", HOME: "/root" };
  const env = engineEnv(c, parent);
  assert.deepEqual(Object.keys(env).sort(), ["DATABASE_URL", "NODE_ENV", "PATH", "TZ", "VIE_DATABASE_SSL_MODE", "VIE_DB_MAX_CONNECTIONS", "VIE_ENVIRONMENT", "VIE_MODE"]);
  assert.equal(env.DATABASE_URL, c.engine.databaseUrl, "the engine's own login, never the parent's DATABASE_URL");
  assert.deepEqual([env.VIE_MODE, env.VIE_ENVIRONMENT, env.VIE_DATABASE_SSL_MODE], ["safe", "production", "verify-full"]);
  assert.ok(!JSON.stringify(env).includes(TOKEN) && !JSON.stringify(env).includes("p@ss"), "no bot token or product password in the child environment");
});

test("[P-ENG-01] engine scheduling: only when due, one at a time, a cut-off run is taken over after it goes stale, a failed run is retried after a back-off", () => {
  const now = Date.UTC(2026, 11, 9, 1, 0);
  const s = (o = {}) => ({ due: true, lastRunStatus: "completed", lastRunStartedAtMs: now - 86_400_000, lastRunFinishedAtMs: now - 86_000_000, ...o });
  const d = (st, running = false) => shouldStartEngine(st, now, running).reason;
  assert.equal(d(s()), "due");
  assert.equal(d(s({ lastRunStatus: null, lastRunStartedAtMs: null, lastRunFinishedAtMs: null })), "due");
  assert.equal(d(s({ due: false })), "not_due");
  assert.equal(d(s(), true), "running_here");
  assert.equal(d(s({ lastRunStatus: "running", lastRunStartedAtMs: now - 60_000, lastRunFinishedAtMs: null })), "running_elsewhere");
  assert.equal(d(s({ lastRunStatus: "running", lastRunStartedAtMs: now - ENGINE_STALE_RUN_MS - 1, lastRunFinishedAtMs: null })), "due");
  assert.equal(d(s({ lastRunStatus: "failed", lastRunFinishedAtMs: now - 60_000 })), "retry_backoff");
  assert.equal(d(s({ lastRunStatus: "failed", lastRunFinishedAtMs: now - ENGINE_RETRY_AFTER_MS })), "due");
});
