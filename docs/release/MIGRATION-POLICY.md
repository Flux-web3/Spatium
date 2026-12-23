# Migration policy: expand, migrate, contract, operational

Applies to every SPATIUM migration after the production baseline (039). The policy is enforced by
`scripts/release/compat.mjs`. It runs in CI inside `scripts/release-gate.mjs` (check
`migrations:release_compatibility`) and in `npm test` (`test/release/`). The validator analyses files only:
it never connects to a database, applies a migration or deploys.

## Classes

| Class | What it may do | The previous release afterwards | Deploy order |
|---|---|---|---|
| **expand** | Add tables, columns with constant defaults, views, functions, indexes, grants. Replace a view only by appending columns. | Keeps working unchanged | Files reach `main` in a compatible release, migrate, then merge the release that needs them. |
| **migrate** | Transform or backfill existing data under control (batched, idempotent, verifiable) | Must keep working; say how | Migrate, verify, deploy |
| **contract** | Remove or replace anything the previous release uses: drop objects or triggers, rename, change types, add constraints old writes can violate | Degraded or broken; say which and for how long | Merge a release that no longer needs it first (for 046: the bridge), then contract |
| **operational** | Retention, cleanup, storage, scheduled jobs | Keeps working | Separate owner gate for anything that deletes |

## Rules

1. **Classify every migration** in `release/migration-compatibility.json`. Give the class, the old-app verdict
   (`compatible`, `degraded` or `incompatible`) with its reason, whether the candidate requires it, removals,
   replacements, reversibility, locks, maintenance window and whether a backup is required. The validator
   refuses an entry that contradicts the SQL:
   - an undeclared drop or replacement;
   - a removal outside a contract;
   - a removal of something the production application uses that is marked compatible;
   - a destructive ALTER outside a contract;
   - a scheduled job outside operational;
   - a candidate dependency it cannot explain.
2. **Additive is not automatically compatible.** 046 only drops a trigger, yet it starves the old reader. The
   validator flags a trigger dropped on any table the production application uses, and requires an explicit
   verdict.
3. **No deletion just because a migration was applied.**
   - A top-level `DELETE`/`TRUNCATE` (including in a `DO` block) is always destructive. It needs the
     migrate, contract or operational class and a verified backup.
   - A function that newly deletes production data needs a deletion gate:
     - `owner_retention_policy`: every new deletion wrapped in `vie.retention_policy_enabled('<policy>')`,
       which the owner turns on with `vie.set_retention_policy(...)` and backup evidence; or
     - `owner_run_function`: never scheduled, owner-invoked, dry-run by default.
   - Deletions a function already made before this release are recorded as pre-existing behaviour.
4. **Destructive operations have their own gates**, separate from applying migrations and from deploying:
   - RET (enable retention; needs the owner's retention decision, D1);
   - R1 (retire redundant mirror rows);
   - V1/V2 (VACUUM).

   All three come after the live release is verified and need a verified backup. A `VACUUM FULL` blocks the table for the
   rewrite. It needs a declared maintenance window, and it is reported (`vacuum_full_blocks_table`) until the
   owner acknowledges it.
5. **Reversibility is stated honestly.**
   - `lossless`: the down migration restores everything.
   - `schema_only`: structure comes back, but data written in between may need recovery. For 046, the
     backfill SQL.
   - `irreversible_data`: deleted rows come back only from a backup. A verified backup must precede it in the
     plan.
6. **Never rewrite a migration that production has applied.** 001–039 are byte-identical between production
   and this release (OC0). Corrections are new migrations. Ledger drift is reconciled by C1 (PR #82), never by
   editing history.
7. **Compatibility declarations from 052 on.** Each migration from 052 inserts its own row into
   `vie.schema_migration_compatibility (version, previous_release_compatible)`. Only expand migrations
   classified compatible may declare `true`, and the validator checks the SQL against the manifest.
   - The running release's schema gate tolerates a newer version only when it is declared `true`. Expand
     migrations can therefore be applied while the release serves.
   - Contract migrations close the gate and must ship with the release that needs them.
   - Versions up to 051 must not declare: this release's image covers them.
8. **A merge to `main` is a deploy.** Render auto-deploy stays on (owner decision). So:
   - migration files reach `main` first, in a release that runs with or without them;
   - a release that requires a migration merges only after that migration is applied and recorded in
     `release/production-ledger.json` with the run that applied it;
   - the deploy guard (`scripts/release/deploy-guard.mjs`) fails the commit otherwise, and Render does not deploy a
     commit with a failed check;
   - rolling back means reverting the merge, to a release that runs on the applied schema.
9. **Plans are checked, not trusted.** `release/release-plan.json` lists the production steps in order, merges
   included. The validator walks it and reports:

   | Finding | Meaning |
   |---|---|
   | `merge_deploys_before_migration` | The merge would auto-deploy an application whose schema is not there. |
   | `merge_without_recorded_level` | The deploy guard would still read the old level. |
   | `merge_deploys_after_incompatible_migration` / `merge_drops_applied_migrations` | The merged application does not fit the applied schema. |
   | `merge_without_revert_rollback` / `rollback_drops_applied_migrations` | No safe rollback under auto-deploy. |
   | `auto_deploy_must_stay_on` / `manual_deploy_step` | The plan depends on switching auto-deploy off, or on a dashboard deploy that would switch it off. |
   | `migration_files_not_on_main` / `backup_workflow_not_on_main` | The workflow has nothing to run from. |
   | `migration_breaks_serving_application` | The application on `main` would be degraded or broken. |
   | `migration_before_live_verified` | An older image that may still be live would be degraded. The compatible release must first be seen running (`verify_live`): a merge is not proof of a deploy. |
   | `verify_live_wrong_application` | The live check names an application that is not on `main`. |
   | `migrate_before_backup` / `missing_backup_before_irreversible` / `destructive_without_backup` | No verified backup first. |
   | `destructive_before_health_verified` | Rows would be deleted before the live release is verified. |
   | `migrate_with_ledger_drift` / `reconcile_before_backup` | C1 is missing or misplaced. |
   | `step_before_its_migration` | An owner operation calls a function its migration has not yet created. |
   | `vacuum_full_without_window` / `vacuum_full_blocks_table` / `vacuum_before_retirement` | A table rewrite without a window, not yet acknowledged, or before the rows are gone. |
   | `verify_before_deploy`, `missing_rollback_plan`, `step_without_approval_gate`, `retention_without_decision`, `recovery_evidence_missing`, `plan_incomplete` | As named. |

   `test/release/compat-validator.test.mjs` moves every step of the real plan to every other position and checks each
   accepted order against an independent list of required orderings.
   - **Errors cannot be acknowledged.**
   - **A warning** passes only when the plan names it (`code:step`) with a reason of at least 20 characters.
   - **An acknowledgement** that matches nothing is itself an error.

## Writing a new migration (checklist)

1. Write the up and down SQL, plus the `test/postgres/smoke_NNN*.sql` assertions.
2. From 052, insert the compatibility declaration in the up SQL.
3. Add the manifest entry, and extend `release/release-plan.json` if the steps change.
4. Run `node scripts/release/compat.mjs` and `node scripts/check-migrations.mjs`.
5. If the production application changed, regenerate its references:
   `node scripts/release/compat.mjs --write-requirements <checkout of the production commit>`.
6. If the running release does not tolerate the migration, plan a bridge release (AUTO-DEPLOY-RELEASE.md).
7. For contract and destructive changes, extend `test/integration/old-app-compatibility.integration.mjs` and
   run `scripts/ops/rehearse-release-compatibility.sh` and `scripts/ops/rehearse-auto-deploy.mjs`.
