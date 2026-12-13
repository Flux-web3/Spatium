# Mini App UX audit

Scope: code read of `apps/miniapp/src` at `e79f12e` plus production counts. The Mini App was not opened in a
browser here (no Telegram client), so nothing below is a visual check. **not attempted: live UI review**

## Structure

Bottom navigation: Home, Signals, Performance, Reports, Account. Home links to Market, Watchlists and
Methodology. Account links to Settings and Watchlists. Every screen renders loading, ready, empty, error and
offline states (test `[M05]`). **verified (code read, test)**

## Findings

| # | Finding | Severity | Evidence |
| --- | --- | --- | --- |
| U1 | Empty states are honest and specific: Signals says the scanner is monitoring and that no placeholder signals are created; Reports and Performance say results appear after the first published report; Market says the catalogue does not depend on signals. | OK | **verified (code read)** |
| U2 | The Settings screen is reached from Account, but the navigation table groups `settings` under the **Home** tab, so the Home tab lights up while the user is in Settings. Issue #35 asked for Settings to live under Profile/Account. Fix: move `"settings"` from the Home entry to the Account entry in `NAV` in `src/screens.ts`. | Low | **verified (code read)** |
| U3 | No user has created a watchlist yet (0 in production, 3 users). Watchlists are the main lever for cutting alert volume ("watchlist only"), but the Watchlists empty state only says that watchlists can limit alerts in settings. | Medium | **verified (prod read)**; impact **inferred** |
| U4 | Alert volume is the main experience problem today: about 313 Telegram messages per user in the last 24 h. The Mini App has the controls (per-user targets, watchlist-only, hourly cap), but the defaults are loud. | Medium | **verified (prod read)** |
| U5 | Expired sessions produce bursts of `401 unauthorized` API calls (nine within five seconds on 12 Dec 12:09 UTC). The UI shows "Session ended: close and reopen the Mini App", which is correct, but several screens appear to retry in parallel. | Low | **verified (prod read)** logs; parallel retry **inferred** |
| U6 | The JavaScript bundle is about 30.7 KB gzip against a 150 KB budget; no `innerHTML`/`eval` (test `[M12]`). | OK | **verified (test: build output)** |

## Suggestions (none applied; Mini App code is owned by the SPATIUM build session)

1. U2: one-line NAV change.
2. U3/U4: on first open, suggest creating a watchlist from the most-alerted markets, and default new users to
   a digest after a small number of alerts per hour. **owner decision required** for the default.
3. U5: stop parallel screen loads after the first `unauthorized` answer and show the session notice once.
