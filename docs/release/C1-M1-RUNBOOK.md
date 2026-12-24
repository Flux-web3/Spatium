# C1 and M1 (migrations 040–044): runbook

Status, 24 Dec 2026: **A0′ and C1 are done in production** (C1: run 51343781546, 23 Dec 13:48 UTC). **M1 has not run and is blocked** until the
owner authorizes it. Each step needs the owner's approval at the time it runs. Order: **A0′ → C1 → M1**. Then stop: M2 and M3 have
[their own conditions](M2-M3-DEPENDENCY-AUDIT.md).

| Step | GitHub Actions run (from `main`) | Changes |
| --- | --- | --- |
| A0′ | *SPATIUM one-off full production backup*, `confirm` = `full-backup xvlahjereqrwamjhnqhc` | Nothing. Write down the run id (the number in the run's URL). |
| C1 check | *SPATIUM production database* → `c1-check` | Nothing. Must say `C1 state: ready`. |
| C1 | *SPATIUM production database* → `c1-apply`, `backup_run` = A0′ run id, `confirm` = `reconcile-c1 xvlahjereqrwamjhnqhc` | Seven checksum cells, seven audit rows |
| M1 check | *SPATIUM production database* → `plan`, `through` = `044_fundamental_forecast_research` | Nothing. Must say `stage preflight (before): OK`. |
| M1 | *SPATIUM production database* → `migrate`, `through` = `044_fundamental_forecast_research`, `backup_run` = A0′ run id, `confirm` = `migrate 044_fundamental_forecast_research <full commit SHA of main>` | Migrations 040–044 |

A0′ must be at most 7 days old when C1 starts and again when M1 starts. The age is checked after the approval, so time spent
waiting for it counts. `c1-apply` and `migrate` repeat the two checks.

The M1 check prints the exact `confirm` text for the `migrate` run. The text names the stage and the commit, so it stops working as soon as `main` moves:
run the check again and read what changed. Text for another stage or commit, a short SHA, other case or extra spaces are refused.

Prefer a full backup taken **after** C1 for M1. The one of 23 Dec is from before it, and restoring it brings the 019–025 drift back ([restore procedure](../runbooks/supabase-restore.md)).

Every one of these runs uses the `spatium-production` environment, so GitHub asks for the owner's approval each time, also for the
read-only ones. Leave the inputs a step does not name at their defaults.
A re-run is refused, and so is a run that is no longer for the head of `main`: dispatch a new one ([production access](PRODUCTION-ACCESS.md)).
Neither step needs Render, and neither deploys anything.

## What stops an unsafe run

| Risk | Control |
| --- | --- |
| A run from another branch or tag, a re-run, or without approval | `production-gate.mjs`, before any step receives a credential, and the settings of the environment ([production access](PRODUCTION-ACCESS.md)) |
| C1 or M1 without a backup | `migrate-guard.mjs`: a successful A0′ run from `main`, at most 7 days old, whose encrypted artifact still exists and is itself at most 7 days old |
| Run from a laptop with the production URL | `admin migrate` and `c1.mjs apply` refuse any Supabase database outside a workflow dispatched from `main`. This prevents accidents; the credentials are the access control. |
| The wrong stage or a commit nobody checked | The typed `confirm` text of `migrate` must name both. `migrate-guard.mjs` compares it with the run's own stage and `GITHUB_SHA`. |
| Wrong database, or a transaction pooler | Project reference and port 5432 are checked before connecting |
| C1 run twice, or from a state nobody reviewed | `c1.mjs` classifies the ledger as `ready`, `reconciled`, `partial` or `unexpected`. Only `ready` may be changed. The SQL repeats its own checks inside the transaction. |
| M1 before C1 | The runner refuses checksum drift, and the preflight also requires the seven C1 audit events |
| Unknown, missing or edited ledger rows | The runner checks the whole ledger before the first migration and re-reads it before each one |
| Schema changed by hand | The preflight compares all 230 objects with a clean build of level 039 (`release/schema-fingerprint.json`). It ignores only the brackets of nested `AND`/`OR` in CHECK constraints, which PostgreSQL prints differently after a restore. |
| Two runs at once | Workflow concurrency group, then the advisory lock. C1 and M1 share the lock. |
| Deadlock with the scanner | 043 first takes the scanner's own advisory lock. It waits up to 30 s for a running scan. New scans see the lock and skip their turn, as they already do when two overlap. |
| Blocking other writers | `lock_timeout` 5 s for every table lock. The migration that cannot get its lock is rolled back. |
| A frozen or lost runner that keeps locks | The server ends the session after 10 s of silence and rolls back (`idle_in_transaction_session_timeout`, `idle_session_timeout`) |

## If something fails

**C1**

| Result | Meaning | Action |
| --- | --- | --- |
| Failed, state `ready` | The ledger is unchanged and nothing is still running | Read the error, then run it again |
| Failed, state `unknown`, or the run was cancelled or timed out | The connection was lost and C1 may still be running on the server | Assume nothing. Run `c1-check` and follow the row for its state. |
| `a migration is running` | Another session holds the migration lock. If no run is active, it is a session the pooler kept open. | Wait and run it again. If it stays, investigate read-only (`pg_locks`, `locktype = 'advisory'`); ending a session needs the owner's approval. |
| Failed, state `reconciled` | It committed and the connection was lost afterwards, or C1 had been done before | Nothing. C1 is complete. |
| State `partial` or `unexpected` | Someone or something else changed the ledger | Stop. Do not edit it by hand. Investigate read-only. |

To undo C1 before M1, run `sql/c1-rollback-019-025.sql` with `psql -v ON_ERROR_STOP=1`. It restores the seven values from the
audit trail byte for byte and blocks M1 again. Once 040 is applied the script refuses: C1 runs only at level 039, so undoing it
later would leave drift that nothing could repair without undoing M1 first.

**M1**

Each migration is one transaction that also records its checksum. A stopped run leaves complete migrations and nothing of the
one that failed.

| Result | Action |
| --- | --- |
| `failed and was rolled back: … lock timeout` | A scan ran for more than 30 s (043), or something held a table for more than 5 s. Run the same stage again; it resumes. The bridge and `8801c02` both work at every level in between. |
| `the connection was lost`, or a runner that froze | The server rolled the open migration back within about 10 s. Run the M1 check, then the same stage again. |
| `failed and was rolled back: deadlock detected` | Not expected any more. Stop and investigate. Nothing of that migration is left. |
| `failed and was rolled back`, other reason | Stop. Fix the cause in a pull request, then run the same stage again |
| `canceling statement due to lock timeout`, no migration named | Another session holds the migration lock; nothing was applied. See `a migration is running` above. |
| `the connection was lost during COMMIT`, or the run was cancelled or timed out | Run the M1 check. It says `(before): OK` if migrations are left: run the stage again. It says `(after): OK` if all of them are in: M1 is complete. |
| *Verify the applied stage* failed | The migrations **are** committed. If the check could not connect, run the M1 check: with 044 applied it repeats the check after the stage. If it names an object, stop. Do not run M2. |

Undoing M1: fix forward if possible. The down files 044 → 040 return the schema and ledger to exactly 039 (tested), but they
delete everything written to the new tables and to 040's two columns. Right after M1 those hold only the seeded source list.
Run them one at a time, newest first, with `psql -1 -v ON_ERROR_STOP=1`. There is no workflow for this on purpose.

Restoring a backup is the last resort: [restore procedure](../runbooks/supabase-restore.md). It is tested locally, **not on Supabase**. A0′ also brings back the
019–025 drift, and in a new project the proof that C1 needs is lost.

**Afterwards.** Nothing has to be merged between C1 and M1. After M1, update `release/production-ledger.json` in a pull request: `latest`
044, `checksumDrift` `[]`, `evidenceRun` = the URL of the successful M1 run. If M1 completed without a successful run (connection lost
at the last COMMIT), leave the record at 039: too low is safe for the bridge. While Render is running, merging that change
redeploys the same application.

## What M1 changes

| Migration | Needs | Changes to existing objects | New |
| --- | --- | --- | --- |
| 040 | 004 | `vie.strategy_evaluations`: two `NOT NULL` columns with constant defaults (no table rewrite), two CHECKs | – |
| 041 | functions from 001–016 | `search_path` pinned on 50 functions; bodies unchanged | – |
| 042 | 001 | none | 28 objects: event sources, rights, observations, events, asset links, 3 product views |
| 043 | 001, 006, 016, 042 | none; scans pause while it runs; foreign keys lock `scan_markets`, `volume_surge_events` and `provider_entitlements` briefly | 14 objects: surge context, event studies, 1 product view |
| 044 | 001 | none | 3 objects: forecast research |

Level 044 has 275 objects. All seeded sources stay disabled. Measured on an empty local database: 0.2 s and 1.3 MB.

## Compatibility of the running application

| Tested | Result |
| --- | --- |
| `8801c02` (the last deployed commit), all of its integration tests on level 044 | 117 of 117 passed |
| `8801c02`, product, admin and engine tests on level 042 (a stage stopped half-way) | 49 of 49 passed |
| This branch, its application tests on level 044 | 118 of 118 passed; the product, admin and engine part also runs in CI |

No application code had to change.

- **API, bot and Mini App.** They read no object that 040–044 changes. The Mini App only talks to the API.
- **Engine processes.** They insert into `vie.strategy_evaluations` with an explicit column list, so the new defaults apply.
  Eight of the 50 pinned functions are called from application code; their bodies are identical.
- **Edge function.** It calls only `public.spatium_telegram_intake`, which is unchanged.
- **Scheduled database jobs.** The six jobs are unchanged.
- **`vie-worker` ingest mode.** It requires every shipped migration at startup, so from `main` it refuses to start until 051.
  Render does not run it (`dockerCommand` starts the product).

## Evidence

Production, read-only, 23 Dec 2026 08:55–09:15 UTC:

- 39 ledger rows ending at 039. The 019–025 values are exactly the seven that C1 expects, and the SQL in Supabase's own log hashes to
  the repository files. There are no earlier C1 audit events.
- **All 230 schema objects equal a clean build of level 039.**
- PostgreSQL 17, database writable, 771 MB. The migration role owns every object and can see other sessions.

Tests: `test/integration/release-c1-m1.integration.mjs` (PostgreSQL 17), `test/product/release-c1-m1.test.mjs`, and
[RECOVERY-REHEARSAL.md](RECOVERY-REHEARSAL.md) steps E–N. `test/integration/m1-corrections.integration.mjs` covers the scan lock, timeouts, killed and frozen
runners, and a dump-and-restore cycle.

**Not covered.** Production's data volume and live lock contention, the real GitHub environment approval, and the production
connection string. A restore to Supabase. Whether Supabase's pooler passes the idle timeouts on is an assumption: it holds for session mode on port 5432, where each client has its own
server session. Scanner runs took 0.7 s on average and 13 s at most in the 24 hours before 23 Dec, well under the 30 s wait.
