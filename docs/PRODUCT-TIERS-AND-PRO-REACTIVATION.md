# SPATIUM access policy — free launch and future Pro reactivation

**Snapshot:** 9 December 2026  
**Current state:** Free access for every registrant. Pro-exclusive features are paused; no reactivation date has been set.

## Current policy

Every active registrant who has accepted the SPATIUM terms receives the same product capabilities, regardless of previous Pro grants or account history:

- Live/real-time active and historical SHADOW/SIMULATED signals.
- Signal detail, lifecycle events and supporting methodology.
- Market overview and market instruments.
- Performance summaries and analytics breakdowns by strategy, instrument, venue and product.
- Daily, weekly, monthly, quarterly and yearly reports.
- Volume-surge and signal-lifecycle alerts, watchlists and alert preferences.

The Free active-signal delay is **zero seconds**. Production must set `SPATIUM_FREE_ACTIVE_DELAY_SECONDS=0`; the application fallback is also zero. Free and Pro account labels must not cause different data visibility or functionality while this policy is active.

All users remain subject to the same safeguards: accepted terms/disclaimer, active account status, data-quality and publication gates, personal alert opt-outs, Telegram chat availability and the mandatory SHADOW/SIMULATED disclosure. No trade execution is performed.

Payments, Telegram Stars invoices, subscriptions, trials, introductory offers, coupon redemption and billing remain disabled. The Telegram Stars provider is disabled in the product contract, and both `payments.enabled` and `commercial.automation.enabled` default to `false` and are explicitly off in production. Historical Pro grants may remain in account/audit records, but they unlock no exclusive capability under the current policy.

## Future Pro policy (not active)

Pro may be reintroduced only after a separate, explicit owner decision. There is no automatic date, timer or deployment trigger.

When reactivated, restore only these planned distinctions:

| Capability | Free | Pro |
|---|---|---|
| Active signals | 2-hour delay (7,200 seconds) | Real time |
| Analytics breakdowns by strategy, instrument, venue and product | Unavailable | Available |
| Market overview, signal history/details, performance summary, reports, methodology, watchlists and basic alert settings | Available | Available |
| Volume-surge and signal-lifecycle alerts | Available | Available |

The future Free delay must be exactly **7,200 seconds**, not the previous one-hour configuration. The two Pro features must be enforced server-side through the product contract; hiding a UI tab is not access control.

### Reactivation checklist

1. Owner explicitly approves reintroducing Pro and confirms the offer, price, plan duration and user-facing terms.
2. Complete the provider/data-rights review separately. An owner risk-acceptance event is not a provider licence or provider approval.
3. Keep payments and subscriptions disabled until their own implementation, provider setup, end-to-end tests and owner authorization are complete.
4. Update the product contract so `signals.active.view` and `analytics.breakdown.view` require Pro, while `signals.active.delayed_view` remains Free.
5. Set `SPATIUM_FREE_ACTIVE_DELAY_SECONDS=7200` in the production Render environment and application deployment configuration.
6. Verify the exact 7,199/7,200-second Free visibility boundary, immediate Pro visibility, analytics API authorization, Telegram signal presentation, and that a Free user cannot bypass gates by calling APIs directly.
7. Update onboarding, /plan, help text, Mini App access messaging and this policy document before rollout.

### Acceptance criteria for reactivation

- A Free user cannot retrieve active signals before they are 7,200 seconds old; they become visible at the exact boundary.
- A Pro user with a valid grant sees the same active signal immediately.
- Analytics breakdown API requests return a feature-gate refusal for Free and succeed for Pro.
- All non-Pro capabilities listed above remain available to Free.
- Expired/revoked Pro grants revert to Free behavior immediately.
- No billing or subscription capability is enabled as a side effect of changing feature tiers.

Until the owner approves this checklist and the release is verified, SPATIUM remains a single, equal-access Free product.
