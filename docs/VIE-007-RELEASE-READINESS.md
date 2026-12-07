# VIE-007 — Unified release readiness (`vie:release:readiness`)

**Status:** implemented and tested locally (Stage 8). It is read-only. It records no approval and activates nothing.
**Code:** `apps/worker/src/readiness/` (`model.ts`, `engine.ts`, `evidence.ts`, `contract.ts`, `cli.ts`) · **Tests:** `test/worker/release-readiness.test.mjs`, `test/integration/release-readiness.integration.mjs`

## Usage

```
npm run admin -- vie:release:readiness                       # database mode (default): READ ONLY transaction
npm run admin -- vie:release:readiness --offline true        # tracked config + environment only
npm run admin -- vie:release:readiness --fixture qualified   # labelled synthetic evidence (never passes)
options: --at <ISO-8601 UTC>  --format text|json|both (default both: JSON on stdout, summary on stderr)
         --output <file.json> (mode 0600)  --repo-root <dir>
```

| Exit code | Meaning |
|---|---|
| 0 | Evaluated, and every gate is green on non-fixture evidence |
| 3 | Evaluated, not ready (blockers listed) |
| 1 | The evaluation itself failed (bad flag, unreachable database, …) |

`evaluation.status = "completed"` only says the checks ran. Readiness is stated by `releaseReady`, `verdict` and the gate states. A successful run does not mean any gate passed.

## Gates

