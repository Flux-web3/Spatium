import type { FundamentalEventCategory } from "./common.js";

/**
 * Deterministic, rule-based classification SUGGESTIONS for headlines a source is licensed to process.
 * Never authoritative: every suggestion carries requiresReview=true. No LLM or model is used; model
 * processing would additionally need the MODEL right, which no source has.
 */
const RULES: ReadonlyArray<readonly [FundamentalEventCategory, RegExp]> = [
  ["CEX_DELISTING", /\b(delist(s|ed|ing)?|removal of (spot )?trading pairs?)\b/iu],
  ["CEX_LISTING", /\b(will list|lists|listing|launch(es)? (spot|perpetual|futures) trading|new trading pairs?)\b/iu],
  ["CEX_RESTRICTION", /\b(suspend(s|ed)? (deposits?|withdrawals?)|trading halt|restrict(s|ed|ion))\b/iu],
  ["EXPLOIT", /\b(exploit(ed)?|hack(ed)?|drain(ed)?|attack(er)?|stolen|breach)\b/iu],
  ["OUTAGE", /\b(outage|downtime|degraded performance|network (halt|stall)|chain halt(ed)?)\b/iu],
  ["TOKEN_UNLOCK", /\b(token unlock|unlock(s|ing)?|vesting cliff)\b/iu],
  ["TOKEN_BURN", /\b(burn(s|ed|ing)?)\b/iu],
  ["TOKEN_BUYBACK", /\b(buyback|buy-back|repurchase)\b/iu],
  ["PROTOCOL_UPGRADE", /\b(hard ?fork|upgrade|mainnet (launch|upgrade)|network upgrade)\b/iu],
  ["GOVERNANCE", /\b(governance|proposal|vote|DAO)\b/iu],
  ["REGULATORY", /\b(SEC|CFTC|regulator(y|s)?|lawsuit|enforcement|licen[cs]e|ban(s|ned)?|sanction(s|ed)?)\b/u],
  ["MACRO", /\b(CPI|inflation|FOMC|interest rates?|payrolls|unemployment|federal reserve|rate decision)\b/iu],
  ["INSTITUTIONAL_FLOW", /\b(ETF (inflows?|outflows?|flows?)|treasury purchase|institutional)\b/iu],
  ["INTEGRATION", /\b(integrat(es|ion|ed)|partnership|partners with)\b/iu],
];

export interface ClassificationSuggestion {
  readonly category: FundamentalEventCategory;
  readonly matchedRule: string;
  readonly tickerCandidates: readonly string[];
  readonly requiresReview: true;
}

/** Ticker candidates are surface strings only; they must go through resolveAlias and a verified identity. */
export function extractTickerCandidates(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\$([A-Z][A-Z0-9]{1,14})\b/gu)) out.add(m[1]!);
  for (const m of text.matchAll(/\(([A-Z][A-Z0-9]{1,14})\)/gu)) out.add(m[1]!);
  return [...out].sort();
}

export function suggestClassification(headline: string): ClassificationSuggestion {
  const text = headline.normalize("NFKC");
  for (const [category, rule] of RULES) {
    if (rule.test(text)) return { category, matchedRule: rule.source, tickerCandidates: extractTickerCandidates(text), requiresReview: true };
  }
  return { category: "OTHER", matchedRule: "none", tickerCandidates: extractTickerCandidates(text), requiresReview: true };
}
