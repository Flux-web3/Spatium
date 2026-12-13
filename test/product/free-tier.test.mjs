// Free hosting (Render Free + Supabase Free): the Edge Function webhook handler, its Data API call,
// the Supabase configuration, the platform jobs and the shell-free GitHub Actions administration.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { MAX_UPDATE_BYTES, createWebhookHandler, restIntake, serviceAuth } from "../../supabase/functions/telegram-webhook/handler.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = p => readFileSync(path.join(ROOT, p), "utf8");
const URL_ = "https://xvlahjereqrwamjhnqhc.supabase.co/functions/v1/telegram-webhook";
const SECRET = "A".repeat(20) + "b_c-" + "9".repeat(20);

function harness(result = "stored") {
  const calls = [], logs = [];
  let next = result;
  const handler = createWebhookHandler({
    intake: async (secret, update) => { calls.push({ secret, update }); if (next instanceof Error) throw next; return next; },
    log: (event, detail) => logs.push(JSON.stringify({ event, ...detail }))
  });
  const post = (body, headers = { "x-telegram-bot-api-secret-token": SECRET }) =>
    handler(new Request(URL_, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }));
  return { calls, logs, post, handler, set: r => { next = r; } };
}

test("[P-FREE-01] webhook handler: method, secret format, size and JSON are checked before the database; only stored or duplicate updates are acknowledged", async () => {
  const h = harness();
  assert.equal((await h.handler(new Request(URL_, { method: "GET" }))).status, 405);
  assert.equal((await h.handler(new Request(URL_, { method: "PUT", body: "{}" }))).status, 405);
  assert.equal((await h.post({ update_id: 1 }, {})).status, 401);
  for (const bad of ["short", "x".repeat(257), "has space " + "x".repeat(40), "ünïcode" + "x".repeat(40)]) {
    assert.equal((await h.post({ update_id: 1 }, { "x-telegram-bot-api-secret-token": bad })).status, 401, bad.slice(0, 12));
  }
  assert.equal(h.calls.length, 0, "nothing reaches the database without a well-formed secret");
  assert.equal((await h.post("x".repeat(MAX_UPDATE_BYTES + 1))).status, 413);
  assert.equal((await h.post("{oops")).status, 400);
  for (const bad of [[], null, 5, { update_id: -1 }, { update_id: 1.5 }, { update_id: "1" }, {}]) assert.equal((await h.post(bad)).status, 400, JSON.stringify(bad));
  assert.equal(h.calls.length, 0);
  const ok = await h.post({ update_id: 42, message: { text: "secret message text" } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.deepEqual(h.calls[0], { secret: SECRET, update: { update_id: 42, message: { text: "secret message text" } } });
  h.set("duplicate");
  assert.equal((await h.post({ update_id: 42 })).status, 200, "a Telegram retry of a stored update is acknowledged");
  h.set("unauthorized");
  assert.equal((await h.post({ update_id: 43 })).status, 401);
  h.set("invalid");
  assert.equal((await h.post({ update_id: 44 })).status, 400);
  for (const l of h.logs) { assert.equal(l.includes(SECRET), false); assert.equal(l.includes("secret message text"), false); }
});

test("[P-FREE-02] webhook handler: a database or network failure answers 503 so Telegram retries; nothing is acknowledged unless stored", async () => {
  const h = harness(new Error("fetch failed: ECONNRESET"));
  const r = await h.post({ update_id: 7 });
  assert.equal(r.status, 503);
  assert.equal(r.headers.get("retry-after"), "5");
  assert.ok(h.logs.some(l => l.includes("webhook_intake_failed") && l.includes('"updateId":7')));
  // Telegram retries the same update; this time the database answers.
  h.set("stored");
  assert.equal((await h.post({ update_id: 7 })).status, 200);
});

test("[P-FREE-03] Data API call: the secret key goes in apikey (legacy service_role JWT also as Bearer); non-2xx and unexpected answers are errors", async () => {
  assert.deepEqual(serviceAuth(n => ({ SUPABASE_SECRET_KEYS: JSON.stringify({ default: "sb_secret_x" }), SUPABASE_SERVICE_ROLE_KEY: "legacy" })[n]), { apikey: "sb_secret_x" });
  assert.deepEqual(serviceAuth(n => ({ SUPABASE_SERVICE_ROLE_KEY: "eyJ.legacy" })[n]), { apikey: "eyJ.legacy", authorization: "Bearer eyJ.legacy" });
  assert.throws(() => serviceAuth(() => undefined), /no Supabase secret key/u);
  const seen = [];
  const fetchFn = async (u, init) => { seen.push({ u, init }); return new Response(JSON.stringify(seen.length === 1 ? "stored" : seen.length === 2 ? "something" : "x"), { status: seen.length === 3 ? 500 : 200 }); };
  const intake = restIntake("https://ref.supabase.co/", { apikey: "sb_secret_x" }, fetchFn);
  assert.equal(await intake(SECRET, { update_id: 1 }), "stored");
  assert.equal(seen[0].u, "https://ref.supabase.co/rest/v1/rpc/spatium_telegram_intake");
  assert.equal(seen[0].init.method, "POST");
  assert.equal(seen[0].init.headers.apikey, "sb_secret_x");
  assert.deepEqual(JSON.parse(seen[0].init.body), { p_secret: SECRET, p_update: { update_id: 1 } });
  await assert.rejects(intake(SECRET, { update_id: 1 }), /intake_unexpected_result/u);
  await assert.rejects(intake(SECRET, { update_id: 1 }), /intake_http_500/u);
});

test("[P-FREE-04] Supabase configuration: the webhook function skips JWT checks (Telegram has none) and the intake wrapper is callable only with the secret key", () => {
  assert.match(read("supabase/config.toml"), /\[functions\.telegram-webhook\]\n(?:#.*\n)*verify_jwt = false\n/u);
  const m = read("db/migrations/014_spatium_free_tier.up.sql");
  assert.match(m, /REVOKE ALL ON FUNCTION[^;]*public\.spatium_telegram_intake\(TEXT, JSONB\) FROM PUBLIC;/u);
  assert.match(m, /REVOKE ALL ON FUNCTION public\.spatium_telegram_intake\(TEXT, JSONB\) FROM anon;/u);
  assert.match(m, /REVOKE ALL ON FUNCTION public\.spatium_telegram_intake\(TEXT, JSONB\) FROM authenticated;/u);
  assert.match(m, /GRANT EXECUTE ON FUNCTION public\.spatium_telegram_intake\(TEXT, JSONB\) TO service_role;/u);
  assert.doesNotMatch(m, /GRANT[^;]*(USAGE|SELECT|INSERT|UPDATE|DELETE)[^;]*TO (anon|authenticated|service_role)/u, "no API role gets schema or table access");
  for (const fn of m.matchAll(/CREATE (?:OR REPLACE )?FUNCTION ([a-z_.]+)\([^)]*\)[^$]*?SECURITY DEFINER([^$]*?)AS \$\$/gu)) {
    assert.match(fn[2], /SET search_path = pg_catalog, pg_temp/u, fn[1] + " pins its search_path");
  }
  const index = read("supabase/functions/telegram-webhook/index.ts");
  assert.doesNotMatch(index, /SUPABASE_ANON_KEY|SUPABASE_PUBLISHABLE_KEYS|SUPABASE_DB_URL/u, "neither the anon key nor the owner connection");
});

test("[P-FREE-05] platform jobs: only pg_net and pg_cron (Supabase Free); the backstop sends nothing when no work is due; cron history is bounded", () => {
  const p = read("deploy/supabase/platform.sql");
  assert.deepEqual([...p.matchAll(/CREATE EXTENSION IF NOT EXISTS (\w+)/gu)].map(m => m[1]), ["pg_net", "pg_cron"]);
  assert.deepEqual([...p.matchAll(/cron\.schedule\('([a-z-]+)'/gu)].map(m => m[1]), ["spatium-wake-backstop", "spatium-retention", "spatium-market-scan", "spatium-market-prune", "spatium-cron-history"]);
  assert.match(p, /cron\.schedule\('spatium-market-scan', '30 seconds', \$\$SELECT vie\.scan_tick\(\)\$\$\)/u, "the scanner runs inside the database, so it survives Render sleep");
  const m = read("db/migrations/014_spatium_free_tier.up.sql");
  assert.match(m, /IF v_updates = 0 AND v_messages = 0 THEN RETURN 'idle'; END IF;/u, "no due work, no wake request");
  // migration 016 replaces the backstop: pending market alerts are work, nothing else is added
  assert.match(read("db/migrations/016_spatium_live_market_scan.up.sql"), /IF v_updates = 0 AND v_messages = 0 AND v_alerts = 0 THEN RETURN 'idle'; END IF;/u);
  assert.match(read(".github/workflows/spatium-database.yml"), /psql "\$DATABASE_URL" -X -A -v ON_ERROR_STOP=1 -f deploy\/supabase\/platform\.sql/u);
});

test("[P-FREE-06] shell-free administration: manual dispatch only, production environment, least-privilege role, inputs never expanded inside scripts", () => {
  const w = read(".github/workflows/spatium-admin.yml");
  assert.match(w, /\non:\n  workflow_dispatch:\n/u);
  assert.doesNotMatch(w, /\n  (push|pull_request|pull_request_target|schedule|workflow_run|issue_comment):/u);
  assert.match(w, /\n    environment: spatium-production\n/u);
  assert.match(w, /\npermissions:\n  contents: read\n/u);
  assert.match(w, /SPATIUM_PRODUCT_DB_USER: \$\{\{ vars\.SPATIUM_PRODUCT_DB_ROLE \|\| 'spatium_app' \}\}\./u, "the runtime role, never the database owner");
  assert.doesNotMatch(w, /SPATIUM_DATABASE_URL/u);
  assert.match(w, /SPATIUM_COMMERCIAL_RELEASE_AUTHORIZED: "false"/u);
  assert.match(w, /SPATIUM_PUBLICATION_RIGHTS_APPROVED: "true"/u, "publication unlocked by the owner (Stage 12); payments stay locked");
  assert.match(w, /SPATIUM_WEBHOOK_INTAKE: edge/u);
  // Inputs reach scripts only as environment variables.
  const scripts = [...w.matchAll(/\n {8}run: \|\n((?: {10}.*\n|\n)+)/gu)].map(m => m[1]);
  assert.ok(scripts.length >= 2);
  for (const s of scripts) assert.doesNotMatch(s, /\$\{\{/u, "no ${{ }} expression inside a run script");
  for (const c of ["preflight", "status", "flags", "queue", "flag", "webhook-set", "webhook-remove", "bootstrap-owner", "user", "role", "erase-user"]) assert.match(w, new RegExp("\\b" + c + "\\b", "u"));
  // Every command the workflow runs exists in the operator CLI.
  const op = read("apps/product/src/operator.ts");
  for (const c of ["\"flags\"", "\"flag\"", "\"user\"", "\"erase-user\"", "\"bootstrap-owner\"", "\"role\"", "\"queue\"", "\"webhook-set\"", "\"webhook-remove\"", "\"preflight\"", "\"status\""]) assert.ok(op.includes("case " + c), c);
});

test("[P-FREE-07] rights workflow: manual dispatch only, production environment, inputs never expanded inside scripts, only rights commands, never an approval by default", () => {
  const w = read(".github/workflows/spatium-rights.yml");
  assert.match(w, /\non:\n  workflow_dispatch:\n/u);
  assert.doesNotMatch(w, /\n  (push|pull_request|pull_request_target|schedule|workflow_run|issue_comment):/u);
  assert.match(w, /\n    environment: spatium-production\n/u);
  assert.match(w, /\npermissions:\n  contents: read\n/u);
  assert.match(w, /VIE_DATABASE_SSL_MODE: verify-full/u);
  assert.match(w, /VIE_OPERATOR: gh-\$\{\{ github\.actor \}\}/u, "every decision is attributed to the dispatching GitHub user");
  const scripts = [...w.matchAll(/\n {8}run: \|\n((?: {10}.*\n|\n)+)/gu)].map(m => m[1]);
  assert.ok(scripts.length >= 2);
  for (const s of scripts) assert.doesNotMatch(s, /\$\{\{/u, "no ${{ }} expression inside a run script");
  const invoked = [...w.matchAll(/args=\("?(rights:[a-z-]+|rights:\$COMMAND)"?/gu)].map(m => m[1]);
  assert.ok(invoked.length >= 6 && invoked.every(c => c.startsWith("rights:")), "only rights:* commands: " + invoked.join(", "));
  assert.match(w, /\n        default: list\n/u, "the default run only lists");
  const cli = read("apps/worker/src/qualification-cli.ts");
  for (const c of ["rights:list", "rights:show", "rights:history", "rights:operating-profile", "rights:sync-register", "rights:record-terms-review", "rights:decide", "rights:accept-risk", "rights:revoke"]) assert.ok(cli.includes("case \"" + c + "\""), c);
  // The scanner's four klines sources request the display purposes; the register still approves nothing.
  const reg = JSON.parse(read("config/market-data-rights-register.v2.json"));
  for (const id of ["B1-binance-spot-klines-rest", "B4-binance-usdm-klines-rest", "Y1-bybit-spot-klines-rest", "Y2-bybit-linear-klines-rest"]) {
    const s = reg.sources.find(x => x.sourceId === id);
    for (const p of ["private_forward_research", "internal_display", "third_party_display"]) assert.ok(s.intendedPurposes.includes(p), id + " " + p);
    assert.ok(!s.permissionState.startsWith("approved"), id + " is not approved by the register");
  }
});

test("[P-FREE-08] rights workflow accepts only the register's permission names as permission flags", () => {
  const w = read(".github/workflows/spatium-rights.yml");
  const allowed = /\n {16}(storage\|[a-z|-]+)\) ;;\n/u.exec(w);
  assert.ok(allowed !== null, "permission allowlist present");
  const keys = allowed[1].split("|").sort();
  const flag = k => k.replace(/[A-Z]/gu, c => "-" + c.toLowerCase());
  const expected = ["storage", "retention", "historicalBacktesting", "forwardResearch", "internalSignal", "derivedData", "internalDisplay", "thirdPartyDisplay", "redistribution", "commercialUse", "serviceMonitoring"].map(flag).sort();
  assert.deepEqual(keys, expected);
});

test("[P-FREE-09] owner risk acceptance is explicit, limited to the scanner sources, and never recorded as a terms review", () => {
  const w = read(".github/workflows/spatium-rights.yml");
  assert.match(w, /options: \[[^\]]*accept-risk[^\]]*\]/u);
  assert.match(w, /accept-risk\) id_ok; reviewer_ok; \[ "\$\{#NOTE\}" -ge 20 \]/u, "a written risk statement is required");
  assert.match(w, /accept-risk takes no terms or permissions \(no terms were reviewed\)/u);
  assert.match(w, /rights:accept-risk[^\n]*--owner "\$REVIEWER" --statement "\$NOTE"\n[^\n]*--evidence-uri "\$GITHUB_SERVER_URL\/\$GITHUB_REPOSITORY\/actions\/runs\/\$GITHUB_RUN_ID"/u,
    "the decision is recorded with the run that made it");
  const up = read("db/migrations/017_spatium_owner_risk_acceptance.up.sql");
  assert.match(up, /provider IN \('binance', 'bybit'\) AND venue = provider AND dataset = 'klines' AND access_channel = 'public_rest'/u);
  assert.match(up, /purpose IN \('private_forward_research', 'internal_display', 'third_party_display'\)/u);
  assert.match(up, /redistribution_permission <> 'permitted' AND commercial_use_permission <> 'permitted'/u);
  assert.match(up, /provider terms NOT reviewed/u);
  assert.match(up, /REVOKE ALL ON FUNCTION vie\.accept_owner_risk\(UUID, TEXT, TEXT, INTEGER, TEXT, TEXT\) FROM PUBLIC;/u);
  assert.doesNotMatch(up, /GRANT EXECUTE ON FUNCTION vie\.accept_owner_risk/u, "only the database owner records it");
  const repo = read("packages/persistence/src/qualification-repository.ts");
  assert.match(repo, /approval_basis = CASE WHEN \$2 = 'approved' THEN 'terms_review' ELSE approval_basis END/u, "a later terms approval replaces the risk basis");
});
