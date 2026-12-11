import assert from "node:assert/strict";
import test from "node:test";

import { validateSchema } from "../../packages/persistence/dist/migrations.js";

const files = [
  { version: "001_initial", checksum: "sha256-001" },
  { version: "002_catalogue", checksum: "sha256-002" }
];

function database(rows) {
  return {
    async query(sql) {
      if (sql.includes("to_regclass('vie.schema_migrations')")) return { rows: [{ present: true }] };
      if (sql.includes("information_schema.columns")) return { rows: [{ present: true }] };
      if (sql.includes("SELECT version, checksum FROM vie.schema_migrations")) return { rows };
      throw new Error("Unexpected query: " + sql);
    }
  };
}

test("backup schema validation permits known pending migrations while reporting them", async () => {
  const result = await validateSchema(database([{ version: "001_initial", checksum: "sha256-001" }]), files, { allowPending: true });
  assert.deepEqual(result, { status: "ok", versions: ["001_initial"], pending: ["002_catalogue"] });
});

test("strict schema validation continues to reject pending migrations", async () => {
  const result = await validateSchema(database([{ version: "001_initial", checksum: "sha256-001" }]), files);
  assert.deepEqual(result, { status: "invalid", problems: ["pending_migration:002_catalogue"] });
});

test("backup schema validation still rejects checksum drift and unknown applied migrations", async () => {
  const drift = await validateSchema(database([{ version: "001_initial", checksum: "wrong" }]), files, { allowPending: true });
  assert.deepEqual(drift, { status: "invalid", problems: ["checksum_mismatch:001_initial"] });

  const missing = await validateSchema(database([{ version: "001_initial", checksum: null }]), files, { allowPending: true });
  assert.deepEqual(missing, { status: "invalid", problems: ["checksum_not_recorded:001_initial"] });

  const unknown = await validateSchema(database([
    { version: "001_initial", checksum: "sha256-001" },
    { version: "099_unknown", checksum: "sha256-099" }
  ]), files, { allowPending: true });
  assert.deepEqual(unknown, { status: "invalid", problems: ["unknown_applied_migration:099_unknown"] });
});

test("backup schema validation rejects uninitialised schemas", async () => {
  const db = { async query() { return { rows: [{ present: false }] }; } };
  const result = await validateSchema(db, files, { allowPending: true });
  assert.deepEqual(result, { status: "invalid", problems: ["schema_not_initialised"] });
});

test("migration 042 retains every pre-existing provider entitlement dataset in both directions", async () => {
  const { readFile } = await import("node:fs/promises");
  const { resolve } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
  const up = await readFile(resolve(root, "db/migrations/042_bybit_funding_metadata_rights.up.sql"), "utf8");
  const down = await readFile(resolve(root, "db/migrations/042_bybit_funding_metadata_rights.down.sql"), "utf8");
  const allowedValues = sql => {
    const marker = "dataset IN (";
    const start = sql.lastIndexOf(marker);
    assert.ok(start >= 0, "dataset check constraint is present");
    const valuesStart = start + marker.length;
    const end = sql.indexOf(")", valuesStart);
    assert.ok(end > valuesStart, "dataset check constraint closes");
    return sql.slice(valuesStart, end).split(",").map(value => value.trim().replace(/^'|'$/gu, ""));
  };
  const established = ["klines", "trades", "risk_limits", "funding_history", "fee_schedule", "ticker_24h", "orderbook"];
  assert.deepEqual(allowedValues(up), [...established, "instrument_metadata"]);
  assert.deepEqual(allowedValues(down), established);
});

test("migration 045 restores documented scanner baseline horizons and custom-rule bounds", async () => {
  const { readFile } = await import("node:fs/promises");
  const { resolve } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
  const up = await readFile(resolve(root, "db/migrations/045_restore_documented_surge_profile_ranges.up.sql"), "utf8");
  const down = await readFile(resolve(root, "db/migrations/045_restore_documented_surge_profile_ranges.down.sql"), "utf8");

  for (const expected of [
    "baseline_lookback_days BETWEEN 7 AND 14",
    "baseline_lookback_days BETWEEN 14 AND 30",
    "baseline_lookback_days BETWEEN 30 AND 180",
    "p_baseline_days NOT BETWEEN 7 AND 30",
    "'surge_30m_3d' OR baseline_lookback_days BETWEEN 7 AND 14",
    "'surge_1h_1_3d' OR baseline_lookback_days BETWEEN 7 AND 14",
    "'surge_4h_2w' OR baseline_lookback_days BETWEEN 14 AND 30",
    "'surge_1d_4w' OR baseline_lookback_days BETWEEN 30 AND 180"
  ]) assert.ok(up.includes(expected), "migration 045 up is missing: " + expected);

  assert.ok(up.includes("migration_045_rollback"), "migration 045 can be safely reapplied after its guarded rollback");
  assert.ok(down.includes("Cannot roll back migration 045 after an owner changed a built-in surge profile"));
  assert.ok(down.includes("DELETE FROM vie.schema_migrations WHERE version='045_restore_documented_surge_profile_ranges'"));
});

test("migration 046 aligns scanner daily-series upsert with provider-scoped identity", async () => {
  const { readFile } = await import("node:fs/promises");
  const { resolve } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
  const up = await readFile(resolve(root, "db/migrations/046_provider_scoped_scanner_series_upsert.up.sql"), "utf8");
  const down = await readFile(resolve(root, "db/migrations/046_provider_scoped_scanner_series_upsert.down.sql"), "utf8");

  assert.ok(up.includes("candle_series_identity"));
  const providerScopedTargets = up.split("ON CONFLICT").slice(1)
    .map(target => target.slice(0, target.indexOf(")")))
    .filter(target => target.includes("provider"));
  assert.equal(providerScopedTargets.length, 2,
    "daily-series upsert and 5m baseline trigger both target the provider-scoped identity");
  assert.ok(up.includes("CREATE OR REPLACE FUNCTION vie.scan_ensure_baseline_series()"));
  assert.ok(up.includes("provider equals venue"));
  assert.ok(down.includes("ON CONFLICT (venue, product_type, symbol, timeframe, source_kind, purpose)"));
  assert.ok(down.includes("DELETE FROM vie.schema_migrations WHERE version='046_provider_scoped_scanner_series_upsert'"));
});
