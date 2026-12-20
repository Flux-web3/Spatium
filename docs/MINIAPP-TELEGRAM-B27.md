# Mini App and Telegram — Build 27

Status: **implemented and locally verified** (unit, Postgres integration, E2E on the branch). Not deployed. Not CI-verified.

Builds on [MINIAPP-TELEGRAM-BUILD20.md](MINIAPP-TELEGRAM-BUILD20.md).

## 1. Driver explanation in volume-surge alerts (owner flag, default off)

| Item | Value |
|---|---|
| Flag | `alerts.driver_explanation.enabled` (contract default `false`, authorization `owner`) |
| Where the owner turns it on | Admin website → Features (`/admin/flags`). It is stored in `vie_app.feature_flags`; no migration is needed. |
| Flag off | No fundamentals lookup is made during delivery. The alert text is byte-identical to the pre-B27 renderer. |
| Flag on | One lookup per alert group, using the public surge-explanation view. Two lines are added just above the closing not-advice line. |
| Lookup fails | The lookup can fail because the data is not provisioned, the surge is not public, the id is not a uuid, or there is a database error. In every case the alert reads as "not checked". It never reads as "no news", and delivery continues. |

Wording. The leading phrase of each line is the shared vocabulary (`CONTEXT_LABELS`):

| Explanation status | Line 1 |
|---|---|
| not investigated / lookup failed | `Not checked against fundamental events yet, so no fundamental driver is established.` |
| `NO_DRIVER_ESTABLISHED` | `No fundamental driver established: SPATIUM found no verified event published before this move.` A market-wide move adds `; many markets moved together in this window.` |
| `EVENT_CONTEXT_CONFIRMED` / `POSSIBLE_EXPLANATION`, fundamentals **visible** | `Fundamental context available (not a cause): …` The line says the event is not shown to be the cause, or that the evidence does not establish it as the driver. |
| same, fundamentals **not visible** to the recipient | `No fundamental driver established. Related context may exist; see the Mini App when fundamentals are available.` No event is described. |

Line 2 is always: `This alert reports unusual trading volume only; it does not say why the market moved.`

Recommendation before switching it on: most alerts are sent before an investigation runs. Expect the "not checked yet" line to be the common case. That is honest, but it adds little for the reader until investigations run ahead of delivery.

Regression evidence:
- `[PI15f]`: Postgres. Flag off gives no lookup and text equal to the unchanged renderer. Flag on adds exactly the two lines plus a blank line, the disclaimer stays last, and a failing lookup reads as not checked.
- `[P-NOT-B27]`: every explanation status is produced by the real `explainSurge`, and none of the lines uses causal or directional words.

## 2. Asset detail (`/assets/:symbol`, endpoint `assets.detail`)

Shows:
- the venues collected for the symbol;
- the latest surge per exchange and product, each against its own baseline, with the price move inside the window only;
- the 48-hour surge history across intervals;
- the driver status, in the same vocabulary as `/surges` and the alerts.

The driver status covers every group that overlaps the newest move, spot and perp included. The most informative status wins.

It is composed only from rows that are already filtered for publication rights: `v_public_volume_surges` and `v_market_catalogue`. No new database read path was added.

It needs the `market.surges.view` feature, which in turn needs `market.publication.enabled`. Context is shown only with `fundamentals.surge_context.view`. The symbol must match `^[A-Z0-9]{2,24}$`.

Deliberately absent:
- **absolute prices.** These need per-instrument market-data publication rights.
- **pooled or ranked turnover across venues.**
- **any signal.**

Reached from a group card on `/surges` (the "Asset" button).

Tests:
- `[SF-B27]`: spellings unified, no leakage between symbols, latest per venue, context hidden unless visible, spot context preferred over unchecked perp.
- `[M01]`/`[M05]`: 15 screens, every state.
- product integration: HTTP 200, 401 without a session, refusal outside the pattern, hidden context with fundamentals off, 403 with market publication off.

## 3. Shared definitions (Mini App ↔ Telegram)

Drift found and fixed. The Mini App said "Fundamental context available — not a cause"; the bot said "… (not a cause)". Both now use the bot's `CONTEXT_LABELS` text.

The Mini App is dependency-free and cannot import the product package. Parity is therefore enforced by `test/miniapp/shared-definitions.test.mjs` against the real build output of both surfaces:
- `[B27-SHARED-01]`: identical context labels.
- `[B27-SHARED-02]`: every explanation status the engine can produce has a Mini App title and an alert line that starts with a shared label.
- `[B27-SHARED-03]`: every Mini App deep link the bot sends parses to a real screen. An unknown path would be rewritten to `/`, which the test detects.

## 4. Telegram audit findings

| Area | Finding | Action |
|---|---|---|
| Commands | All 16 contract commands are parsed (`[P-BOT-01]` contract loop) and handled in `ProductService.handleCommand`. | None needed. |
| Grouping, dedup, cooldown, hourly cap, 4-hour thread | Covered by `[PI14]`, `[PI15b]`, `[PI15d]` and `[PI15e]`. | None needed. |
| Deep links | All bot buttons open existing Mini App screens (new parity test). | None needed. |
| Volume-alert button | Opens `/` (Home), not the surge or asset screen. | **Proposed, not changed.** Changing it alters live alert output. A one-line change to `/assets/<SYMBOL>` is ready once the owner approves; it needs the same flag-style regression proof. |
| Settings | Volume thresholds and windows are shared through `Preferences`. Bot `/volume` and Mini App Settings write the same record (`[PI15c]`). | None needed. |
| Research exposure | Shadow and research output is labelled `SHADOW / SIMULATED` and owner-only unless its source permits otherwise. No research strategy is presented as an active signal. | None needed. |
