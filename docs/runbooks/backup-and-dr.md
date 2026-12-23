# Backup and disaster recovery (Build 24)

Status:
- **Implemented and locally verified.** No production backup or restore was run in this build.
- **Production backups are stale** (see §1).

## 1. Production state (read-only, 20 Dec 2026)

| Item | Value |
|---|---|
| `vie.backup_manifests` | 2 rows; **last verified backup 10 Dec 2026 05:52 UTC (~10 days old)** |
| `vie.backup_jobs` / `vie.restore_tests` | 5 / 2 rows |
| Achievable recovery point today | **about 10 days of data at risk**, against a 26 h target |
| `ops:backup-status` verdict | `stale`, exit 2. This is derived by applying the freshness rules to these rows; the command was not run against production. |

**Provider backups.** Supabase backs up only Pro, Team and Enterprise projects daily. For Free
projects, Supabase recommends that you "regularly export their data using the Supabase CLI
`db dump` command and maintain off-site backups" (supabase.com/docs/guides/platform/backups,
checked 20 Dec 2026). **This project has no provider-side backup.** The SPATIUM backup engine is
the only recovery path.

## 2. Objectives

| Objective | Target | Basis |
|---|---|---|
| RPO | ≤ 26 h (**target, not met**: no backup is scheduled) | A backup every day plus 2 h slack (`SPATIUM_BACKUP_MAX_AGE_HOURS`, default 26). Backups run only when the owner starts one, so the real recovery point is the age of the last one |
| RTO | ≤ 60 min | See the breakdown below |
| Retention | ≥ 7 days, with the newest 2 verified backups always kept | `planRotation` invariants |
| Restore-test cadence | Weekly, plus after every migration batch | `ops:backup-status` is degraded when the last test failed or never ran |

RTO breakdown:
- create a new Supabase project or restore target: about 5 min;
- fetch and decrypt the artifact: about 1 min;
- `pg_restore` of a dump of about 300–650 MB (`scan_bars` data excluded by design): about 10–20 min;
- migrations and role passwords: about 10 min;
- smoke and `ops:health`: about 10 min.

These are planning figures. They have not been measured against production size; a timed restore
of a production-sized artifact (approval item) would establish them.

**Data excluded by design:** `vie.scan_bars` and `vie.scan_requests` rows. They are
re-collectable from the exchanges (rights permitting), so a restore loses up to 15 days of
scanner bars and the baselines rebuild them.

## 3. What Build 24 added

| Capability | Where | Behaviour |
|---|---|---|
| Rotation | `planRotation`, `backup:rotate [--apply true]` | Dry run by default. Never removes anything inside the retention window or the newest 2 verified backups. Removes expired failed artifacts. Production `--apply` needs `SPATIUM_BACKUP_ROTATION_APPROVED=true`. Manifest rows stay as the audit trail. |
| Freshness / RPO | `backupFreshness`, `ops:backup-status` | `missing` / `stale` → exit 2. `degraded` → exit 1: the latest attempt failed, failed jobs exist, the restore test failed or never ran, or config is not ready. `ok` → exit 0. |
| Source/target separation | `assertRestoreIsolated`, enforced in `restoreTest` | Refuses a target on Supabase or pooler hosts in every environment. Refuses hosts listed in `SPATIUM_PRODUCTION_DB_HOSTS`. In production, refuses a target cluster whose `system_identifier` equals the backup's source, or when the manifest cannot prove separation. Refused restores create no database. |
| Upload/download retry | `RetryingDestination` (default 3 attempts, `SPATIUM_BACKUP_UPLOAD_ATTEMPTS`, 1..10) | Exponential backoff for transient faults. Refusals ("Refusing to overwrite", invalid name, missing file) are never retried. Exhaustion fails loudly and leaves no promoted artifact. |
| Config validation | `backupReadiness` | Reports missing destination, key, DB URL, out-of-range attempts and invalid max age. Components refuse to resolve. |

**Existing and unchanged:**
- AES-256-GCM encryption;
- sha256 for the artifact and the plaintext;
- manifest v1 with migrations, integrity summary and system identifier;
- atomic promote with no overwrite;
- durable lease against concurrent runs;
- restore into a new `spatium_restore_*` database with full reconciliation.

