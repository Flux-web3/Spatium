# Build 20 — Mini App and Telegram: volume dashboard and surge explanations

Status: implemented and locally verified. **Not deployed. Feature `market.surges.view` defaults off.** Alerts, subscriptions and billing are unchanged and stay off.

## What was added

| Piece | Where | Notes |
|---|---|---|
| Public surge feed view | `db/migrations/049_public_surge_feed.{up,down}.sql` | `vie_app.v_public_volume_surges`: last 48 h, **public audience only** (`vie.market_alert_audience`), latest investigation status per surge. `SELECT` to `vie_product_app` only; `PUBLIC` revoked. Smoke + down smoke in `validate-migrations.sh`. |
| Grouping | `packages/product/src/surge-feed.ts` | `groupSurgeFeed`: one group per normalised pair + product type, clustered by overlapping windows; each interval lists its venues by multiple. Duplicate event ids dropped. Each venue keeps its own baseline — multiples are never pooled. |
| Data | `PostgresProductData.recentSurges(limit)` | Limit clamped 1–500 (non-finite → 100). |
| API | `GET /api/app/v1/surges` (`surges.recent`) | Session auth; feature `market.surges.view` (dataGate `publication_rights`; requires `product.enabled` + `market.publication.enabled`). Returns groups, scanner freshness (`collecting` / `stale` / `unavailable`), `causality: NOT_ESTABLISHED`, `directionalImpact: NOT_INFERRED`. Fundamental context status is shown only when the caller also has `fundamentals.surge_context.view`; otherwise `hidden`. |
| Surge explanation | `GET /surges/:id/explanation` (existing, Build 18) | Now includes the `explanation` object (`EVENT_CONTEXT_CONFIRMED` / `POSSIBLE_EXPLANATION` / `NO_DRIVER_ESTABLISHED` / `NOT_INVESTIGATED`, move scope and kind). |
| Mini App | `apps/miniapp/src/screens-surges.ts`, routes `/surges`, `/surges/:uuid` | Volume dashboard and explanation screen; all five states (loading, ready, empty, error, offline). Empty states say "no public surges in 48 h" or "not set up", never "no news". Permission (403) is the error state, not an empty feed. |
| Telegram | `/surges` command, `renderSurgeFeed` | Up to 8 groups; one block per pair across venues and intervals; context label; "Open volume dashboard" button; not-advice footer. |

## What already existed (verified, unchanged)

- Per-user thresholds: `/volume <window> <multiple> <cooldown> <min turnover>`, `/volume limit`, the Settings screen, and opt-in for new scanner intervals (PI15b, PI15c).
- Live alerts: one message per pair across exchanges for the same window, plus an "Earlier activity" block for that pair over the 4-hour intraday window, with a Mini App button (PI15d).
- Restricted-liquidity suppression and corrections (PI15e). `/stop` turns off every alert.

## Not changed — owner decisions

1. **Explanation line in live alerts.** Attribution runs after detection, so at send time most surges are not yet investigated. Adding a line means either "Not checked yet" or a follow-up message once checked. Both change Telegram behaviour; not implemented.
2. **Live alert button target.** It still opens `/`. Pointing it at `/surges` only makes sense once `market.surges.view` is enabled.
3. **Enabling `market.surges.view`.** Defaults off. Turning it on is a configuration change in production and needs your approval, plus migration 049 applied.
4. Live dispatch, cooldowns, caps, quiet hours, payments and subscriptions are untouched.

## Verification (local, Docker PostgreSQL 17; no CI because of the GitHub Actions billing limit)

- `validate-migrations.sh`: replay through 049 with up, down and reapply cycles — passed.
- Unit tests: `test/miniapp` (14 screens × 5 states, plus `[M-SV]`) and `test/product/surge-feed.test.mjs` (`SF01`–`SF04`).
- Integration: `fundamentals.integration.mjs` FI05 checks the public-only feed, newest-first order and limit clamping.
- `scripts/check-migrations.mjs`: 49 migrations, no problems; dependency map regenerated.
