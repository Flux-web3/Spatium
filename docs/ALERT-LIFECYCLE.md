# Alert lifecycle, retention and idle traffic

**Status:** implemented and tested on PostgreSQL 17. Not deployed; migration 052 is not applied to production.

Owner requirement (23 Dec 2026): an individual alert is temporary; its counts are permanent. Default retention is 24 hours.

## 1. The life of an alert

| Stage | Where | Ends when |
| --- | --- | --- |
| Detected, assessed and investigated | `vie.volume_surge_events`, `vie.liquidity_assessments`, `vie.fi_surge_investigations` with its cited events | 24 hours after detection, all in one transaction (section 6) |
| Queued | `vie_app.market_alerts`, one row per market event | Fanned out; or **closed**: 20 minutes after queueing for a volume surge, 20 hours for a signal, or when the event itself is over 2 hours old |
| Addressed to a user | `vie_app.bot_messages`, one row per user and logical alert | Sent, skipped (switched off, blocked, cooldown), dead (retry limit) or **expired** (24 hours without delivery) |
| Stored after that | the same rows | `expires_at` = creation + retention (24 hours). Then deleted, whatever the state |
| Counted | `vie_app.alert_market_stats`, `vie_app.alert_user_stats`, `vie.surge_event_stats` | Never |

Alert messages are `market.volume_surge`, `signal.*`, `report.published` and the hourly-limit notice and digest
(`vie_app.is_alert_message`). Account notices (access, payments) and ordinary replies are not alerts. They keep their 30 days,
because an "access ends soon" notice is re-evaluated for three days and its stored key is what stops a repeat.

## 2. Permanent counts

| Table | One row per | Holds |
| --- | --- | --- |
| `alert_market_stats` | UTC day, kind, exchange, product, symbol, window | alerts, high, critical, reached, expired, recipients |
| `alert_user_stats` | UTC day, account id, alert type | alerts, delivered, skipped, failed, expired, attempts, total delivery seconds |
| `vie.surge_event_stats` | UTC day, exchange, product, symbol, rule | events, high, critical, liquidity tier A/B/C, unverified, qualified, fundamentals investigations, potential catalysts |

- An `AFTER DELETE` trigger counts each deleted row **in the transaction that deletes it**, whichever code deletes it. A record is
  either stored or counted, never both and never neither.
- **Read totals from the views** `v_alert_market_counts`, `v_alert_user_counts` and `v_surge_event_counts`: they add the stored rows to the counted ones,
  so a purge does not change them. The admin website's scanner page shows the totals.
- Counts can only grow. Triggers refuse a decrease, a delete or a truncate, for every role.
- No payload, text, chat id or name is kept. The account id is the pseudonymous `usr_…`; `erase-user` leaves these counts.
- `recipients` and `reached` describe the last revision of an event. Per-user figures come from the messages themselves.
- Alerts deleted before 052 (30-day rule) cannot be counted.

## 3. Cleanup

`vie_app.alert_purge(now, limit)` works in one transaction: it closes queued alerts that are too old to send, deletes expired
rows (up to 10,000 per table and run, through indexes) and records its result in `vie_app.alert_lifecycle`. An interrupted run leaves every
record and count as it was.

