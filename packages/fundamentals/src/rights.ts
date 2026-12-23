import { FundamentalsError, SHA256, SOURCE_ID, parseInstant } from "./common.js";

/**
 * Per-purpose source rights. Mirrors vie.fi_source_rights and vie.fi_source_rights_refusal (migration 042)
 * so the engine refuses before any I/O and the database refuses again at write time.
 * Public accessibility, a successful fetch, an existing credential or owner risk acceptance never imply rights.
 */
export interface SourceRightsPolicy {
  readonly sourceId: string;
  readonly version: number;
  readonly status: "APPROVED" | "SUSPENDED" | "REVOKED";
  readonly effectiveAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly canIngest: boolean;
  readonly canStoreMetadata: boolean;
  readonly canStoreHeadline: boolean;
  readonly canStoreExcerpt: boolean;
  readonly canDerive: boolean;
  readonly canModelProcess: boolean;
  readonly canDisplayTitle: boolean;
  readonly canDisplayExcerpt: boolean;
  readonly canDisplayDerived: boolean;
  readonly canAlert: boolean;
  readonly canExport: boolean;
  readonly canRetainHistory: boolean;
  readonly canHistoricalReplay: boolean;
  readonly maxExcerptChars: number;
  readonly retentionDays: number | null;
  readonly attributionText: string | null;
  readonly termsReference: string;
  readonly termsEvidenceSha256: string;
  readonly reviewer: string;
}

export const RIGHTS_PURPOSES = [
  "INGEST", "STORE_HEADLINE", "STORE_EXCERPT", "DERIVE", "MODEL", "DISPLAY_TITLE", "DISPLAY_EXCERPT",
  "DISPLAY_DERIVED", "ALERT", "EXPORT", "HISTORY", "REPLAY",
] as const;
export type RightsPurpose = (typeof RIGHTS_PURPOSES)[number];

/** The flag dependencies the database enforces with CHECK constraints. Returns the first violation. */
export function rightsPolicyInconsistency(p: SourceRightsPolicy): string | null {
  if (!SOURCE_ID.test(p.sourceId)) return "invalid_source_id";
  if (!Number.isInteger(p.version) || p.version < 1) return "invalid_version";
  if (!SHA256.test(p.termsEvidenceSha256)) return "invalid_terms_evidence_sha256";
  if (p.termsReference.trim().length === 0) return "missing_terms_reference";
  if (p.reviewer.trim().length === 0) return "missing_reviewer";
  if (parseInstant(p.expiresAt, "expiresAt") <= parseInstant(p.effectiveAt, "effectiveAt")) return "expiry_not_after_effective";
  if ((p.status === "REVOKED") !== (p.revokedAt !== null)) return "revocation_mismatch";
  if (!Number.isInteger(p.maxExcerptChars) || p.maxExcerptChars < 0 || p.maxExcerptChars > 4000) return "invalid_max_excerpt_chars";
  if (!p.canStoreExcerpt && p.maxExcerptChars !== 0) return "excerpt_length_without_excerpt_right";
  if (p.retentionDays !== null && (!Number.isInteger(p.retentionDays) || p.retentionDays < 1 || p.retentionDays > 3650)) return "invalid_retention_days";
  const rules: ReadonlyArray<[boolean, boolean, string]> = [
    [p.canStoreHeadline, p.canStoreMetadata, "headline_requires_metadata"],
    [p.canStoreExcerpt, p.canStoreMetadata, "excerpt_requires_metadata"],
    [p.canDerive, p.canIngest && p.canStoreMetadata, "derive_requires_ingest_and_metadata"],
    [p.canModelProcess, p.canDerive, "model_requires_derive"],
    [p.canDisplayTitle, p.canStoreHeadline && p.canDerive, "display_title_requires_headline_and_derive"],
    [p.canDisplayExcerpt, p.canDisplayTitle && p.canStoreExcerpt, "display_excerpt_requires_title_and_excerpt"],
    [p.canDisplayDerived, p.canDerive, "display_derived_requires_derive"],
    [p.canAlert, p.canDisplayTitle && p.canDerive, "alert_requires_display_title_and_derive"],
    [p.canExport, p.canDisplayTitle, "export_requires_display_title"],
    [p.canRetainHistory, p.canStoreMetadata, "history_requires_metadata"],
    [p.canHistoricalReplay, p.canRetainHistory, "replay_requires_history"],
  ];
  for (const [flag, requirement, code] of rules) if (flag && !requirement) return code;
  return null;
}

/**
 * NULL when the purpose is permitted at `at`, otherwise a refusal code identical to the database gate.
 * `enabled` is the source registry switch; it gates INGEST only (stopping collection does not erase
 * already-recorded, still-licensed evidence).
 */
export function rightsRefusal(policy: SourceRightsPolicy | null, at: Date, purpose: RightsPurpose, enabled: boolean): string | null {
  if (policy === null) return "no_rights_recorded";
  const t = at.getTime();
  if (!Number.isFinite(t)) return "invalid_clock";
  if (parseInstant(policy.effectiveAt, "effectiveAt") > t) return "rights_not_yet_effective";
  if (parseInstant(policy.expiresAt, "expiresAt") <= t) return "rights_expired";
  if (policy.revokedAt !== null && parseInstant(policy.revokedAt, "revokedAt") <= t) return "rights_revoked";
  if (policy.status !== "APPROVED") return "rights_" + policy.status.toLowerCase();
  const allowed: Record<RightsPurpose, boolean> = {
    INGEST: policy.canIngest && policy.canStoreMetadata,
    STORE_HEADLINE: policy.canStoreHeadline,
    STORE_EXCERPT: policy.canStoreExcerpt,
    DERIVE: policy.canDerive,
    MODEL: policy.canModelProcess,
    DISPLAY_TITLE: policy.canDisplayTitle,
    DISPLAY_EXCERPT: policy.canDisplayExcerpt,
    DISPLAY_DERIVED: policy.canDisplayDerived,
    ALERT: policy.canAlert,
    EXPORT: policy.canExport,
    HISTORY: policy.canRetainHistory,
    REPLAY: policy.canRetainHistory && policy.canHistoricalReplay,
  };
  if (purpose === "INGEST" && !enabled) return "source_disabled";
  if (!allowed[purpose]) return "purpose_not_permitted:" + purpose.toLowerCase();
  return null;
}

export function assertRights(policy: SourceRightsPolicy | null, at: Date, purpose: RightsPurpose, enabled: boolean): SourceRightsPolicy {
  const refusal = rightsRefusal(policy, at, purpose, enabled);
  if (refusal !== null || policy === null) throw new FundamentalsError("SOURCE_RIGHTS_REFUSED", refusal ?? "no_rights_recorded");
  return policy;
}

/** Every purpose with its current decision; used for coverage reporting and audits. */
export function rightsMatrix(policy: SourceRightsPolicy | null, at: Date, enabled: boolean): Readonly<Record<RightsPurpose, string | null>> {
  return Object.fromEntries(RIGHTS_PURPOSES.map(p => [p, rightsRefusal(policy, at, p, enabled)])) as Record<RightsPurpose, string | null>;
}
