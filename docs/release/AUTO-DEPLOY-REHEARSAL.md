# Auto-deploy rehearsal: the whole release with Render auto-deploy ON

Command: `node scripts/ops/rehearse-auto-deploy.mjs --old <8801c02 checkout> --bridge <PR #85 checkout> --backup <PR #82 checkout>`
(each built). Last run: 23 Dec 2026, local, on the merged trees `main` would have after step 4 (bridge) and after
PR #80 (candidate). **Not production evidence.**

**Real:** PostgreSQL 17; the old, bridge and candidate applications started with the production command under the
product login role; the baseline engine under the engine login role; the staged migration runner; the one-off backup with
its restore; C1; the deploy guard and migrate guard rules.

**Simulated or different:** Render itself (start the new instance, poll the health path, swap or cancel; seconds instead of
15 minutes); the GitHub checks around the guards; synthetic data; `SPATIUM_PRODUCT_ENVIRONMENT=test` without TLS and without a
bot token.

```
old 8801c0278c · bridge ddee012774 · candidate 99bdcfce5d · backup tools 41f086da2a
PASS 1 — 039 with checksum drift on 019–025; 864 scanner bars; product and engine login roles; 1 cron jobs
PASS 2a — merge #82, #84 (application unchanged): deploys, healthy, engine evaluates the new bar
PASS 2b — NEGATIVE CONTROL merge #80 at 039: refused by the deploy guard; with the guard bypassed the new instance answers 503 (ledger_view_missing), the deploy is cancelled and the old instance keeps serving 200
PASS 2c — merge bridge: deploys at 039 with drift, healthy, engine evaluates the new bar
PASS 3 — NEGATIVE CONTROL migrate before C1: the runner refuses the drifted ledger; nothing applied
PASS 4 — A0′: passed (26/26 checks), encrypted, restored into a separate server; the old application and engine run on the restored copy
PASS 5 — C1: drift gone, 040–051 pending; the live bridge stays healthy
PASS 6a — NEGATIVE CONTROL stage 051 straight after C1: refused by the migrate guard
PASS 6c@044 — NEGATIVE CONTROL merge #80 early: refused by the guard; with a falsified ledger record it answers 503 and the bridge keeps serving
PASS 6b — failure during a stage: lock timeout, transaction rolled back, ledger at 044; the live bridge stays healthy and fresh; the same stage is run again
PASS 6c@046 — NEGATIVE CONTROL merge #80 early: refused by the guard; with a falsified ledger record it answers 503 and the bridge keeps serving
PASS 6d — 044, 046, 051 applied one stage at a time; no table lost a row (113 tables compared)
PASS 7a — NEGATIVE CONTROL reverting main to the old application at 051: refused by the guard's rules (evaluated outside that tree: such a revert also removes the guard job from CI)
PASS 7b — merge #80 with 051 applied and recorded: guard passes, schema gate ready, healthy, engine fresh
PASS 7c — rollback: reverting #80 returns main to the bridge, which auto-deploys and runs on 051
PASS 8 — retention cannot be enabled without backup evidence; until then scan_prune deletes no mirror rows
PASS 9 — undoing 046 (051→046 down files, then the backfill): no bar missing from the mirror; the old application and engine are fresh again
PASS 10 — 39 application × schema combinations at every level 039–051 behave as documented
REHEARSAL PASSED in 150 s
```

| Level | Old 8801c02 (health / engine) | Bridge | Candidate |
| --- | --- | --- | --- |
| 039 | 200 / fresh | 200 / fresh | 503 / fresh |
| 040 | 200 / fresh | 200 / fresh | 503 / fresh |
| 041 | 200 / fresh | 200 / fresh | 503 / fresh |
| 042 | 200 / fresh | 200 / fresh | 503 / fresh |
| 043 | 200 / fresh | 200 / fresh | 503 / fresh |
| 044 | 200 / fresh | 200 / fresh | 503 / fresh |
| 045 | 200 / fresh | 200 / fresh | 503 / fresh |
| 046 | 200 / stale | 200 / fresh | 503 / fresh |
| 047 | 200 / stale | 200 / fresh | 503 / fresh |
| 048 | 200 / stale | 200 / fresh | 503 / fresh |
| 049 | 200 / stale | 200 / fresh | 503 / fresh |
| 050 | 200 / stale | 200 / fresh | 503 / fresh |
| 051 | 200 / stale | 200 / fresh | 200 / fresh |

Values are health status / whether the baseline engine evaluated a bar inserted just before. The engine column for the
candidate below 051 shows its engine script run directly; in a real deploy it would not start, because the instance never
becomes ready.

**Defect found by this rehearsal and fixed in PR #82:** the one-off backup's append-only check queried the restored database
after a refused `DELETE` had aborted the transaction, so the run failed whenever `market_candles` had rows, as it does in
production. A0′ would have failed (safely: no migration may start without it). The earlier recovery rehearsal missed it
because its mirror table was empty; its seed now fills it.
