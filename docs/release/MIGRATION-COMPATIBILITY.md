# Migration compatibility matrix: 040–051, production application vs this release

**Production application:** `8801c02` (what Render last deployed; Render is suspended today).
**Bridge:** PR #85 (the old application plus the migrations and the resolved reader). **Candidate:** PR #80. **Production ledger:** 001–039, with checksum drift on 019–025.
**Machine-readable source:** `release/migration-compatibility.json`. `scripts/release/compat.mjs` checks every
claim below against the migration SQL and against both applications' database references, on every CI run
(policy: [MIGRATION-POLICY.md](MIGRATION-POLICY.md)).

## How this was established

Each claim was checked against the SQL and the code, and run on PostgreSQL 17 where possible.

- **SQL:** every 040–051 up and down file. The validator parses each statement for drops, replacements,
  deletions, cron jobs and destructive ALTERs.
- **Production code:** `8801c02` checked out and built. Its 149 `vie.`/`vie_app.` references are recorded in
  `release/production-app-requirements.json`.
- **Production suites on the release schema:** 040–051 laid over the `8801c02` tree, then its own suites run
  against that schema (local, 22 Dec 2026). Integration: **117/117 pass**. Mini App E2E: **8/8 pass**.
- **Hazard tests** (`test/integration/old-app-compatibility.integration.mjs`, OC0–OC4): the `8801c02` build,
  run against databases at 039, 040, 045, 046 and 051. **5/5 pass**.
- **History check:** `8801c02` ships 001–039 byte-identical to this release. No historical migration was
  rewritten.

**What this does not show:** production data volumes, production lock contention, or production traffic.
These runs are local rehearsals, not production verification.

## Matrix

Columns, in order:
- **Old app runs after it?** Can the production application keep running once this migration is applied?
- **New app needs it?** Does the candidate need it?
- **Changes or removes?** Does it change existing data or remove objects?
- **Old queries valid?** Do the production application's queries stay valid?
- **Coexist?** Can both versions run against it at the same time?
- **Roll back app?** Can the application be rolled back to `8801c02` after it?
- **Downtime?** Does it reduce functionality or cause downtime?

| Migration | Class | Old app runs after it? | New app needs it? | Changes or removes? | Old queries valid? | Coexist? | Roll back app? | Downtime? |
|---|---|---|---|---|---|---|---|---|
| 040 strategy-neutral evaluations | expand | yes | **yes** (writes `evaluation_payload`) | Two columns with constant defaults plus CHECKs; existing rows get the defaults. Removes nothing. | yes: the old inserts list their columns explicitly (`research-repository.ts`) | yes | yes | no; brief metadata lock on `strategy_evaluations` |
| 041 function `search_path` | expand | yes | no | Sets `search_path` on 50 functions; bodies unchanged. | yes | yes | yes | no |
| 042 fundamentals foundation | expand | yes | no (reads with a 42P01 fallback) | New objects only. | yes | yes | yes | no |
| 043 surge context | expand | yes | no (fallback) | New objects only. | yes | yes | yes | no |
| 044 forecast research | expand | yes | no | New objects only; forecasts fixed `NOT_RELEASED`. | yes | yes | yes | no |
| **045** retention | operational | yes | no | Swaps the append-only triggers for guards that still refuse application mutations; replaces `scan_prune`. **Deletes nothing when applied** (see F3). | yes (OC3; full suites) | yes | yes | no; brief ACCESS EXCLUSIVE on two tables |
| **046** derived 5m baseline | **contract** | **degraded** | no (resolved view with fallback) | **Drops the `scan_bars → market_candles` mirror trigger** and one index; adds `bar_retention_days ≥ 9` CHECK. | queries run, but **the 5m read returns no new bars** (OC2) | yes, with reduced old-app function | yes, degraded (F2); the bridge is not affected | **baseline observations go stale** under the old app; surge alerts unaffected |
| 047 operational health | expand | yes | no (operator report) | New function. | yes | yes | yes | no |
| **048** surge market scope | expand | yes | no (`to_jsonb` read, null when absent) | `CREATE OR REPLACE VIEW vie_app.v_fi_surge_explanations` appends 2 columns; existing columns and grants kept. | yes: the old app does not read this view | yes | yes | no |
| **049** public surge feed | expand | yes | **yes** (no fallback) | New view granted to `vie_product_app`. | yes | yes | yes | no |
| **050** storage growth control | operational | yes | no | New tables and functions; a daily `spatium-storage-sample` cron job that writes and trims only its own table; the mirror guard additionally allows owner-run retirement of byte-identical copies. **Deletes nothing when applied.** | yes | yes | yes | no |
| **051** product schema status | expand | yes | **yes** (the product schema gate) | New view `vie_app.v_schema_migrations` and append-only `vie.schema_migration_compatibility`. | yes | yes | yes | no |

