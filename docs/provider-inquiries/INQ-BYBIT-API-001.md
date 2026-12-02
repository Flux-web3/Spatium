# INQ-BYBIT-API-001 — Bybit API Terms: private research use of public market data

**Status:** DRAFT — **not sent**; requires owner review, completion of the placeholders and owner approval before sending.
**Covers register sources:** Y1 (Spot klines), Y2 (linear klines), Y3 (Spot publicTrade + recent-trade recovery), Y4 (linear publicTrade + recent-trade recovery), Y5 (linear risk-limit), Y6 (linear funding history) — see `config/market-data-rights-register.v2.json`.
**Evidence limitation:** the Bybit API Terms and Conditions PDF could not be retrieved from the build environment on 2026-12-01 (DNS/network policy). Clauses 6.6, 6.7 and 6.9 below are taken from the owner's SPATIUM Phase 3 brief, not from a copy read by engineering. The owner should attach or quote the current PDF and confirm its version and effective date before sending.

Until Bybit answers in writing, SPATIUM keeps all Bybit real-data collection, streams, connectivity probes and feed-quality observation **disabled** (database rights gate + `activityRefusal`).

---

Subject: Written clarification — Bybit API Terms (sections 6.6, 6.7, 6.9) for private, non-commercial research on public market data

Hello Bybit API / Legal team,

I am building SPATIUM, a private crypto market-research project (currently owner-only: no customers, no revenue, no redistribution). I would like written clarification of how the Bybit API Terms and Conditions (<VERSION / EFFECTIVE DATE — owner to confirm>) apply to the following **public, unauthenticated** V5 endpoints. No API key, account, order or private endpoint is used.

- `GET /v5/market/kline` (category `spot` and `linear`; BTCUSDT, ETHUSDT, SOLUSDT; 1d and 4h), historical and ongoing;
- public WebSocket `publicTrade.<SYMBOL>` (spot and linear), with `GET /v5/market/recent-trade` only to recover gaps;
- `GET /v5/market/risk-limit` (category `linear`) and `GET /v5/market/funding/history` (category `linear`).

Requests stay well inside published rate limits; a 403/429 is never retried aggressively and never rerouted.

I understand section 6.6 restricts using the API or Service Data to monitor API/service availability, performance or functionality or for similar benchmarking; section 6.7 restricts repackaging and resale; and section 6.9 restricts commercial exploitation. Could you please confirm, for each item, whether it is **permitted**, **not permitted**, or **permitted with conditions** (please state them):

1. Private, owner-only historical kline retrieval and storage (any retention limit or deletion obligation?).
2. Private, non-commercial strategy backtesting on that stored data.
3. Private forward-shadow research using live public market data (klines and public trades), with no execution.
4. Internal processing needed to detect missing, stale or invalid data for data integrity (e.g. counting missing one-minute windows, duplicate trades, reconnection outcomes inside our own pipeline). Does section 6.6 apply to this internal data-integrity control? Is a single, low-impact connectivity check (one request to a public time endpoint from our hosting region) permitted?
5. Generating derived trading signals from the data (private use).
6. Retaining market-data-derived analytical features (indicators, aggregates) after the raw data is deleted.
7. Internal display of SPATIUM-generated signals and simulated performance to the owner.
8. Third-party access to derived signals or reports (e.g. invited viewers, now or later).
9. Future commercial use of the SPATIUM product (what licence would be required?).

Also:

10. Which documents and versions govern this use (titles, URLs, effective dates), and is attribution required?
11. Are there territorial restrictions for access from <OWNER TERRITORY — owner to fill> and from a cloud region in <PROPOSED REGION, e.g. Frankfurt, Germany — owner to confirm>?
12. Are the risk-limit fields (`riskLimitValue`, `initialMargin`, `maintenanceMargin`, `maxLeverage`, `mmDeduction`) documented as sufficient to reproduce isolated-margin liquidation prices for linear USDT perpetuals, and where is the authoritative liquidation formula published?

Thank you.
<OWNER NAME / ENTITY / CONTACT — owner to fill>
