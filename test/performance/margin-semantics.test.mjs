import assert from "node:assert/strict";
import test from "node:test";

import { assessMargin, marginTableFromRiskTiers } from "../../packages/performance/dist/index.js";

const tiers = [{ riskLimitValue: "2000000", maintenanceMarginRate: "0.005", maxLeverage: "100", maintenanceMarginDeduction: "0" }];
const semantics = { liquidationFormulaVerified: true, positionMode: "one_way_isolated", bracketBasis: "position_notional", effectiveFromMs: 1, documentReference: "doc", rightsCleared: true };
const input = (o = {}) => ({ venue: "bybit", symbol: "BTCUSDT", settlementAsset: "USDT", source: "test", fetchedAtMs: 2, tiers, semantics, ...o });

test("[10] unsupported or unverified margin semantics keep the perpetual position ineligible", () => {
  for (const [override, reason] of [
    [{ rightsCleared: false }, "source_rights_not_cleared"],
    [{ liquidationFormulaVerified: false }, "liquidation_semantics_unverified"],
    [{ positionMode: "unknown" }, "position_mode_unverified"],
    [{ bracketBasis: "unknown" }, "bracket_basis_unverified"],
    [{ effectiveFromMs: null }, "effective_date_or_documentation_missing"]
  ]) {
    const result = marginTableFromRiskTiers(input({ semantics: { ...semantics, ...override } }));
    assert.equal(result.unsupported, reason);
  }
  assert.equal(marginTableFromRiskTiers(input({ tiers: [{ ...tiers[0], maintenanceMarginDeduction: null }] })).unsupported, "maintenance_deduction_unknown");
  const assessment = assessMargin({ productType: "linear_perpetual", table: null, leverage: "10", entryPrice: "100", quantity: "1", stopPrice: "95" });
  assert.equal(assessment.status, "liquidation_check_unavailable");
  assert.equal(assessMargin({ productType: "spot", table: null, leverage: null, entryPrice: "100", quantity: "1", stopPrice: "95" }).status, "not_applicable_spot",
    "Spot is never blocked by missing perpetual margin data");
  const ok = marginTableFromRiskTiers(input());
  assert.equal(ok.table.tiers[0].notionalFloor, "0");
  assert.equal(assessMargin({ productType: "linear_perpetual", table: ok.table, leverage: "10", entryPrice: "100", quantity: "1", stopPrice: "95" }).status, "ok");
});
