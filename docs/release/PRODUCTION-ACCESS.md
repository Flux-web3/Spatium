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
4. For a migration, the existing guards: checksums and ledger, approved stage in order, verified backup at most 7 days old,
   exact schema, then one bounded migration and its check. **A stage without a schema reference is refused.** Today only 044 (M1) has one.

A re-run is refused: it would repeat an old commit. Dispatch a new run. If `main` moves while a run waits for approval, that run is refused too.

`test/product/production-gate.test.mjs` runs the real workflow steps against a stand-in for GitHub and the database tool. It also fails CI for any
workflow file that reaches a production secret without these controls.

### What the code cannot do

The gate protects runs of the files on `main`. A changed copy on another branch can leave it out. **Only the settings of the environment stop that**, so they
are the actual access control:

| Setting | Where | Must be |
| --- | --- | --- |
| Required reviewers | Settings → Environments → `spatium-production` | At least one: the owner |
| Allow administrators to bypass configured protection rules | same page | **Off** |
| Deployment branches and tags | same page | *Selected branches and tags*, with one entry: branch `main` |
| Environment secrets | same page | The five names in the table above |
| Repository secrets | Settings → Secrets and variables → Actions → *Repository secrets* | None of those five names |
| Organization secrets, if the repository belongs to an organization | Organization settings → Secrets and variables → Actions | None of those five names |

*Prevent self-review* must stay off while the owner is the only reviewer: with it on, the owner could not approve a run they started.

Anyone who can push to `main` can change the gate itself. Requiring pull requests and the CI checks on `main` (Settings → Rules) would close that. It is recommended, not checked.

### Older copies of the database workflow

Until 23 Dec 2026 the database workflow was `.github/workflows/spatium-database.yml` (workflow id 445276826). Most older branches still hold a copy
without the guards, and seven of them ship migrations after 039. Two ways to start such a copy remain possible until the owner acts:

- **Dispatch on another branch.** GitHub can dispatch a workflow that has run before on any branch or tag through its API, also when `main` no longer has the file.
  The environment's branch rule stops it.
- **Re-run of an old run from `main`**, possible for 30 days after the run. It uses the old file on the ref `main`, so the branch rule accepts it. Only the approval stops it.

Therefore, after this change is merged, **the owner disables the old workflow**: Actions → *SPATIUM database (Supabase production)* → ⋯ → *Disable workflow*.
GitHub does not re-run runs of a disabled workflow. Never enable it again, and never approve a run whose name or branch you did not expect. Do not delete its runs: they are
the evidence of C1 and of the earlier migrations.

The file must not return to `main` under its old path; CI refuses it.

## 2. Directly at Supabase (not gated)

This is a separate administrative path that belongs to the owner. **GitHub's approval, the gate and the guards do not see it.** Anyone with one of these can change
or delete anything in production, without a backup and without a record in this repository:

| Access | Controlled by |
| --- | --- |
| Supabase dashboard: SQL editor, table editor, restore, settings | Members of the Supabase organization and their roles |
| Supabase command line tool and Management API | Personal access tokens |
| Tools connected to the Supabase account, including the connector used by Claude sessions, which can write | Authorized applications and the approval rules of the tool |
| Any PostgreSQL client | The password of `postgres`, that is, whoever has seen `SPATIUM_DATABASE_URL` |

`admin migrate` and `c1.mjs apply` refuse a Supabase database unless they run in the production workflow on `main`. That prevents an accident. It is not access control:
those checks read environment variables, which the person at the keyboard can set.

Rules for this path:

- Migrations go through the workflow. A migration applied directly has no backup check and leaves no ledger entry the guards accept; the M1 preflight then refuses.
- Reads for diagnosis are fine. Any write needs the owner's explicit decision, a current backup and a note of what was done.
- The owner keeps the list of members, tokens and authorized applications short, uses two-factor authentication, and revokes what is not in use.
- If the `postgres` password may have been seen by someone else, the owner changes it in Supabase and then in the environment secret.

## Owner checks before M1

1. The six settings in section 1.
2. The old workflow is disabled.
3. In Supabase: organization members, access tokens and authorized applications (section 2).
4. In Supabase: disk size, usage and any restriction notice.
5. After the merge, dispatch *SPATIUM production database* → `plan` with `through` = `044_fundamental_forecast_research`. It changes nothing. It must **wait for approval**, and its log
   must show `production gate (entry): OK`, `production gate (approved): OK` and `stage preflight (before): OK`. This is the first real proof of the gate.

M1 itself still needs the owner's separate, explicit authorization ([runbook](C1-M1-RUNBOOK.md)).