## 4. Scheduling without GitHub Actions (free options)

Nothing is silently assumed to run. `ops:backup-status` is the tripwire for any option: whichever
scheduler is chosen must also run it and alert on a non-zero exit.

| Option | Cost | Can run `pg_dump`? | Assessment |
|---|---|---|---|
| Owner or operator machine `cron` / systemd timer / Windows Task Scheduler running `backup:schedule`, then `ops:backup-status` | free | yes (local PG17 client tools) | **Recommended now.** It depends on that machine being on; a missed run shows as `stale`. Keys stay on the owner's machine. |
| Supabase `pg_cron` | free (in plan) | no: SQL only, so it cannot produce an off-site dump | Use only for `vie.record_storage_sample` and health samples (already scheduled in 050). |
| Render Free web service | free | not reliably: it sleeps after inactivity, and the project rule is no keep-alive | Rejected. |
| Render cron job | paid | yes | Rejected (paid). |
| GitHub Actions `spatium-database.yml` (`backup`) | free while the Actions quota lasts | yes | Manual only since PR #84. A schedule needs a separate owner decision. |
| Other CI or hosted runners | varies | yes | Third party; needs owner approval of the vendor and of key custody. |

## 5. Procedures (each needs owner approval in production)

1. **Backup now.** Run:
   ```
   SPATIUM_ENVIRONMENT=production SPATIUM_BACKUP_DESTINATION_DIR=<off-site> SPATIUM_BACKUP_KEY_REFERENCE=<key> \
     SPATIUM_BACKUP_PRODUCTION_DESTINATION_APPROVED=true node apps/worker/dist/admin.js backup:run
   ```
   Then run `backup:verify --backup-id <id>`.
2. **Restore test.** Set `SPATIUM_RESTORE_ADMIN_DATABASE_URL` to an isolated PostgreSQL 17 (local
   Docker), and set `SPATIUM_PRODUCTION_DB_HOSTS` to the Supabase host. Then run
   `backup:restore-test --backup-id <id>`. It must report `isolation: separate cluster` and
   `result: passed`.
3. **Rotation.** Run `backup:rotate` and review the plan. Then run `backup:rotate --apply true`
   with rotation approval.
4. **Disaster restore.** Restore into a new Supabase project first, never over the live one. Then:
   - re-run migrations to the recorded version;
   - reset role passwords (they are not in dumps);
   - repoint `DATABASE_URL` on Render after `ops:health` passes.

## 6. Local evidence (not CI, not production)

| Test | Result |
|---|---|
| `test/worker/backup-lifecycle.test.mjs` | 6/6. Rotation invariants over 200 seeded random histories; freshness exit codes; isolation refusals; retry, backoff, refusal and exhaustion; missing configuration. |
| `test/integration/backup.integration.mjs` | 6/6. The new B24 case runs a real backup, checks the manifest's system identifier, and refuses a production same-cluster restore and a listed production host (no database created). It also covers `ops:backup-status` ok/degraded versus stale with exit code 2. Existing cases: encryption, tamper, wrong key, interruption, concurrency, restore reconciliation. |

## Complete coverage before production migrations (22 Dec 2026)

The routine operational backup (`backup:daily`, and `backup:run` by default) leaves out the rows of `vie.scan_bars` and `vie.scan_requests`.

Before any production migration, take a **complete** backup:
- run `scripts/ops/backup-and-restore-test.sh`, which defaults to `SPATIUM_BACKUP_COVERAGE=complete`, or `backup:run --coverage complete`;
- the manifest then records `coverage: complete` and `dataExcluded: []`;
- the `cron.job` definitions are captured as a second encrypted artifact (`<id>.cron.spatium-backup`; commands are recorded in the manifest only as SHA-256 hashes);
- the restore test checks coverage and verifies the cron artifact without loading it.

Supabase platform schemas (`auth`, `storage`, `realtime`, `net`, `vault`, `supabase_migrations`) are not dumped. Vault secrets are never exported.

Procedure and approvals: [docs/release/PRODUCTION-REMEDIATION-APPROVAL-PACKAGE.md](../release/PRODUCTION-REMEDIATION-APPROVAL-PACKAGE.md) §1.

