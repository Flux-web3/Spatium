# Build 28 — security audit, unified health report, release certificate

Date: 20 Dec 2026.

Status:
- Code is **implemented and locally verified**.
- The production findings come from **read-only** checks: the Supabase security advisor on `spatium-prod`.
- Nothing has been deployed, and production has not changed.

## 1. Security audit

| # | Finding | Evidence | Severity | Action |
|---|---|---|---|---|
| A1 | 50 functions in production have a role-mutable `search_path` (Supabase lint 0011). | Supabase security advisor, `spatium-prod`, 20 Dec 2026 07:18 UTC. | low (the `vie*` schemas have no `anon`/`authenticated` USAGE) | **Fixed in the repository by migration 041 (pending in production).** New test `[SEC01]` proves both halves: at 039 the catalogue has mutable paths, and after all migrations there are none in `vie`, `vie_app` or `vie_pub`. Applying 041–050 needs owner approval. |
| A2 | `pg_net` is installed in schema `public` (lint 0014). | Same advisor run. | low | **Not changed.** `pg_net` is Supabase-managed and used by pg_cron scanning. Moving it is a production configuration change that needs owner approval and a maintenance check of every `net.http_*` caller. |
| A3 | Four legacy SECURITY DEFINER functions can be executed by PUBLIC. | Build 21 audit S2; the 041 test run re-confirmed the same four. | low | Already recorded as an owner-accepted entry in `db/security/definer-allowlist.json`. `security-catalog.integration.mjs` fails on any new one. |
| A4 | Dependencies. | `npm audit` (production and development dependencies): 0 vulnerabilities at every severity. | none | None. |
| A5 | Secrets in tracked files. | `git grep` for cloud keys, private keys, GitHub tokens, JWTs and Telegram bot tokens. | none | Only obvious test fixtures (`…FixtureTokenForTestsOnly…`). |
| A6 | New B27 endpoint `assets.detail`. | Contract plus integration tests. | n/a | Session required (401 without one). The feature needs market publication (403 otherwise). The symbol is matched against `^[A-Z0-9]{2,24}$`. The `read` rate-limit class applies. Data comes only from views already filtered for publication rights. |
| A7 | New B27 flag `alerts.driver_explanation.enabled`. | Contract readiness check: every flag defaults to false. | n/a | Owner-controlled, default off. With the flag off, the delivery path makes no extra lookup (`[PI15f]`). |

Nothing in this build weakens RLS, rights checks, validation or release gates. No SECURITY DEFINER shortcut was added. `verify_jwt` is unchanged.

## 2. Unified health report — `node apps/worker/dist/admin.js ops:health-report`

The report is read-only. Exit codes:
- `2`: failing
- `1`: degraded, or a check could not run
- `0`: ok

| Section | Source | Failure classes |
|---|---|---|
| `database` | Connection, server version, size | `error` |
| `migrations` | `vie.schema_migrations` against `db/migrations` | `pending_migration` (degraded), `policy_violation` (an applied version unknown to the repository) |
| `operational:*` | 047 `vie.operational_health()`: market data, ingestion, daily engine, scheduler, Telegram updates | `stale`, `threshold`, `missing_migration` (047 not applied → `unavailable`) |
| `storage` | 050-aware `collectStorageReport` against the 500,000,000-byte Free quota | `threshold` |
| `backups` | `backupFreshness` (B24) | `stale`, `threshold` |
| `telegram:adapter` | Sender readiness | `not_configured` (listed as `not_checked`) |
| `fundamentals` | Enabled `vie.fi_content_sources` against owner approval `fundamentals_ingestion` | `policy_violation` |
| `strategies` | Signals written in the last 7 days against approval `strategy_engine` | `policy_violation` |
| `api` | Optional `SPATIUM_PRODUCT_HEALTH_URL` probe (https, or http on localhost; 5 s; no redirects) | `error`; when absent, `not_configured` (`not_checked`) |

Rules:
- An unknown state is never ok. A probe that throws is `unavailable`, which counts as degraded.
- Approvals are read from `release/approvals.json` (or `SPATIUM_RELEASE_APPROVALS`). If that file is unreadable, nothing counts as approved.

Expected result on production today (not run; it would need the production connection string on an operator machine):
- `migrations` degraded: 11 pending.
- `operational` unavailable: 047 is not applied.
- `storage` failing: over quota.
- `backups` failing: the last verified backup is about 10 days old.

## 3. Release certificate — `node scripts/release-certificate.mjs --evidence <evidence.json>`

`CERTIFIED` (exit 0) requires **all** of the following for the exact commit:

1. A clean working tree.
2. The release gate passes with `--deploy-migrations`.
3. Every migration after `productionApplied` has an owner approval (version, approver, date).
4. Test evidence for this commit, from a run that completed (`complete: true`), with every step passed. The evidence must be class `ci`, or the owner must have recorded `release.localEvidenceAcceptedFor = <commit>` and `localEvidenceAcceptedBy`. A local run is never upgraded to CI.
5. No research-registry entry is production-eligible, and no unapproved capability is on in `render.yaml`.
6. `release.approvedCommit = <commit>`, together with `approvedBy` and `approvedAt`.

Any missing input is a named blocker.

`scripts/ci-local.sh` now writes `evidence.json` (class `local`, commit, per-step result) on every exit, including failures.

Tests:
- `[RC01]`: a fully approved fixture certifies, so the check is not vacuous.
- `[RC02]`: each of 11 conditions blocks on its own.
- `[RC03]`: local evidence needs an acceptance that names the commit.
- `[RC04]`: a capability switched on blocks through the gate.
- `[RC05]`: the real repository today is `NOT_CERTIFIED`, with the real blockers.
