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