| Runs from | How often | Needs |
| --- | --- | --- |
| `vie_app.retention_prune()` (existing pg_cron job `spatium-retention`) | hourly at :23 | 052 only |
| pg_cron job `spatium-alert-expiry` in `deploy/supabase/platform.sql` | every 5 minutes | the `roles` operation, run once after 052. It refuses that level until 052 has a reference schema ([production access](release/PRODUCTION-ACCESS.md#3-the-roles-operation)) |

Until `roles` has run, a record can live up to about 25 hours. A run that reaches the limit leaves the rest to the next run.

**Races.** Purge and workers lock rows with `FOR UPDATE SKIP LOCKED`: each leaves alone what the other holds. A message being
sent has a lease; it is not deleted until the lease has been over for five minutes. One purge runs at a time (advisory lock).

**Settings** (no deploy):

| Change | How |
| --- | --- |
| Show, or set retention to 2–168 hours | *SPATIUM admin* workflow → `alert-retention`, hours in `arg`, with a reason. Audited; applies to stored alerts too |
| Pause deletion | `UPDATE vie_app.alert_lifecycle SET purge_enabled = false` (database owner) |

A longer retention does not send alerts later: the 24-hour send limit is separate. The minimum is 2 hours because the scanner
may revise an event for about 35 minutes and re-publish a signal for an hour, and the stored row is what recognises it.

**Monitoring.** `SELECT * FROM vie_app.alert_lifecycle`: `last_purge_at` should be under 10 minutes old (70 without the 5-minute job).
A failed purge logs a warning, does not stop the other hourly rules, and leaves that time unchanged. An `eventError` in `last_purge` means
that only the scanner part failed; the next run tries again.

## 4. Delivery guarantees

- **Fresh alerts first.** Before each fan-out one bulk statement closes everything obsolete, so a backlog costs one query.
  Delivery ignores alert messages past their limit, so old ones are never claimed ahead of new ones.
- **No duplicates.** Unchanged: one message per user, event group and revision (`dedupe_key`), cooldowns, hourly limits, and leases.
  New: an event detected over 2 hours ago is never announced again, so deleting the stored key cannot cause a repeat.
- **Exactly once has the same limit as before.** Telegram has no idempotency key. If the process dies after Telegram accepts a message
  and before the result is stored, the lease ends and the message is sent again. This change does not alter that.
- Rules, thresholds, user settings, eligibility checks and rights checks are unchanged.

## 5. Traffic

Root cause of the December suspensions: the service sent about 23–24 MB an hour with nobody using it, against 5 GB a month.

| Cause | Share | Change |
| --- | --- | --- |
| Baseline research job: read each series' full history every 5 minutes | about 15 MB/h | Off unless `SPATIUM_BASELINE_ENGINE_ENABLED=true`. When on, it reads only the candles a new observation needs |
| Fixed polling, up to once a second | about 8 MB/h | Adaptive polling; idle connections are kept instead of reopened; unchanged publications are not re-read |

| Loop | Busy | Idle |
| --- | --- | --- |
| Telegram updates, outbox delivery | 1 s | 15 s |
| Market alerts | 5 s | 30 s |
| Publications | 30 s | 120 s |
| Housekeeping | 5 min | 5 min |

A wake request from the database (it already sends one when an update, message or market alert is waiting) starts the first three
loops at once. It carries no data and is accepted at most every 5 seconds.

Measured with the production runtime, database connections over verified TLS and nobody using it (`measure-idle-traffic.mjs`, 23 Dec 2026):

| Outbound, per hour | Before (`main` at a529474) | After |
| --- | --- | --- |
| Application data | 7.63 MB | 0.63 MB |
| With TCP/IP overhead (upper estimate) | 9.45 MB | **0.76 MB** |
| New database connections | 42 | 18 |

Both measured side by side for 10 minutes after a 60-second warm-up. This is polling only, on a local database. "Before" plus the baseline job is what production showed. CI repeats the measurement in
compressed time (IT01, limit 3 MB/h). It has not been measured on Render.

| Baseline job, one pass, per series | Sent (application data) | Received |
| --- | --- | --- |
| Before: 8 days of history | 3.3 KB | 397 KB |
| After: new observation due | 1.0 KB | 1.4 KB |
| After: nothing new | 0.4 KB | 0.2 KB |

**If the baseline job is needed again,** run it outside Render, or much less often than every 5 minutes. Even incremental, about 600 series
every 5 minutes would by itself exceed the 3 MB/h target. The research data stays reproducible: the job stores exactly what the
full-history computation stores (test BI01).

Traffic from users (Mini App, bot replies) and from Render's own health checks comes on top. 3 MB/h is about 2.2 GB a month.

## 6. Detected surges and liquidity assessments

These two tables hold the full contents of every alert, so they follow the same 24 hours, and so does everything that refers to them. The scanner reads them, so deleting them
carelessly would create duplicate alerts:

| Dependency | Risk | Protection |
| --- | --- | --- |
| The scanner queues any event that has no assessment | Deleting only the assessment would announce the old event again | Both rows go in one transaction. A deferred constraint refuses to commit one without the other |
| The rule cooldown (up to 7 days) looks for an earlier event | Deleting the event would end the cooldown early | `vie.scan_surge_rule_state.last_surge_window_end` keeps the time only. `vie.scan_detect` gets one more line for it; thresholds and qualification are unchanged |
| An order-book request or assessment is in progress | Lost or half-written result | Events with an open request or a locked row wait for the next run |

- Events stay append-only: no update, and no deletion within two hours of detection, for any role.
- **Fundamentals investigations (migration 043) expire with their event.** An investigation repeats one event's market, window and multiple, and
  its foreign key would keep that event forever; PR #80 writes one for every surge on a mapped asset. Until then it stays append-only, and it
  cannot be removed without its event. `surge_event_stats` keeps how many there were and how many had a potential catalyst. The
  news and filings it cites (`fi_events`, `fi_event_versions`, `fi_source_observations`) are not alert records and stay.
- **An order-book request holds its event for at most an hour.** The scanner normally settles one within minutes.
- **No exception is left.** Test AL15 searches every table for the event, its investigations and its text after the purge. Two copies live outside
  the alert tables: Telegram returns the alert's text when a user presses its button or replies to it, and that text is no longer stored
  (`storableUpdate`); and backups keep whatever they contained until they are deleted.
- The public surge feed (049) and the scanner page read stored events, so they show at most the retention period. PR #80's texts that say
  "last 48 hours" should say 24. An investigation must be created within the retention period.

## 7. Compatibility and release

- **The application runs on every level from 039 to 052.** Traffic savings, bulk expiry and the 24-hour send limit work without 052.
  Deletion after 24 hours and permanent counts start with 052.
- **052 is a new, fourth stage after 051:** M1 (044) → M2 (046) → M3 (051) → 052. Migrations 001–051 are unchanged. 052 needs its own owner
  approval and a full backup at most 7 days old.
- **052 deletes nothing when applied.** The first purge afterwards (within the hour) deletes alert records over 24 hours old: at that moment
  about 30 days of them, and every older surge event and assessment. Export first anything that is wanted.
- **PR #80** requires every migration its tree ships. Once it includes this change, it needs level 052 before it can serve, and its
  release records must name 052. `vie-worker` ingest mode has the same rule.
- **M2 (046)** still needs the running application to contain the 046-safe reader; it does (`candle-source.ts` is untouched).

## 8. Rollback

| Situation | Action |
| --- | --- |
| Application misbehaves | Revert the merge commit through a pull request. The previous application runs on 052 as well. **Traffic then returns to the old level**; keep the baseline job off. |
| Deletion must stop at once | `purge_enabled = false`, or unschedule `spatium-alert-expiry` and `spatium-retention` |
| 052 must be undone | Unschedule `spatium-alert-expiry` first, then run `052_alert_lifecycle_retention.down.sql`. It removes the counts of deleted alerts, so it refuses while any exist: export the three statistics tables, then `SET spatium.discard_alert_statistics = 'yes'` in the same session |
| A deleted alert is needed | Only from a backup. Deletion is final |

## 9. Tests

| Requirement | Test |
| --- | --- |
| Baseline off by default | P-CFG (`runtime-config`), IT01 |
| Incremental research reads | BI01–BI03 |
| Adaptive polling, idle and busy | P-POLL-01 to 05, AL08 |
| Expiry at 24 hours, all states; counts kept | AL01, `smoke_052.sql` |
| Configurable retention | AL02 |
| Retry, undelivered expiry | AL03 |
| Deduplication after deletion | AL04 |
| Cleanup during delivery | AL05, AL06 |
| 5,000 expired records with fresh alerts, several workers, exchanges and intervals | AL07 |
| Levels 039, 044 and 051, and 052 then applied | AL09, `run-level-compat.sh`, `validate-migrations.sh` |
| Surge events and assessments: atomic expiry, no second announcement | AL10 |
| Cooldown after deletion, with the real detector | AL11 |
| Killed connection or error during cleanup | AL12 |
| Events in use, abandoned requests; concurrent cleanups | AL13 |
| Worker dies after claiming; Telegram outage | AL14 |
| Investigations expire with the event; no trace in any table | AL15, P-BOT-05 |
| Idle traffic under 3 MB/h | IT01; `scripts/ops/measure-idle-traffic.mjs` |
