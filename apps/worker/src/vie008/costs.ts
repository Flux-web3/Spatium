import { decAdd, decMul, type ProductType, type Venue } from "@vie-mavi/domain";
import { fundingSourceFor, type S05Protocol } from "@vie-mavi/research";
import type { Check, Thresholds } from "./model.js";

/**
 * Trading-cost, funding, margin and liquidation assumptions. Real qualification
 * needs every required item approved in the cost and margin source register;
 * scenario costs are SENSITIVITY ASSUMPTIONS (labelled), never venue costs.
 * Nothing missing is converted to zero; funding is never fabricated; a
 * generic liquidation formula is never applied across venues.
 */
export interface CostRegisterEntry { readonly item: string; readonly venues: readonly string[]; readonly status: string; readonly reason?: string; readonly currentTreatment?: string }
export interface CostRegister { readonly registerVersion: string; readonly policy: readonly string[]; readonly sources: readonly CostRegisterEntry[] }

export interface CostAssessment {
  readonly venue: Venue;
  readonly productType: ProductType;
  readonly checks: readonly Check[];
  /** Round-trip cost per labelled scenario in bps (exact): 2 x (fee + half spread + slippage). */
  readonly scenarioRoundTripBps: Readonly<Record<string, string>>;
  readonly treatment: {
    readonly fees: string;
    readonly funding: string;
    readonly slippage: string;
    readonly margin: string;
    readonly liquidation: string;
  };
}

export function roundTripBps(s: { readonly feeBpsPerSide: string; readonly halfSpreadBps: string; readonly slippageBpsPerSide: string }): string {
  return decMul("2", decAdd(decAdd(s.feeBpsPerSide, s.halfSpreadBps), s.slippageBpsPerSide));
}

export function assessCosts(register: CostRegister | null, venue: Venue, productType: ProductType, protocol: S05Protocol, t: Thresholds, synthetic: boolean): CostAssessment {
  const checks: Check[] = [];
  const perp = productType === "linear_perpetual";
  for (const item of t.costs.requiredItems[productType]) {
    const id = "costs." + item;
    if (register === null) { checks.push({ id, outcome: "missing", detail: "Cost and margin source register unavailable." }); continue; }
    const entry = register.sources.find(e => e.item === item && e.venues.includes(venue));
    if (entry === undefined) checks.push({ id, outcome: "missing", detail: "No register entry for " + venue + "." });
    else if (entry.status === t.costs.requiredStatus) checks.push({ id, outcome: "pass", detail: "Approved source.", observed: entry.status, threshold: t.costs.requiredStatus });
    else checks.push({ id, outcome: synthetic ? "not_applicable" : "blocked", detail: (synthetic ? "Fixture run: scenario assumptions only. " : "") + "Register status " + entry.status + (entry.reason ? " (" + entry.reason + ")" : "") + ".", observed: entry.status, threshold: t.costs.requiredStatus });
  }
  // Funding semantics come from the research engine itself: spot is not_applicable, a perpetual without history is unavailable.
  const funding = fundingSourceFor(productType, { status: "not_applicable" });
  checks.push({ id: "costs.funding_semantics", outcome: (perp ? funding.status === "unavailable" : funding.status === "not_applicable") ? "pass" : "fail",
    detail: perp ? "Perpetual without supplied funding history is unavailable (never zero)." : "Spot never receives perpetual funding.", observed: funding.status });
  for (const label of [t.validation.primaryCostScenario, t.validation.stressCostScenario]) {
    const declared = protocol.costs.scenarios.some(s => s.label === label);
    checks.push({ id: "costs.scenario." + label, outcome: declared ? "pass" : "fail", detail: declared ? "Declared in the frozen protocol (sensitivity assumption)." : "Scenario not declared in the frozen protocol." });
  }
  const scenarioRoundTripBps = Object.fromEntries(protocol.costs.scenarios.map(s => [s.label, roundTripBps(s)]));
  return {
    venue, productType, checks, scenarioRoundTripBps,
    treatment: {
      fees: "Labelled protocol scenarios (" + Object.entries(scenarioRoundTripBps).map(([k, v]) => k + "=" + v + "bps").join(", ") + "); a primary net result needs an owner-approved venue fee schedule.",
      funding: perp ? "Recorded historical funding only (approved source required); never fabricated or zero-filled. Without it perpetual net results are incomplete." : "Not applicable to spot.",
      slippage: "Scenario slippage per side plus a 2x slippage stress (experiment s05.robust.slippage-x2).",
      margin: perp ? "Venue- and time-specific tier tables (packages/performance margin model) from an approved source; default leverage 10x only where supported, 25x disabled." : "Not applicable (unlevered spot).",
      liquidation: perp ? "Venue-specific maintenance-margin and liquidation semantics from an approved source; no generic cross-venue formula. Unavailable => liquidation-dependent results are unavailable." : "Not applicable."
    }
  };
}
