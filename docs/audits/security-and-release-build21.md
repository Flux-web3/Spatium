# Build 21: security audit and release automation (19 Dec 2026)

Labels: **verified (prod, read-only)**, **verified (local test)**, **code read**.

## Security findings

| # | Finding | Severity | Status |
| --- | --- | --- | --- |
| S1 | 24 SECURITY DEFINER functions after 047; all pin `search_path = pg_catalog, pg_temp`; exactly two belong to fundamentals (`vie.fi_source_rights_refusal`, `vie.fi_event_version_display_refusal`), whose necessity is recorded (product role has no USAGE on `vie`; INVOKER fails with "permission denied for schema vie", ADR 0016). No new DEFINER added by 045-049 (048 and 049 are plain views). | info | **verified (local test)**: `security-catalog.integration.mjs` |
| S2 | Four legacy DEFINER functions are EXECUTE-able by PUBLIC (`vie.market_alert_audience`, `scan_daily_fingerprint`, `scan_entitlement`, `scan_excluded_base`). In production `anon`/`authenticated` have no USAGE on `vie`, `vie_app` or `vie_pub`, so they cannot reach them. Defence-in-depth fix: `REVOKE EXECUTE … FROM PUBLIC` plus explicit grants to the callers. Not done here because callers (pg_cron as owner, `vie_engine`, triggers) must be mapped first. | low | **verified (prod, read-only)**; recorded as accepted in `db/security/definer-allowlist.json`; owner decision |
| S3 | Restore test restored into the production cluster (pg_restore used the source connection). | medium (quota, data copy) | fixed (Build 16) **verified (local test)** |
| S4 | Restore target name was interpolated into `CREATE DATABASE` without validation when supplied by a caller. Not reachable from the CLI (derived from the sanitised backup id). | low | fixed: identifier check |
| S5 | Dynamic SQL audit of `apps/` and `packages/`: interpolations are table names from a static catalogue (`retention-service.ts`), validated role names, the sanitised restore target, constant column lists and the candle relation chosen from two constants (046). No user input reaches SQL text. | info | **code read** |
| S6 | Telegram identity: Mini App initData HMAC verification and webhook secret token are unchanged; webhook is store-then-ack and idempotent on `update_id`. | info | **code read** (Build 16) |
| S7 | RLS stays as designed (not blanket-enabled); no table or view in `vie*` grants anything to PUBLIC; publication views read `vie.signals` only through `forward_shadow`; the product role cannot read `vie.fi_*` research tables. | info | **verified (local test)** |
| S8 | Feature flags: every gated `*_ENABLED/_APPROVED/_AUTHORIZED` flag is read with a strict `=== "true"` comparison or a strict parser that defaults to false (fail closed). | info | **verified (unit test)** |

## Release automation

- `scripts/check-migrations.mjs`: contiguous numbering, up/down pairs, recorded version equals file name, and for 041+ replay and down path in `validate-migrations.sh`, a smoke file, reviewed destructive statements (`db/security/destructive-reviewed.json`), DEFINER search_path and allowlist, and no grants to PUBLIC/anon/authenticated. It also generates `docs/MIGRATION-DEPENDENCY-MAP.md`, and CI fails if the map is stale.
- `scripts/release-gate.mjs` with `release/approvals.json`: blocks when a gated capability is on in `render.yaml` without a recorded owner approval, when an unregistered flag is `true`, when a flag is not fail-closed, when migrations are inconsistent, or (with `--deploy-migrations`) when unapproved migrations would reach production. Two existing production settings (`SPATIUM_PRODUCT_ENABLED`, `SPATIUM_PUBLICATION_RIGHTS_APPROVED`) are recorded as `recorded_from_repository` with their repository evidence; the owner should confirm them.
- CI (`ci.yml`) runs both before `npm run verify`. **CI has not run**: Actions do not start ("recent account payments have failed or your spending limit needs to be increased").
- `scripts/ci-local.sh` runs the same steps locally.

## Migration sequence (040-049)

| # | Purpose | Branch | Production |
| --- | --- | --- | --- |
| 040 | strategy-neutral evaluations | base | applied |
| 041 | pin function search_path | #76 | pending |
| 042-044 | fundamentals foundation, surge context, forecast research | #74 | pending |
| 045 | bounded mirror and observation retention | #77 | pending |
| 046 | derive 5m baseline from scan_bars; drop mirror trigger and duplicate index | builds 15-21 | pending |
| 047 | operational health report | builds 15-21 | pending |
| 048 | surge market scope: `price_change_pct` and count-only `market_concurrency` on `v_fi_surge_explanations` (public-audience surges only) | build 18 | pending |
| 049 | `vie_app.v_public_volume_surges`: 48 h public-audience surge feed for the volume dashboard; SELECT to `vie_product_app` only | build 20 | pending |

The full dependency map is in `docs/MIGRATION-DEPENDENCY-MAP.md`. 046 depends on 045 and checks for it.
