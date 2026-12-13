# CFIE release gates

CFIE ([ADR 0016](../DECISIONS/0016-crypto-fundamental-intelligence-engine.md)) reaches production only when every gate below is checked, in order, with evidence linked in the release PR.

- Gates 1–4 can be verified by engineering.
- Gates 5–9 are **owner decisions** and cannot be satisfied by code.

Production facts this plan relies on (read-only checks, 12 Dec 2026):
- The Supabase schema is at migration 039. 040 is not applied.
- Render `spatium` (Free) is live from `main`.
- Migrations run only through the manually dispatched `.github/workflows/spatium-database.yml` (`operation: migrate`). A merge or deploy never applies them.
- The product API answers `provisioned: false` for fundamentals until 042/043 exist.
- **Migration order (13 Dec 2026):** 040 → 041 search_path hardening (PR #76, no fundamentals dependency) → 042–044 fundamentals. This PR is stacked on PR #76. The production workflow applies *all* pending migrations, so merging this PR to the deploy branch queues 040–044 together.

| # | Gate | Evidence required | Status |
|---|---|---|---|
| 1 | **Isolated migration replay.** 001→044 up, smoke, down, re-apply, smoke on PostgreSQL 17, including the 041 search_path smoke re-run with 042–044 applied and the final rollback 044→041 | `bash test/postgres/validate-migrations.sh` exit 0 | Passed locally (Docker PG17, 13 Dec 2026) |
| 2 | **Tests.** Unit, integration, browser E2E | Test logs | Passed locally on the stacked branch (13 Dec 2026): `npm test` 682/682; full integration 125/125; browser E2E 15/15 (Mini App E1–E8 and `/fundamentals` FE1–FE7). Typecheck and build clean. The 7 earlier pre-existing failures were fixed in PR #76. |
| 3 | **CI on the PR.** GitHub Actions green | Actions run | **Blocked.** The GitHub Actions quota is exhausted (owner report). No run may be claimed. |
| 4 | **Production dry-run.** On a Supabase branch or a restored backup at 039: apply 040, then 042–044; run `smoke_042..044.sql`; read the views as `vie_product_app`; run the down migrations | Command log | Not attempted. Needs an isolated copy of production. |
| 5 | **Migration 040 decision.** 040 must be applied before 042 (ordering) | Owner approval | **Owner decision required** |
| 6 | **SECURITY DEFINER exception.** Accept the two read-only rights functions (ADR 0016 §11) | Owner approval | Engineering evidence complete: necessity proven (INVOKER fails for the product role), boundary asserted in `smoke_042.sql`. **Owner decision required** |
| 7 | **Source rights.** For each source to enable, recorded terms evidence and a per-purpose grant (RUNBOOK §1) | `fi:status` output | **Owner decision required.** No source is approved. |
| 8 | **Publication.** Turn on `fundamentals.publication.enabled` (production publication lock) | Owner approval | **Owner decision required** |
| 9 | **Scheduling.** Whether to schedule `fi:ingest` / `fi:investigate-surges` within Render Free (no paid worker or cron, no keep-alive) | Owner approval | **Owner decision required.** Manual CLI only until then. |

Out of scope for this release, each needing its own owner approval:
- fundamentals Telegram alerts;
- exports;
- LLM/model processing;
- any licensed news provider;
- any product surface for event studies or forecasts.

Forecasts remain `NOT_RELEASED` by schema.

## Rollback

- **Code:** revert the merge. The API degrades to `provisioned: false`.
- **Schema:** run `044.down`, `043.down` and `042.down` in that order through the database workflow, after a backup.
  - The down migrations drop CFIE tables, including rights evidence and observations. Export them first if they must be kept.
  - The down migrations were exercised in gate 1, on an isolated database only.
