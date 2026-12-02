# INQ-BINANCE-API-001 — Binance public market data (REST/WebSocket): private research use

**Status:** DRAFT — **not sent**. Sending requires owner approval. Do not include credentials, account identifiers or personal data beyond what the owner chooses to disclose.
**Covers register sources:** B1 (Spot klines REST), B2 (Spot aggTrades REST history), B3 (Spot aggTrade stream + REST recovery), B4 (USDⓈ-M klines REST), B5 (USDⓈ-M aggTrade stream + REST recovery), B10 (USDⓈ-M funding-rate history) — `config/market-data-rights-register.v2.json`.
**Not covered:** Binance Vision archives (separate terms; INQ-BINANCE-VISION-001). `GET /fapi/v1/leverageBracket` is a signed USER_DATA endpoint and SPATIUM will not use it.
**Evidence limitation:** the Binance Terms of Use and API documentation could not be retrieved from the build environment on 2026-12-01; the owner should confirm current document titles and versions.

---

Subject: Permitted use of public market data (Spot and USDⓈ-M) for private, non-commercial research

Hello Binance Data/Legal team,

I operate a private research project (no customers, no revenue) and would like written confirmation of how your current terms apply to the following public market data, accessed without an API key through your documented public endpoints:

1. Spot historical klines (1d and 4h) for BTCUSDT, ETHUSDT and SOLUSDT via `GET /api/v3/klines` (and, if appropriate, the market-data domain data-api.binance.vision).
2. USDⓈ-M perpetual historical klines (1d and 4h) for the same symbols via `GET /fapi/v1/klines`.
3. Public aggregate-trade streams (`<symbol>@aggTrade`) for Spot and USDⓈ-M, with `aggTrades` REST used only to recover gaps.
4. USDⓈ-M funding-rate history via `GET /fapi/v1/fundingRate`.

Intended use (owner-only):
- storing the data in a private database for historical backtesting;
- private forward observation of hypothetical (simulated) signals;
- deriving internal indicators (e.g. moving channels, relative volume) for private evaluation;
- no resale, redistribution, third-party display, paid signals or commercial product.
Request volume: within published rate limits; no scraping, no private/account endpoints.

Questions:
1. Do your current Terms of Use and API terms permit storing and retaining these datasets for this private purpose? Is any retention limit or deletion obligation applicable?
2. Are internally derived indicators and simulated results permitted for private use?
3. Is any attribution required?
4. Which document(s) and version(s) govern this use (please provide titles, URLs and effective dates)?
5. Separately and for planning only: what licence would be required to (a) show derived results in a dashboard to invited third parties, and (b) offer a commercial product? We will not do either without a written licence.
6. Are there territorial restrictions on accessing these endpoints from <OWNER TERRITORY — to be filled by the owner> or from a cloud region in <PROPOSED REGION, e.g. Frankfurt, Germany — owner to confirm>?
7. Is a single, low-impact connectivity check (one request to the public server-time endpoint) from that region acceptable for qualifying our own hosting, and is internal data-integrity monitoring of our own ingestion (missing windows, duplicates, reconnections) acceptable?
8. Is there a public or licensed source of USDⓈ-M notional/leverage brackets (maintenance-margin tiers) that does not require an API key? We will not use the signed `leverageBracket` endpoint.

Thank you.
<OWNER NAME / CONTACT — to be filled by the owner>
