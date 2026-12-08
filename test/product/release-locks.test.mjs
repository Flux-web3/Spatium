// Release locks and the deployed-environment publication guard (packages/product/src/service.ts, data.ts).
import assert from "node:assert/strict";
import test from "node:test";

import { COMMERCIAL_FLAGS, PUBLICATION_FLAGS, ProductionPublicationsOnly, STAGING_LOCKED_FLAGS, lockedFlags } from "../../packages/product/dist/index.js";

test("[P-LOCK-01] production sells and publishes nothing until the owner authorizes each; staging never; test environments are unlocked", () => {
  const cfg = (environment, o = {}) => ({ environment, publicationRights: false, commercialRelease: false, ...o });
  assert.deepEqual([...lockedFlags(cfg("production"))].sort(), [...COMMERCIAL_FLAGS, ...PUBLICATION_FLAGS].sort());
  assert.deepEqual(lockedFlags(cfg("production", { commercialRelease: true })), PUBLICATION_FLAGS);
  assert.deepEqual(lockedFlags(cfg("production", { publicationRights: true })), COMMERCIAL_FLAGS);
  assert.deepEqual(lockedFlags(cfg("production", { commercialRelease: true, publicationRights: true })), []);
  assert.deepEqual(lockedFlags(cfg("staging", { commercialRelease: true, publicationRights: true })), STAGING_LOCKED_FLAGS);
  assert.deepEqual(lockedFlags(cfg("test")), []);
  assert.deepEqual(lockedFlags(cfg("telegram_test")), []);
  assert.ok(COMMERCIAL_FLAGS.includes("payments.enabled") && COMMERCIAL_FLAGS.includes("subscriptions.recurring.enabled"));
});

const fakePublications = mode => {
  const calls = [];
  const rec = { publicId: "SIG-1" };
  const inner = {
    status: async () => (mode === null ? null : { mode, asOf: "2026-12-08T00:00:00Z", publishedAt: "2026-12-08T00:00:00Z" }),
    signals: async q => { calls.push(["signals", q]); return [rec]; }, signal: async () => rec, allSignals: async () => [rec],
    reports: async () => [rec], report: async () => rec, latestReports: async () => [rec], methodology: async () => rec
  };
  return { data: new ProductionPublicationsOnly(inner), calls };
};

test("[P-LOCK-02] deployed environments show only production-mode (exchange) publications: test_demo or absent publications read as nothing published", async () => {
  for (const mode of ["test_demo", null]) {
    const { data, calls } = fakePublications(mode);
    assert.equal(await data.status(), null);
    assert.deepEqual([await data.signals({}), await data.signal("SIG-1"), await data.allSignals(10), await data.reports("day", 10, null),
      await data.report("day", "x"), await data.latestReports(), await data.methodology()], [[], null, [], [], null, [], null]);
    assert.equal(calls.length, 0, "non-production records are never read");
  }
  const { data } = fakePublications("production");
  assert.equal((await data.status()).mode, "production");
  assert.equal((await data.signals({})).length, 1);
  assert.equal((await data.methodology()).publicId, "SIG-1");
});
