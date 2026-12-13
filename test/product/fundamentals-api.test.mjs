// Fundamentals read API: not-provisioned handling (AC-FI-03), cursor round-trip, pass-through and contract wiring.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { FUNDAMENTALS_DISCLOSURE, PUBLICATION_FLAGS, PostgresProductData, ProductionPublicationsOnly, decodeFundamentalsCursor, encodeFundamentalsCursor, matchEndpoint } from "../../packages/product/dist/index.js";

const contract = JSON.parse(readFileSync(new URL("../../config/spatium-product-contract.v1.json", import.meta.url), "utf8"));
const failing = code => ({ query: async () => { const e = new Error("db " + code); e.code = code; throw e; } });
const UUID = "6f1c2b9e-3a4d-4e5f-8a7b-1c2d3e4f5a6b";

test("[FAPI01] AC-FI-03: before migrations 041/042 every fundamentals read is provisioned=false, never an error and never items", async () => {
  for (const code of ["42P01", "42883"]) {
    const d = new PostgresProductData(failing(code));
    assert.deepEqual(await d.fundamentalEvents({ cursor: null, limit: 20 }), { provisioned: false });
    assert.deepEqual(await d.fundamentalEvent(UUID), { provisioned: false });
    assert.deepEqual(await d.fundamentalCoverage(), { provisioned: false });
    assert.deepEqual(await d.surgeExplanation(UUID), { provisioned: false });
  }
});

test("[FAPI02] a missing grant or any other database failure stays loud (not masked as not provisioned)", async () => {
  for (const code of ["42501", "57P01", "XX000"]) {
    await assert.rejects(new PostgresProductData(failing(code)).fundamentalCoverage(), e => e.code === code);
  }
});

test("[FAPI03] surge explanations are read for the public market audience only, and only from vie_app views", async () => {
  const seen = [];
  const d = new PostgresProductData({ query: async (sql, params) => { seen.push([sql, params]); return { rows: [] }; } });
  assert.deepEqual(await d.surgeExplanation(UUID), { provisioned: true, value: null });
  await d.fundamentalEvents({ category: "REGULATORY", assetId: UUID, cursor: { at: "2027-01-01T00:00:00.000Z", id: UUID }, limit: 500 });
  await d.fundamentalCoverage();
  await d.fundamentalEvent(UUID);
  assert.match(seen[0][0], /market_audience = 'public'/u);
  assert.equal(seen[1][1].at(-1), 50, "page size is capped");
  for (const [sql] of seen) {
    assert.doesNotMatch(sql, /\bvie\.fi_/u, "the product reads views, never engine tables");
    assert.match(sql, /vie_app\.v_fi_/u);
  }
});

test("[FAPI04] the deployed-environment guard passes fundamentals through and tolerates a data layer without them", async () => {
  const bare = new ProductionPublicationsOnly({ status: async () => null });
  assert.deepEqual(await bare.fundamentalEvents({ cursor: null, limit: 5 }), { provisioned: false });
  assert.deepEqual(await bare.surgeExplanation(UUID), { provisioned: false });
  const inner = { status: async () => null, fundamentalCoverage: async () => ({ provisioned: true, value: [{ sourceId: "x" }] }) };
  assert.deepEqual(await new ProductionPublicationsOnly(inner).fundamentalCoverage(), { provisioned: true, value: [{ sourceId: "x" }] });
});

test("[FAPI05] cursors round-trip and reject anything that is not (timestamp, UUID)", () => {
  const c = encodeFundamentalsCursor("2027-01-02T03:04:05.678Z", UUID);
  assert.deepEqual(decodeFundamentalsCursor(c), { at: "2027-01-02T03:04:05.678Z", id: UUID });
  for (const bad of ["", "x", Buffer.from("nope|" + UUID).toString("base64url"), Buffer.from("2027-01-01T00:00:00Z|sg_" + "0".repeat(24)).toString("base64url"), Buffer.from("2027-01-01T00:00:00Z|" + UUID + "|x").toString("base64url")]) {
    assert.equal(decodeFundamentalsCursor(bad), null, bad);
  }
  assert.equal(decodeFundamentalsCursor(undefined), null);
});

test("[FAPI06] contract: flag locked as a publication flag, features off by default, endpoints matched with UUID parameters only", () => {
  assert.ok(PUBLICATION_FLAGS.includes("fundamentals.publication.enabled"));
  const flag = contract.flags.find(f => f.id === "fundamentals.publication.enabled");
  assert.equal(flag.default, false);
  assert.equal(flag.authorization, "publication");
  for (const id of ["fundamentals.view", "fundamentals.surge_context.view"]) {
    const f = contract.features.find(x => x.id === id);
    assert.equal(f.defaultEnabled, false);
    assert.ok(f.requiresFlags.includes("fundamentals.publication.enabled"));
    assert.deepEqual(f.tiers, ["free", "pro"], "equal access for every user");
  }
  assert.ok(contract.features.find(x => x.id === "fundamentals.surge_context.view").requiresFlags.includes("market.publication.enabled"));
  const m = matchEndpoint(contract.endpoints, "GET", "/api/app/v1/fundamentals/events/" + UUID);
  assert.equal(m.endpoint.id, "fundamentals.event");
  assert.equal(m.params.eventId, UUID);
  assert.equal(matchEndpoint(contract.endpoints, "GET", "/api/app/v1/surges/" + UUID + "/explanation").endpoint.id, "surges.explanation");
  assert.equal(matchEndpoint(contract.endpoints, "GET", "/api/app/v1/fundamentals/events/not-a-uuid"), null);
  assert.equal(matchEndpoint(contract.endpoints, "POST", "/api/app/v1/fundamentals/events"), "method_not_allowed");
  for (const e of contract.endpoints.filter(x => x.path.includes("/fundamentals/") || x.path.includes("/surges/"))) {
    assert.equal(e.method, "GET", e.id + " is read-only");
    assert.equal(e.auth, "session");
  }
  assert.match(FUNDAMENTALS_DISCLOSURE, /not proof that it caused/u);
  assert.match(FUNDAMENTALS_DISCLOSURE, /Not a signal, forecast/u);
});