## Every application on every level

Measured by `scripts/ops/rehearse-auto-deploy.mjs` (step 10): the real applications and the real baseline engine on
PostgreSQL 17, each level applied one migration at a time. Values are health status / baseline of a new bar.

| Level | Old `8801c02` | Bridge (PR #85) | Candidate (PR #80) |
|---|---|---|---|
| 039 | 200 / fresh | 200 / fresh | **503**, refused by its schema gate |
| 040–045 | 200 / fresh | 200 / fresh | **503** |
| 046–050 | 200 / **stale** | 200 / fresh | **503** |
| 051 | 200 / **stale** | 200 / fresh | 200 / fresh |

The old application's own suites pass on the stage levels 044, 046 and 051 (integration 117/117, Mini App E2E 8/8 at each).

**Consequence:** with auto-deploy ON, the bridge is the only tree that may be on `main` while migrations are applied, and
the candidate may be merged only at 051. Order: [AUTO-DEPLOY-RELEASE.md](AUTO-DEPLOY-RELEASE.md).

## Per-migration audit

The columns answer: what the old application reads or writes there, whether the down file restores the old behaviour,
what is deleted, and what happens to scheduled jobs. "Safe while the old application is deployed" is **yes** for all
twelve; 046 with stale baselines.

| Migration | Objects | Old application's use | Down migration | Data deleted or hidden | Jobs |
|---|---|---|---|---|---|
| 040 | alters `strategy_evaluations` (2 columns, CHECKs) | writes it, listing columns; defaults apply | drops the 2 columns and what the candidate wrote in them | none | none |
| 041 | alters 50 functions (`search_path`) | calls them; bodies unchanged | resets `search_path` | none | none |
| 042 | creates the fundamentals tables, views, functions | none | drops them and any rows in them | none | none |
| 043 | creates the surge context tables, views, functions | none | drops them | none | none |
| 044 | creates the forecast tables | none | drops them | none | none |
| **045** | replaces 2 append-only triggers and `scan_prune`; creates the retention policy log | engine reads `market_candles`, writes observations; the cron job calls `scan_prune` | restores the triggers and the old `scan_prune`; rows deleted by an enabled policy come back only from a backup | none on apply; both policies are off | hourly `scan_prune` runs the new body; same deletions as before until the owner enables a policy |
| **046** | drops the `scan_bars` mirror trigger and one index; creates `market_candles_resolved`; adds a CHECK | engine reads `market_candles`: **no new bars** | restores trigger and index; missed bars need the backfill SQL, for as long as `scan_bars` holds them | none; new bars are readable only through the view | none |
| 047 | creates `operational_health` | none | drops it | none | none |
| 048 | replaces one view of 043 | none | restores the view | none | none |
| 049 | creates `v_public_volume_surges` | none | drops it | none | none |
| **050** | creates storage tables and functions; replaces `storage_diagnostics` and the candle guard | none directly; the guard still refuses its deletes | drops them; retired copies stay readable only through 046's view | none on apply; retirement is owner-run with a dry run by default | adds a daily storage sample that trims its own table |
| 051 | creates the ledger view and the declarations table | none | drops them; the candidate then refuses to serve | none | none |

**After the mirror was retired (R1), 046 must not be reverted** without copying the retired bars back first: the old
reader would miss them.

## Findings

### F1: the production backup and schema checks refuse the release's migrations (migration-before-deploy hazard)

**What happens:**
- The database workflow's backup, the production worker and the admin schema status
  all check the schema. (The backup ran nightly until PR #84 removed its schedule.)
- All three call `validateSchema`, which refuses applied versions the production code does not ship and
  refuses checksum drift.
- So from the first release migration until `main` carries the release, every backup from that workflow stops at
  "Schema integrity status".

**Already the case before C1:** the scheduled runs since 13 Dec 2026 failed on the 019–025 drift. Seen read-only
in the run logs, e.g. run 51033427618: `checksum_mismatch:019…025`. OC1 reproduces this with the `8801c02`
code.

**Resolved by the bridge release:** its tooling ships 040–051 and is on `main` before the first migration runs (test
BR1). A0′ remains the release's backup. The 019–025 drift stops the schema check until C1.

### F2: 046 is a contract step for the production application

**What breaks:**
- The production baseline engine reads 5m bars from `market_candles` (`candle-repository.ts` `loadCandles`).
- 046 removes the trigger that copied scanner bars there, so the old engine gets no new bars and VIE-001 v2
  baseline observations stop refreshing.
- Surge rules read `scan_bars` and are unaffected. The old admin can no longer set `bar_retention_days` below
  9; the change is refused, not corrupted.

**Evidence:** OC2 shows it directly — the bar is visible at 045 and invisible at 046, while the release
reads it through `market_candles_resolved`.

**Rolling back:**
- **The bridge** reads through the resolved view and is not degraded. It is the rollback target.
- **Running `8801c02`** after 046 brings the degradation back. It is not an outage. The guard's rules refuse a
  revert to it once 046 is applied, but that revert also removes the guard job: only branch protection would stop it.
- **Removing the degradation:** run 051→046 down, then `scripts/ops/sql/backfill-baseline-mirror-after-046-rollback.sql`.
  046 down restores the trigger for new bars only; the backfill re-mirrors the eight-day window the old
  engine reads (RR3).

### F3: 045 originally enabled irreversible deletion as a side effect of being applied (fixed)

**As first written:**
- 045's new `scan_prune` deleted 5m mirror candles older than 10 days and baseline observations older than
  14 days.
- It did so at the next hourly `market-prune` pg_cron run (:37) after the migration was applied, with no
  separate approval.
- Mirror rows older than `scan_bars`' retention (`bar_retention_days`, 15 on production) would then exist
  only in a backup.
- The 045 down comment wrongly said `scan_bars` keeps 34 days.

**Now:**
- Both deletions run only after the owner enables each policy:
  ```sql
  vie.set_retention_policy(policy, true, actor, reason, backup_evidence)
  ```
- Enabling without backup evidence is refused by a CHECK.
- Every switch goes to append-only `vie.retention_policy_changes`.
- `scan_prune` reports `mirrorRetention`/`observationRetention`.
- The guards refuse retention deletes while a policy is off.
- The down comment is corrected.

**Tests:** `smoke_045.sql`, OC3, RR4.

**What is unchanged:**
- The deletions `scan_prune` already made before this release (`scan_bars` by `bar_retention_days`,
  `scan_log` 7 days, `market_alerts` 30 days, `scan_requests` 1 hour).
- These are production behaviour since 016. The validator records them as pre-existing.

## Old/new rules for the schema checks

The product schema gate, the worker, the backup and the admin schema status share one rule
(`evaluateLedger`):

- **Exact match required:** every shipped migration must be applied with its exact checksum.
- **Newer versions:** an applied version newer than the image's latest is tolerated **only** if its own SQL
  declares it `previous_release_compatible` in `vie.schema_migration_compatibility`.
- **Who may declare:** from 052, only expand migrations may declare. The validator enforces that each
  declaration matches the manifest.
- **Everything else** — undeclared, older or forked versions — closes the gate.

This lets a future expand migration be applied while this release serves, with no outage. A contract
migration still closes the gate, so it must ship with the release that needs it.
