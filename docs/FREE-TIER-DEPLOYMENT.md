# SPATIUM on free hosting: Render Free and Supabase Free

**Budget rule (owner, 2026-12-08).** Only the existing Supabase Free project (`spatium-prod`) and one Render Free
web service are authorized. There is no paid plan, upgrade, add-on, paid worker, cron service, database or
disk, and no billable overage. No external uptime-ping service is used to hide free-tier behaviour. Any action
that could incur a charge stops and is reported.

## 1. Design

```
Telegram ──POST update──▶ Supabase Edge Function  telegram-webhook  (always available, verify_jwt = false)
                              │ Data API, secret key, one RPC only
                              ▼
                          public.spatium_telegram_intake(secret, update)        [migration 014]
                              │ SHA-256(secret) = stored hash?  valid update?
                              │ INSERT vie_app.telegram_updates  ON CONFLICT DO NOTHING   ← durable before the 200
                              │ vie_app.request_wake('update')  → pg_net GET <service>/api/app/v1/health (debounced 30 s)
                              ▼
Render Free web service (sleeps after 15 idle minutes) ◀── woken by that request
   singleton lock → claims pending updates (lease 60 s, FOR UPDATE SKIP LOCKED) → handles once → outbox → sendMessage

pg_cron (Supabase):  every minute   vie_app.wake_if_work_due()  wake only while updates or outbox messages are due
                     hourly         vie_app.retention_prune()   14 d updates, 7 d sessions, 30 d finished messages;
                                                                from migration 052 also alert records (24 h)
                     daily          trim cron.job_run_details   (3 days kept)
GitHub Actions:      spatium-production-database.yml  staged migrate / status / on-demand encrypted backup + restore test
                     spatium-admin.yml                every operator command (no server shell needed)
```

Everything permanent is in Supabase. The web service has no local state: its filesystem is never written to.
Restarts, redeploys and sleep lose nothing.

## 2. Render Free restrictions and how each is handled

