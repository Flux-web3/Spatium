# CFIE release gates

CFIE ([ADR 0016](../DECISIONS/0016-crypto-fundamental-intelligence-engine.md)) reaches production only when every gate below is checked, in order, with evidence linked in the release PR.

- Gates 1–4 can be verified by engineering.
- Gates 5–9 are **owner decisions** and cannot be satisfied by code.

Production facts this plan relies on (read-only checks, 12 Dec 2026):
- The Supabase schema is at migration 039. 040 is not applied.
- Render `spatium` (Free) is live from `main`.
- Migrations run only through the manually dispatched `.github/workflows/spatium-database.yml` (`operation: migrate`). A merge or deploy never applies them.
- The product API answers `provisioned: false` for fundamentals until 041/042 exist.

| # | Gate | Evidence required | Status |
|---|---|---|---|
| 1 | **Isolated migration replay.** 001→043 up, smoke, down, re-apply, smoke on PostgreSQL 17 | `bash test/postgres/validate-migrations.sh` exit 0 | Passed locally (Docker PG17) |
| 2 | **Tests.** Unit (`npm test`), fundamentals + product integration, Mini App | Test logs | Passed locally: `npm test` 674/674; fundamentals FI01–FI07 pass alone and after the durability and forward files (FI04's order dependence fixed in ee35669). Whole-suite confirmation is pending. 7 pre-existing integration failures (AW09, PI15e, R1, R6, two migration-runner tests, the S05 operator CLI test) fail identically on the base commit e79f12e. They are handed off to the separate `claude/spatium-security-hardening` work. |
| 3 | **CI on the PR.** GitHub Actions green | Actions run | **Blocked.** The GitHub Actions quota is exhausted (owner report). No run may be claimed. |
| 4 | **Production dry-run.** On a Supabase branch or a restored backup at 039: apply 040, then 041–043; run `smoke_041..043.sql`; read the views as `vie_product_app`; run the down migrations | Command log | Not attempted. Needs an isolated copy of production. |
| 5 | **Migration 040 decision.** 040 must be applied before 041 (ordering) | Owner approval | **Owner decision required** |
| 6 | **SECURITY DEFINER exception.** Accept the two read-only rights functions (ADR 0016 §11) | Owner approval | **Owner decision required** |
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
- **Schema:** run `043.down`, `042.down` and `041.down` in that order through the database workflow, after a backup.
  - The down migrations drop CFIE tables, including rights evidence and observations. Export them first if they must be kept.
  - The down migrations were exercised in gate 1, on an isolated database only.
