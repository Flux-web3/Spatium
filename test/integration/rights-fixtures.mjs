/**
 * Test-only rights fixtures for migration 006: an operating profile and fully
 * evidenced, purpose-specific approvals (reviewer, retrieved terms, review
 * date, storage + purpose permission). Real approvals are owner decisions
 * recorded with rights:decide; these rows exist only in disposable test schemas.
 */
const PURPOSE_COLUMN = {
  private_historical_research: "historical_backtesting_permission",
  private_forward_research: "forward_research_permission",
  internal_derivation: "derived_data_permission",
  internal_display: "internal_display_permission",
  third_party_display: "third_party_display_permission",
  commercial_use: "commercial_use_permission"
};

export async function ensureOperatingProfile(db, territory = "ZZ") {
  const current = (await db.query("SELECT vie.current_territory() AS t")).rows[0].t;
  if (current === territory) return;
  await db.query(
    "INSERT INTO vie.operating_profiles (territory_code, location_label, location_kind, purpose, recorded_by) VALUES ($1, 'test fixture', 'test', 'private_research', 'test')",
    [territory]
  );
}

export async function approvedEntitlement(db, {
  provider = "binance", venue = "binance", product = "spot", dataset = "klines", channel = "public_rest",
  purpose = "private_forward_research", terms = "fixture-terms", territory = "ZZ", expiresAt = null, extra = {}
} = {}) {
  await ensureOperatingProfile(db, territory);
  const permissionColumn = PURPOSE_COLUMN[purpose];
  const visionDenials = provider === "binance-vision"
    ? ", forward_research_permission, third_party_display_permission, redistribution_permission, commercial_use_permission" : "";
  const visionValues = provider === "binance-vision" ? ", 'not_permitted', 'not_permitted', 'not_permitted', 'not_permitted'" : "";
  const extraCols = Object.keys(extra).map(k => ", " + k).join("");
  const extraVals = Object.keys(extra).map((_, i) => ", $" + (9 + i)).join("");
  const row = (await db.query(
    `INSERT INTO vie.provider_entitlements (provider, venue, product_type, dataset, access_channel, purpose, territory_code, terms_version,
       rights_status, evidence_uri, reviewed_at, terms_document, terms_retrieved_at, reviewer, review_due_at, storage_permission, retention_permission, ${permissionColumn},
       expires_at${visionDenials}${extraCols})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'approved', 'https://example.invalid/test-review', now() - interval '1 day', 'TEST FIXTURE TERMS',
       now() - interval '1 day', 'test reviewer', now() + interval '30 days', 'permitted', 'permitted', 'permitted', ${expiresAt === null ? "NULL" : "'" + expiresAt + "'"}${visionValues}${extraVals})
     RETURNING entitlement_id`,
    [provider, venue, product, dataset, channel, purpose, territory, terms, ...Object.values(extra)]
  )).rows[0];
  return row.entitlement_id;
}
