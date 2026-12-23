import assert from "node:assert/strict";
import test from "node:test";

import { loadMigrationFiles, migrationsThrough } from "../../packages/persistence/dist/index.js";

test("[MIG-TO] migrate --to applies an exact, contiguous prefix and refuses an unknown target", async () => {
  const files = await loadMigrationFiles(new URL("../../db/migrations/", import.meta.url).pathname);
  assert.equal(migrationsThrough(files, undefined).length, files.length);
  const through044 = migrationsThrough(files, "044_fundamental_forecast_research");
  assert.equal(through044.at(-1).version, "044_fundamental_forecast_research");
  assert.ok(through044.every(f => f.version <= "044_fundamental_forecast_research"));
  assert.ok(!through044.some(f => f.version.startsWith("045_")), "the retention migration is not reached by --to 044");
  assert.deepEqual(through044.map(f => f.version), files.slice(0, through044.length).map(f => f.version), "a prefix, so the contiguous loader still holds");
  assert.throws(() => migrationsThrough(files, "045"), /Unknown migration target/u);
  assert.throws(() => migrationsThrough(files, "999_nope"), /Unknown migration target/u);
});
