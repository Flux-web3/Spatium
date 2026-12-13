# SPATIUM audits, 13 Dec 2026

Read-only audits written while the fundamentals work continued on its own branch. Nothing in production was
changed to produce them. Every finding carries one evidence label:

| Label | Meaning |
| --- | --- |
| **verified (test)** | An executed local test or replay showed it. |
| **verified (prod read)** | A read-only query or API read against spatium-prod (Supabase `xvlahjereqrwamjhnqhc`, Render `srv-dcc1si4ipgvc738m2dm0`) showed it on 13 Dec 2026. |
| **verified (code read)** | Read in this repository at `ccr-2729ab71-ww3aks` @ `e79f12e`. |
| **inferred** | A conclusion drawn from the above that was not tested directly. |
| **owner decision required** | Only Flux can choose. |

| Document | Subject |
| --- | --- |
| [telegram-webhook-audit.md](telegram-webhook-audit.md) | Why `telegram-webhook` runs with `verify_jwt = false` and what authenticates it |
| [rls-plan.md](rls-plan.md) | Row level security: current state and a plan that does not break the app |
| [issue-35-status.md](issue-35-status.md) | GitHub issue #35: what is already done, what is still open |
| [free-tier-audit.md](free-tier-audit.md) | Render Free and Supabase Free usage; **database is over the 500 MB quota** |
| [supabase-storage-investigation.md](supabase-storage-investigation.md) | Measured breakdown of the 649 MB, growth, duplication, redundant index, and a costed remediation plan |
| [scanner-audit.md](scanner-audit.md) | Live market scanner health and alert volume |
| [miniapp-ux-audit.md](miniapp-ux-audit.md) | Mini App screens, empty states and navigation |
