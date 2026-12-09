# SPATIUM Pro reactivation policy

**Current release state:** all registered users receive the same standard Free experience. Pro gating is disabled. This document records the intended access split for a future, separately authorised Pro reactivation; it does not enable Pro, billing or payment collection.

## Current access (launch/testing)

| Capability | Every registered user now |
|---|---|
| Active signals | Immediate; no Free delay |
| Analytics breakdowns | Available |
| Volume-surge alerts | Available |
| Standard signal details and lifecycle updates | Available |
| Watchlists and notification preferences | Available |
| Subscription checkout, invoices and payment collection | Disabled |

No registrant should be placed into a restricted tier while this policy is in its current state.

## Intended access after Pro is explicitly re-enabled

| Capability | Free | Pro |
|---|---|---|
| Active signals | 2-hour publication delay | Real-time |
| Analytics breakdowns | Not available | Available |
| Volume-surge alerts | Available | Available |
| Other standard product features | Available | Available |

The two intended Pro-only capabilities are **real-time active signals** and **analytics breakdowns**. Free users receive the same active signals after the two-hour delay. Volume alerts, standard signal details, watchlists and notification preferences remain available to both tiers. Do not move other standard features behind Pro without a new product decision.

## Reactivation controls and sequence

1. Keep the Pro entitlement gate disabled until the owner explicitly authorises reactivation.
2. When authorised, configure the Free active-signal delay to exactly 7,200 seconds. Pro users receive no delay.
3. Enforce the delay and analytics entitlement on the server/API, not only by hiding Mini App controls.
4. Apply the same entitlement decision to REST responses, Mini App views, Telegram notifications, cached responses and background fan-out. Do not leak a real-time signal through Telegram or a cached endpoint to a Free user.
5. Test with separate Free and Pro fixture accounts: Free cannot see an active signal before its release timestamp and cannot retrieve analytics breakdowns; Pro can access both immediately.
6. Keep a clear audit trail for manual Pro grants, expiry and revocation. An owner/admin account must not silently bypass the published access policy for ordinary users.
7. Recheck the access matrix after any feature-contract, API, Mini App, bot or notification change.

## Billing remains separately disabled

Reactivating Pro access controls does not authorise payment collection. Checkout, Telegram Stars invoices, subscriptions, trials, renewals, refunds and commercial-release flags remain disabled until the owner separately approves a complete billing launch. Pro may be granted manually for testing without charging users.

## Current implementation requirements

- Current Free delay: 0 seconds.
- Current Pro gating: disabled; no user-facing feature difference.
- Future Free delay: 7,200 seconds, only after explicit reactivation.
- Future Pro-only entitlements: real-time active signals and analytics breakdowns.
- All other standard features remain Free unless a new decision changes this document.