| Restriction | Effect if ignored | Handling | Evidence |
| --- | --- | --- | --- |
| Sleeps after 15 min without inbound traffic; about one minute to start again | Telegram would post to a sleeping service; replies would be late or lost | Updates go to the Edge Function, are stored, then the service is woken. The first reply after an idle period takes about as long as a cold start (about 1 minute). Later replies are immediate while the service is awake. | PI29, PI30 |
| Cold start and in-flight work lost at sleep or restart | An update being processed when the instance stops | Claimed updates and messages carry a 60 s lease; expired leases are claimed again and processed once (outbox `dedupe_key`, update `update_id`) | PI30 |
| Render may restart a free instance at any time | Same as above, plus a second instance during a deploy | Same leases; database singleton lock (second instance waits, then exits) | PI25, PI30 |
| Ephemeral filesystem | Lost files | Nothing is written to disk; the Mini App bundle is in the image | `server.ts` reads the bundle once at start |
| No Shell / SSH, no one-off jobs | Operator commands impossible | `spatium-admin.yml` workflow (audited, least-privilege role) | P-FREE-06, PI33 |
| No background workers or cron services on the free plan | Loops stop while asleep | Loops run only while awake; anything due while asleep makes pg_cron wake the service; retention runs in the database | PI30, PI32 |
| One instance, no scaling | n/a | `numInstances: 1`; singleton lock | P-CFG-05 |
| 750 free instance hours per workspace per month | Services suspended when exhausted | One service uses at most 744 h in a 31-day month; sleeping hours are not counted. No other free service may run in this workspace. | Render docs |
| Hobby outbound bandwidth: 5 GB per month | With no payment method, services spin down until the next month; with one, $0.15 per GB is billed | Mini App bundle 172 KB (29.4 KB gzip JS), assets cached `immutable`; replies are small. Keep **no payment method** in the Render workspace, so a breach suspends rather than bills. **It was breached in December 2026** by about 23 MB/h of idle database traffic; adaptive polling and the baseline job being off by default bring that under 3 MB/h ([ALERT-LIFECYCLE](ALERT-LIFECYCLE.md#5-traffic)) | Render docs, IT01 |
| Hobby build pipeline: 500 minutes per month | With no payment method, builds stop for the rest of the month (the running service keeps its last build); with one, $5 per 1,000 minutes | Deploys only after CI passes (`autoDeployTrigger: checksPass`) and only when image inputs change (`buildFilter`) | `render.yaml` |

Sources: Render free-instance documentation and Hobby workspace limits (render.com/docs/free,
render.com/docs/outbound-bandwidth, render.com/docs/build-pipeline). These pages could not be fetched from
this build environment (render.com is outside its network allowlist); the figures above come from Render's own
search results on 2026-12-08 and must be checked on the Render billing page.

## 3. Supabase Free usage

| Item | Free quota | Expected use | At the limit |
| --- | --- | --- | --- |
| Edge Function invocations | 500,000 per month | One per Telegram update | Free plan has no overage charges; Supabase restricts service after a grace period (Fair Use Policy) |
| Database size | 500 MB | Product schema only; retention bounds growth | Read-only mode or restriction, not a charge |
| Egress | Free quota (organization) | Small JSON rows | Restriction, not a charge |
| pg_net / pg_cron | Included | 1,440 backstop runs a day, each a single query; a wake request only while work is due. Market scanner (Stage 13): one tick every 30 s and an hourly prune; at most 30 exchange requests per venue and product per tick, about one per market per 5 minutes in steady state | n/a |
| Scanner storage | within 500 MB | Live baseline before the 34-day change: database 105 MB, `vie.scan_bars` 72 MB / 533,940 rows across 121 markets, and daily candles 9.6 MB / 40,421 rows. Linear estimate for a 34-day 5m working set is about 153 MB for `scan_bars` and about 186 MB total database size, leaving roughly 314 MB of the 500 MB quota. The 5m set is re-collectable and is not in backups; monitor actual table/database size after rollout. | Prune window is `bar_retention_days` |
| Backups / PITR | None | GitHub Actions encrypted `pg_dump` with a restore test, run by hand (no schedule) | n/a |
| Pausing | Free projects pause after a week of inactivity | The bot's own traffic touches the database daily; no backup is scheduled. This is a side effect of required functions, not a keep-alive ping. If that traffic stops for a week, for example while Render is suspended, the project pauses and the bot stops until it is restored in the dashboard. | Supabase docs |

Supabase Free cannot incur usage charges ("you will not be charged while using the Free Plan"; overage leads
to restrictions). Do not upgrade the organization: on Pro, overage is billable when the spend cap is off.

## 4. GitHub Actions

The repository is private. CI uses about 2 jobs of 5-8 minutes per push; a manual backup about 5 minutes; an
admin or rights run about 3 minutes. GitHub Free includes 2,000 minutes per month for private repositories. Keep the
account's Actions spending limit at $0 so that exhausting the quota blocks runs instead of billing.

## 5. Security of the free design

- **Webhook authentication.** Telegram sends `X-Telegram-Bot-Api-Secret-Token`. `webhook-set` generates a new
  256-bit token for each registration, gives it to Telegram and stores only its SHA-256 hash. The token is
  never printed, logged or kept anywhere else. The database compares hashes and fails closed when none is
  stored. Rotation keeps the previous token valid for 15 minutes; a failed registration restores it.
- **Least privilege.** The Edge Function holds only Supabase's own secret key and can call exactly one
  function. `anon` and `authenticated` cannot call it, and `service_role` still has no access to schemas `vie`,
  `vie_app` or `vie_pub` (checked by every database workflow run).
- **Store before acknowledge.** Telegram gets 200 only after the row is committed, or when it already
  existed. Any failure answers 503 and Telegram retries for up to 24 hours.
- **Wake requests.** pg_net sends one unauthenticated `GET /api/app/v1/health` with no body. The wake URL can
  only be an `https://…/api/app/v1/health` address (database check constraint), so the setting cannot be used
  to make the database call arbitrary endpoints.
- **Mini App.** Unchanged: same-origin bundle and API on Render, `initData` HMAC verification, sessions in the
  database, restrictive CSP. Opening the Mini App while the service sleeps shows Render's loading page for
  about a minute; no security control is relaxed.

## 6. What does not work as well as on a paid instance (accepted limitations)

1. **First response after idle.** About one minute (cold start) for the first bot reply or Mini App load after
   15 idle minutes. Updates are never lost; they wait in the database.
2. **Housekeeping while asleep.** Order and trial expiry and access-ending notices run only while the service
   is awake. Today these have no effect: payments, trials and billing are locked off. Before any commercial
   release, they need a database-side schedule as well.
3. **Fan-out of publications** runs only while awake. Publication is locked off, so nothing is affected today.
4. **Supabase pausing** (section 3) and the 5 GB Render bandwidth cap bound how much the free setup can serve.
