# Who and what can change production

Status, 23 Dec 2026: **code prepared, owner settings not verified.** A Claude session cannot read the settings of the
GitHub environment, so nobody has confirmed them yet. The gate below reads them at the start of every run and refuses if they are wrong.

There are two separate ways into the production database. Approval in GitHub protects only the first.

## 1. Through GitHub Actions (gated)

| Workflow | Credentials it uses |
| --- | --- |
| `spatium-production-database.yml`: the only one that may migrate | `SPATIUM_DATABASE_URL`, `SPATIUM_PRODUCT_DB_PASSWORD`, `SPATIUM_ENGINE_DB_PASSWORD`, `SPATIUM_BACKUP_KEY_PRODUCTION` |
| `spatium-full-backup.yml` | `SPATIUM_DATABASE_URL`, `SPATIUM_BACKUP_KEY_PRODUCTION` |
| `spatium-rights.yml` | `SPATIUM_DATABASE_URL` |
| `spatium-admin.yml` | `SPATIUM_PRODUCT_DB_PASSWORD`, `SPATIUM_BOT_TOKEN` |

CI uses no secret. Every run of the four goes through these steps, and any failure ends it:

1. **`gate` job, outside the environment.** `scripts/release/production-gate.mjs entry` refuses unless:
   - the run is the first attempt of a manual dispatch, from the branch `main`, for the commit `main` points at now;
   - no production secret is visible outside the environment, which would mean a repository-level copy exists;
   - `spatium-production` exists, has a required reviewer, does not let administrators bypass its rules, and accepts only the branch `main`.
2. **The owner's approval in GitHub.** The production job waits for it. GitHub gives a job the environment's secrets only after it.
3. **`production-gate.mjs approved`**, the job's first step after checkout. It repeats step 1 for the run and the environment, and requires GitHub's own
   record that a person approved this run. No step before it receives a secret, and each later step receives only the secrets it uses.
   The approval must come from an account that the environment lists as reviewer (below).
4. For a migration, the existing guards: checksums and ledger, approved stage in order, verified backup at most 7 days old,
   exact schema, then one bounded migration and its check. `confirm` must be `migrate <stage> <full commit SHA>` of this very run; `plan` prints it. **A stage without a schema reference is refused.** Today only 044 (M1) has one.

For `roles`: a verified backup at most 7 days old, the exact schema, and the code of the plan that `roles-check` printed (section 3).

A re-run **of a gated run** is refused: it would repeat an old commit. Dispatch a new run. Runs from before the gate are a different matter (below). If `main` moves while a run waits for approval, that run is refused too.

`test/product/production-gate.test.mjs` runs the real workflow steps against a stand-in for GitHub and the database tool. It also fails CI for any
workflow file that departs from the reviewed form: another gate or approval step, order, checkout, shell, permission, runner, action, environment variable or `always()` condition,
a secret where it is not expected, or a changed guard step. `scripts/release/lib/workflow-policy.mjs` holds the rules.

### What the code cannot do

The gate protects runs of the files on `main`. A changed copy on another branch can leave it out. **Only the settings of the environment stop that**, so they
are the actual access control:

| Setting | Where | Must be |
| --- | --- | --- |
| Required reviewers | Settings → Environments → `spatium-production` | At least one, listed as a person, not a team: the owner |
| Allow administrators to bypass configured protection rules | same page | **Off** |
| Deployment branches and tags | same page | *Selected branches and tags*, with one entry: branch `main` |
| Environment secrets | same page | The five names in the table above |
| Repository secrets | Settings → Secrets and variables → Actions → *Repository secrets* | None of those five names |
| Organization secrets, if the repository belongs to an organization | Organization settings → Secrets and variables → Actions | None of those five names |

*Prevent self-review* must stay off while the owner is the only reviewer: with it on, the owner could not approve a run they started.

The rules read the text of the workflow files. They do not judge what a script of this repository does, so a pull request that changes `scripts/release/` or the rules needs a careful review.

