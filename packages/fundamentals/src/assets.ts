import { FundamentalsError, parseInstant } from "./common.js";

export interface AssetIdentity {
  readonly assetId: string;
  readonly symbol: string;
  readonly identityStatus: "VERIFIED" | "AMBIGUOUS" | "UNVERIFIED";
}
export interface AssetAlias {
  readonly aliasId: string;
  readonly assetId: string;
  readonly alias: string;
  readonly aliasType: "TICKER" | "NAME" | "EXCHANGE_SYMBOL" | "CONTRACT" | "LEGACY_SYMBOL";
  readonly validFrom: string | null;
  readonly validTo: string | null;
  readonly retiredAt: string | null;
}

export type AliasResolution =
  | { readonly status: "RESOLVED"; readonly assetId: string }
  | { readonly status: "AMBIGUOUS"; readonly candidates: readonly string[] }
  | { readonly status: "UNRESOLVED"; readonly reason: "NO_MATCH" | "ONLY_UNVERIFIED" };

/**
 * Resolve a ticker/name to a canonical asset at an instant. Ticker identity is not asset identity: a
 * collision between two verified assets is AMBIGUOUS and is never resolved automatically, and unverified
 * assets never resolve.
 */
export function resolveAlias(text: string, at: Date, assets: readonly AssetIdentity[], aliases: readonly AssetAlias[]): AliasResolution {
  const t = at.getTime();
  if (!Number.isFinite(t)) throw new FundamentalsError("INVALID_CLOCK", "Resolution clock is invalid.");
  const needle = text.normalize("NFKC").trim().toLowerCase();
  if (needle === "") return { status: "UNRESOLVED", reason: "NO_MATCH" };
  const byId = new Map(assets.map(a => [a.assetId, a]));
  const matched = new Set<string>();
  for (const a of assets) if (a.symbol.toLowerCase() === needle) matched.add(a.assetId);
  for (const al of aliases) {
    if (al.alias.normalize("NFKC").trim().toLowerCase() !== needle) continue;
    if (al.validFrom !== null && parseInstant(al.validFrom, "validFrom") > t) continue;
    if (al.validTo !== null && parseInstant(al.validTo, "validTo") <= t) continue;
    if (al.retiredAt !== null && parseInstant(al.retiredAt, "retiredAt") <= t) continue;
    matched.add(al.assetId);
  }
  if (matched.size === 0) return { status: "UNRESOLVED", reason: "NO_MATCH" };
  const verified = [...matched].filter(id => byId.get(id)?.identityStatus === "VERIFIED").sort();
  if (verified.length === 0) return { status: "UNRESOLVED", reason: "ONLY_UNVERIFIED" };
  if (verified.length > 1 || [...matched].some(id => byId.get(id)?.identityStatus === "AMBIGUOUS")) return { status: "AMBIGUOUS", candidates: [...matched].sort() };
  return { status: "RESOLVED", assetId: verified[0]! };
}
