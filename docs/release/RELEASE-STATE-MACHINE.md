# Release state machine and release record

`scripts/release/state.mjs` keeps an append-only, hash-chained release record.

**What the tool does:**
- It reads and writes that one JSON file.
- It never connects to a database, applies a migration, deploys or calls Render.
- It refuses to run when production credentials are in its environment, which it does not need:
  `*DATABASE_URL*`, `PGPASSWORD`, `RENDER_API_KEY`, `SUPABASE_*KEY|TOKEN|PASSWORD`, backup encryption keys and
  the Telegram token.

```
node scripts/release/state.mjs init    release-record.json --candidate <sha> --production <sha>
node scripts/release/state.mjs advance release-record.json <state> --evidence <evidence.json> --actor <name>
node scripts/release/state.mjs verify  release-record.json
```

## States and the evidence each needs

| # | State | Required evidence (checked by the tool) | Approval |
|---|---|---|---|
| 1 | `candidate_reviewed` | Candidate commit (must equal the record's), PR URL, CI run URL, CI conclusion `success` | Owner review |
| 2 | `deployment_protection_verified` | Render auto-deploy verified **on** with `checksPass`; the deploy guard job runs on `main`; production GitHub environment has a required reviewer; who verified and how | — |
| 3 | `backup_verified` | A0: coverage `complete`, encrypted, manifest SHA-256, backup run URL, restore verified with evidence, time taken | Owner (A0) |
| 4 | `migration_history_reconciled` | Ledger verdict `ok`, ledger latest, reconciliation `not_needed` or `applied` with evidence; C1 only after state 3 | Owner (C1), if applied |
| 5 | `migrations_validated` | `validate-migrations` (PostgreSQL 17) run URL for the candidate commit, result `success` | — |
| 6 | `migration_compatibility_confirmed` | `scripts/release/compat.mjs` ok, its inputs SHA-256, candidate commit, the acknowledged warnings listed | Owner accepts the acknowledged warnings |
| 7 | `application_deployment_authorized` | Candidate commit, the migration steps approved (M1–M3), rollback commit | Owner (M1–M3 and the merge P80, which deploys) |
| 8 | `deployment_health_verified` | Deployed commit equals the authorized candidate; product `/api/app/v1/health` gate `ready`; worker schema `ok`; when and by whom | — |
| 9 | `release_certified` | Release certificate SHA-256 (`ops:release-certificate`) | Owner |

## Rules the tool enforces (tests: `test/release/release-state.test.mjs`)

- **No skipping.** The only allowed transition is to the next state. The tests try every out-of-order move
  and all of them are refused.
- **Evidence per transition.** Missing, malformed or contradictory evidence refuses the transition. Examples:
  - a different commit;
  - a partial backup;
  - a gate that is not ready;
  - a validator that is not ok.
- **Green CI is not approval.**
  - An approval needs a named approver, a time and a statement of what is approved.
  - Approvers that are automation are refused: `ci`, `github-actions`, `*[bot]`, `claude`.
  - An approval that carries a CI result is refused; CI is evidence, recorded separately.
- **Tamper evidence.** Each entry hashes the previous one. Editing, dropping or reordering an entry breaks
  `verify`, and no further transition is accepted.
- **Separation from CI.**
  - Ordinary CI runs the validator and the tests.
  - Production credentials and destructive operations (A0, C1, migrations, RET, R1, V1, deploys) stay with
    the owner, in protected workflows or by merging.
  - The state machine records their evidence. It never performs them.

**Execution steps vs approval gates.** The record's states are approval and verification gates. The
execution steps they authorize are named in `release/release-plan.json`:
- A0 and C1 are covered by states 3 and 4;
- M1, M2, M3 and P80 (the merge that deploys the release) by state 7;
- H1 by state 8.

RET, R1 and V1 come after certification. Each has its own owner approval. Step IDs follow the approval package
(§6); D1–D6 there are owner decisions, not steps.