Anyone who can push to `main` can change the gate itself. Requiring pull requests and the CI checks on `main` (Settings → Rules) would close that. It is recommended, not checked.

### What the approval proves

The gate compares the account in GitHub's approval record with the accounts that the environment lists as required reviewers, by account number. It refuses when they
differ, when there is no record, when anyone rejected the run, and when either list cannot be read. It says so without printing a name, because the logs are public.

This proves that **a listed account** approved this run. It does not prove more:

- **Not the person.** Whoever can use the owner's GitHub session, or a token of that account with enough rights, can approve. Two-factor authentication on the account is the control.
- **Not a second pair of eyes.** While the owner is the only reviewer, the same account starts and approves a run.
- **Not team membership.** The run's token cannot read who is in a team. An approval by a team member is refused, and so is an environment that lists only teams. List the reviewer as a person.
- **Not the list at the time of approval.** The gate reads the list when the job starts, moments later.

The comparison was tested against a stand-in for GitHub's API. The first approved run after the merge is its first real test. If GitHub answers in another form, the run is refused.

### Runs and copies from before the gate

**The gate protects only runs of workflow files that contain it. Every older run and every older copy is unprotected, and merging the gate does not change that.**

**Re-runs.** GitHub can re-run a run for 30 days after it started, with the old commit, the old workflow file and the old inputs. The old files have no gate job and no check of the
approval. A re-run on `main` also satisfies the environment's branch rule. So the only thing between such a re-run and the production secrets is the approval in GitHub, if the
environment requires one. This is what exists (GitHub's run list, 23 Dec 2026):

| Workflow (id) | Runs that can still be repeated | What a repeat would do | Possible until |
| --- | --- | --- | --- |
| Old database workflow (445276826) | `c1-apply` 51343781546 | Try C1 again; C1 itself refuses, it is complete | 22 Jan 2027 |
| | `migrate` 48064349865, 48160231896, 48226895153, 48492344632 | Run an old migration tool, then **set the login role password and schedule the platform jobs again**, without backup or plan | 7–9 Jan 2027 |
| | 14 scheduled backups, 5 more by hand (2 of them on a branch) | Old backup code; until PR #84 it stored its manifest **unencrypted in public artifacts** and restored onto the production cluster | 8–21 Jan 2027 |
| Admin (445322330) | 10 runs of 8 Dec, among them `webhook-set`, three `flag` changes and `bootstrap-owner` | Repeat that administrative action with its old inputs | 7 Jan 2027 |
| Full backup (464099110) | 51341553346, 51330767643 on `main`; two on a branch | Read all production data again; upload it encrypted | 21–22 Jan 2027 |
| Rights (446427370) | none | | |

Any run started before the merge adds 30 days from its own date. If none is, **the exposure ends on 22 Jan 2027**.

**Old copies on other branches.** 57 branches hold old copies of the database, admin and rights workflows, 9 of the full backup, and 7 branches ship migrations after 039. A workflow that has
run before can be dispatched on any branch or tag through GitHub's API, also when `main` no longer has the file. This has no end date. Only the environment's branch rule stops it.

**What the owner must do.** The repository cannot do any of this:

| Control | Database | Admin, full backup, rights |
| --- | --- | --- |
| Required reviewer, no administrator bypass, branch `main` only (table above) | yes | yes |
| Disable the old workflow after the merge: Actions → *SPATIUM database (Supabase production)* → ⋯ → *Disable workflow* | **yes.** GitHub does not re-run runs of a disabled workflow. Never enable it again | **not possible without losing the gated version:** they keep their path, so old and new runs share one workflow |
| Look before approving: approve only a run you started minutes ago, on `main`, at the newest commit, **attempt 1**. Reject anything that says *Re-run* or *Attempt #2* | yes | **yes: until 22 Jan 2027 this is the only control for these three** |

If you want no exposure at all for admin and full backup, disable both until their date above, and enable one only for the minutes you use it.

Do not delete the old runs to close this: they are the evidence of C1, of the backup and of the earlier migrations. The old database file must not return to `main` under its
old path; CI refuses it.

## 2. Directly at Supabase (not gated)

This is a separate administrative path that belongs to the owner. **GitHub's approval, the gate and the guards do not see it.** Anyone with one of these can change
or delete anything in production, without a backup and without a record in this repository:

| Access | Controlled by |
| --- | --- |
| Supabase dashboard: SQL editor, table editor, restore, settings | Members of the Supabase organization and their roles |
| Supabase command line tool and Management API | Personal access tokens |
| Tools connected to the Supabase account, including the connector used by Claude sessions, which can write | Authorized applications and the approval rules of the tool |
| Any PostgreSQL client | The password of `postgres`, that is, whoever has seen `SPATIUM_DATABASE_URL` |

`admin migrate`, `c1.mjs apply` and `roles.mjs apply` refuse a Supabase database unless they run in the production workflow on `main`. That prevents an accident. It is not access control:
those checks read environment variables, which the person at the keyboard can set.

Rules for this path:

- Migrations go through the workflow. A migration applied directly has no backup check and leaves no ledger entry the guards accept; the M1 preflight then refuses.
- Reads for diagnosis are fine. Any write needs the owner's explicit decision, a current backup and a note of what was done.
- The owner keeps the list of members, tokens and authorized applications short, uses two-factor authentication, and revokes what is not in use.
- If the `postgres` password may have been seen by someone else, the owner changes it in Supabase and then in the environment secret.

## 3. The `roles` operation

It sets the passwords of the two login roles and applies `deploy/supabase/platform.sql`. Until 23 Dec 2026 it ran these as three separate steps after the approval, without a backup, a plan or
a check of the schema before the first write. What it can break:

| Write | Risk | Can it be undone? |
| --- | --- | --- |
| New password for `spatium_app` and, if its secret exists, `spatium_engine` | If Render holds another password, the service cannot connect | No backup holds the old password. Put the right one into the environment secret and Render, then run `roles` again |
| Scheduled jobs created or changed | Jobs delete data: old updates, sessions, messages, scanner rows; from migration 052 on, alert records after 24 hours | Only from a backup |
| `pg_net` and `pg_cron` enabled if missing | Low | Yes |

Now it takes two runs:

1. `roles-check` changes nothing. It prints the plan (each role, extension and job) and a code.
2. `roles`, with `confirm` = `roles <code>` and `backup_run` = a verified full backup at most 7 days old. It works out the plan again and stops if the code differs.

Both refuse a ledger with drift or inside a migration stage, an incomplete C1, any difference from the reference schema, a read-only database, a missing, short or shared password, an existing
role with other rights, a misspelled role name, and an unknown or paused `spatium-` job. Everything runs in one transaction, which is checked before it is committed: all of it happens or nothing does.

- **After 044 it is blocked**, like the later stages: there is no reference schema for 046, 051 and 052 yet.
- The plan says *set password*, not whether the new password differs from the old one: the database does not reveal that. Compare the secret with Render before the run.
- `admin product:login-role` and `engine:login-role` refuse production everywhere.

## Owner checks before M1

1. The six settings in section 1. The reviewer is listed as a person, not a team, and uses two-factor authentication.
2. The old database workflow (445276826) is disabled, after the merge.
3. Until 22 Jan 2027: approve only runs you just started, attempt 1, newest commit of `main`. Admin and full backup have old runs that nothing else stops.
4. In Supabase: organization members, access tokens and authorized applications (section 2).
5. In Supabase: disk size, usage and any restriction notice.
6. After the merge, dispatch *SPATIUM production database* → `plan` with `through` = `044_fundamental_forecast_research`. It changes nothing. It must **wait for approval**, and its log
   must show `production gate (entry): OK`, `production gate (approved): OK` and `stage preflight (before): OK`. This is the first real proof of the gate.

M1 itself still needs the owner's separate, explicit authorization ([runbook](C1-M1-RUNBOOK.md)).