| # | Gate | Target | Evidence evaluated | Typical blockers today |
|---|---|---|---|---|
| 1 | Provider and data rights | owner_approved | Entitlements per venue × product × activity through the existing `activityRefusal` policy; operating territory | `rights_not_approved`, `operating_territory_not_recorded` (#3) |
| 2 | Instrument eligibility | owner_approved | Release allowlist approval; mapping lifecycle and metadata freshness (168 h) | `instrument_allowlist_not_owner_approved`, `mapping_missing` |
| 3 | Feed qualification | qualified | Daily feed-quality reports (48 h), continuity, gaps, invalid windows, non-fixture trade-derived aggregates, threshold approval | `feed_quality_thresholds_not_approved`, `feed_report_missing` |
| 4 | Research policy | owner_approved | VIE-001 tracked versus registered policy (hash), approval; VIE-006 definitions and anomaly policy registered by hash and approved | `vie001_policy_provisional` (#1), `vie006_*_provisional` |
| 5 | Historical and statistical validation | qualified | Frozen S05 protocol; coverage on exchange-class data (168 h); one-shot OOS evaluation per instrument under the protocol hash; every spot **and perpetual** cost item (fees, funding history, margin tiers, liquidation semantics, mark/index prices, spread, slippage); accepted Stage 9 results | `cost_evidence_not_approved` (#6), `stage9_results_not_accepted` |
| 6 | Operations | operationally_verified | Production environment; schema checksums; backup configuration; off-site destination and KMS approval; **production-class** verified backup within max age; passed restore drill no older than the backup by more than 7 days; approved retention; RPO/RTO approval; Stage 10 operations components | `offsite_backup_and_kms_not_approved`, `rpo_rto_not_approved` (#2) |
| 7 | Telegram bot and Mini App | operationally_verified | Product contract valid and owner-approved; declared modules and tests present on disk for bot, Mini App and backend components; device-matrix evidence | `product_contract_not_owner_approved`, `component_not_implemented` (#23) |
| 8 | Authentication, security, entitlements | operationally_verified | Contract validity and approval; security, entitlement and payment components; independent security review; no static test authenticator in production | `security_review_missing`, `component_not_implemented` |
| 9 | Publication, payment and release authorization | owner_approved | Owner authorization for collection, Telegram delivery, publication and deployment; VIE-005 lifecycle acceptance (#8); approved benchmark policy; approved release scope. **Payments are optional:** disabled and unauthorized payments raise no blocker, but any capability *enabled* without authorization is a critical blocker. `SPATIUM_COMMERCIAL_AUTOMATION_ENABLED` counts as payments. Once payments are enabled or authorized, the commercial terms must be authorized (critical), and any plan with unverified Telegram acceptance (the 24,000 Stars annual invoice) is reported | `*_not_authorized`, `commercial_terms_not_authorized`, `plan_annual_unverified_in_telegram_test_environment`, `signal_lifecycle_not_accepted`, `release_scope_not_approved` |

**Release scope** (`spatium-release-scope@v1-proposed`, provisional):
- venues: Binance, Bybit;
- products: spot, linear_perpetual;
- symbols: BTCUSDT, ETHUSDT, SOLUSDT.

## State vocabulary

| Kind | States |
|---|---|
| Gate state | `blocked` > `evidence_missing` (also used for stale or mismatched evidence) > `fixture_only` > target (`qualified`, `operationally_verified` or `owner_approved`). A gate is green only when its state equals its target. |
| Implementation state (per gate) | `specified`, `implemented` or `tested`. This is software only; it never implies data qualification or approval. |
| Blocker kinds | `blocked`, `evidence_missing`, `stale`, `mismatch`, `fixture`. Each blocker names its scope, the evidence that would clear it and the linked issue. Some are critical: schema integrity, invalid contract, enabled-without-authorization, test authenticator in production. |

## Fail-closed rules

- Unknown or unreadable evidence is `evidence_missing`, never satisfied. Offline mode therefore can never be green.
- Approval only counts with an attributable record (`approvedBy`, `approvedAt`, `evidenceRef`). No such store exists yet, so **real evaluations are always NOT_READY**. This is deliberate: the command does not invent an approval system to make a gate pass.
- A tracked register file that claims `approved*` is mapped to `approval_claimed_in_file_unverified`, which the rights policy refuses.
- Fixture evidence adds `fixture_evidence_only` to every gate and forces `releaseReady = false`.
- `test_only` backups and restore drills never satisfy durability.
- A capability is treated as enabled whenever it cannot be confirmed disabled. Examples: invalid Telegram configuration; `SPATIUM_PAYMENTS_ENABLED` or `SPATIUM_COMMERCIAL_AUTOMATION_ENABLED` set to anything except empty or `false`; active mappings or collecting series in the database count as collection.

## Report

JSON schema `spatium-release-readiness-v1`, serialized as canonical JSON. Fields:
- `evaluation` (time, mode, evidence origin), `releaseReady`, `verdict`, `summary`;
- `dimensions`: real-data qualification, research policy, operational readiness, product readiness, authorization and implementation;
- `versions` with hashes: release profile, product contract, VIE-001, VIE-006 registry and anomaly policy, S05 protocol, cost register;
- `gates` with checks and blockers; the flattened `blockers`;
- `evidence` refs with SHA-256 of each config file and database payload;
- `boundaries`;
- `evidenceFingerprint`, a hash of the inputs only (independent of evaluation time and ref order);
- `reportFingerprint`, a hash of the whole report.

Identical inputs and `--at` give byte-identical output.

## Read-only guarantees

- Database mode runs every query inside one transaction opened with `SET TRANSACTION READ ONLY`. PostgreSQL rejects any write with SQLSTATE 25006. Repository write paths are refused by a query-only view.
- The integration test records every statement and compares row counts of every `vie`/`vie_pub` table before and after.
- No network access, exchange contact, Telegram call, publication, payment or deployment happens.

## Current results (7 December 2026)

`--offline true --at 2026-12-07T00:00:00Z` on this branch with a safe environment:
- **NOT_READY**: 0/9 gates green, every gate `blocked`, 0 critical blockers.
- Implementation: `specified` for gates 6–8 (Stage 10 components not built); `tested` elsewhere.
- The qualified fixture reaches `fixture_only` on all nine gates with only the fixture blocker, which demonstrates that every gate is reachable. The same evidence with a non-fixture origin evaluates READY (unit test R04); no collector produces such evidence.

## Tests

| Suite | Count | Covers |
|---|---|---|
| Unit (commercial) | 38 | Tracked terms (AC-COM-01..07); 27 commercial mutations (inexact or fractional discounts, totals, recurring price/period, quarterly as recurring, annual verified without evidence, offers on other plans, stacking, extra routes, recurring first month, missing second-purchase disclosure, automatic activation while proposed, terminal and eligibility-restoring trial transitions, authorization-record mismatches, currency); flag and acceptance requirements; exact discounts; UTC month entitlements with end-of-month and leap-year clamping; half-open expiry; refusal while proposed; flag gating; both routes end to end; mutual exclusivity and no repeat; plan invoices with the annual plan withheld; readiness blockers |
| Unit | 41 | Contract validity and 20 contract mutations; reachability; payments optional; qualified and partial fixtures; real repository state; every gate's failure states (missing, stale, mismatched, provisional, unapproved, enabled-without-authorization); environment capabilities; missing repository; determinism and fingerprints; report shape; CLI exit codes, output file mode and flag validation |
| PostgreSQL 17 integration | 5 | Database mode on a fresh schema; READ ONLY transaction with no row changes; blockers from seeded entitlements, test-only versus production backups and a failed restore; determinism with `--at`; CLI subprocess exit codes 3, 1 and offline |
