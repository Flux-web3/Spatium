// Bridge release on PostgreSQL 17: the deployed 5m reader keeps working before, across and after migration 046,
// under the real engine role, and the database tooling accepts every level from 039 to the last shipped one.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { approvedEntitlement } from "./rights-fixtures.mjs";
import { CandleRepository, Database, applyMigrations, ensureEngineLoginRole, loadMigrationFiles, migrationsThrough, resetCandleReadRelation, validateSchema } from "../../packages/persistence/dist/index.js";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const FILES = await loadMigrationFiles(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../db/migrations"));
const v = n => FILES.find(f => f.version.startsWith(n)).version;
const RUN = randomBytes(4).toString("hex"), NAME = "bridge_" + RUN, ROLE = "bridge_engine_" + RUN, PASSWORD = "e-" + randomBytes(12).toString("hex");
const admin = new Database({ connectionString: url, sslMode: "disable", maxConnections: 2 });
const at = (user, password) => { const u = new URL(url); u.pathname = "/" + NAME; if (user) { u.username = user; u.password = password; } return u.toString(); };
test.after(async () => {
  await admin.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
  await admin.query(`DROP ROLE IF EXISTS ${ROLE}`);
  await admin.close();
});

test("[BR1] the engine role reads each new 5m bar exactly once at 039, 045, 046, 051 and 052", async () => {
  await admin.query(`CREATE DATABASE ${NAME}`);
  const db = new Database({ connectionString: at(), sslMode: "disable", maxConnections: 3 });
  let engine = null;
  try {
    await applyMigrations(db, migrationsThrough(FILES, v("039")));
    await ensureEngineLoginRole(db, ROLE, PASSWORD);
    const entitlement = await approvedEntitlement(db);
    const market = (await db.query("INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ('binance', 'spot', 'BRIDGEUSDT', 'BRIDGE') RETURNING market_id")).rows[0].market_id;
    const series = (await db.query(`INSERT INTO vie.candle_series (venue, product_type, symbol, timeframe, source_kind, provider, source_endpoint, purpose, collection_enabled, forward_evaluation_enabled)
      VALUES ('binance', 'spot', 'BRIDGEUSDT', '5m', 'exchange_rest', 'binance', 'https://api.binance.com/api/v3/klines', 'private_forward_research', false, false) RETURNING series_id::text`)).rows[0].series_id;
    await db.query("UPDATE vie.candle_series SET entitlement_id = $2, collection_enabled = true WHERE series_id = $1", [series, entitlement]);
    await db.query("UPDATE vie.scan_markets SET series_5m_id = $2 WHERE market_id = $1", [market, series]);
    engine = new Database({ connectionString: at(ROLE, PASSWORD), sslMode: "disable", maxConnections: 2 });
    const repo = new CandleRepository(engine);
    const expected = [];
    const base = Math.floor(Date.now() / 300_000) * 300_000 - 10 * 300_000;
    for (const [i, level] of ["039", "045", "046", "051", "052"].entries()) {
      await applyMigrations(db, migrationsThrough(FILES, v(level)));
      const t = base + i * 300_000;
      await db.query(`INSERT INTO vie.scan_bars (market_id, open_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at)
        VALUES ($1, $2, 100, 101, 99, 100.5, 10, 1005, 3, now())`, [market, new Date(t)]);
      expected.push(t);
      resetCandleReadRelation(engine); // each baseline pass is a new process
      assert.deepEqual((await repo.loadCandles({ seriesId: series })).map(c => c.openTimeMs), expected, "bars at " + level);
      assert.equal(await repo.latestOpenTime(series), t, "latest at " + level);
      const status = await validateSchema(db, FILES, { allowPending: true });
      assert.equal(status.status, "ok", "main's database tooling accepts level " + level);
    }
  } finally { await engine?.close(); await db.close(); }
});
