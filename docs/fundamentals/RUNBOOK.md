# CFIE operator runbook

Crypto Fundamental Intelligence Engine ([ADR 0016](../DECISIONS/0016-crypto-fundamental-intelligence-engine.md)).

Every command below is `npm run admin -- <command>` (or `node apps/worker/dist/admin.js <command>`) against the target database. On Render Free there is no shell, so production commands run through the owner-dispatched admin workflow. Each command is bounded and audited, and none of them runs by itself.

**Nothing in this runbook may run against production before [RELEASE-GATES.md](RELEASE-GATES.md) passes.**

## 0. State check

```
fi:status
```

This shows the sources, the current rights refusal for each, the last runs and the counts. On a fresh database both seeded sources (`bls-release-calendar`, `fed-board-monetary-policy`) show `enabled=false` and `no_rights_recorded`. That is the expected state.

## 1. Approve a source (owner decision)

Rights are recorded per purpose. They are never inferred from public availability, a successful fetch, the owner's market-data risk acceptance or an existing API credential.

1. Read the provider's terms. Save the exact text you relied on to a file.
2. Record the rights version:
   ```
   fi:rights-record --source-id bls-release-calendar --status APPROVED \
     --effective-at 2027-01-01T00:00:00Z --expires-at 2027-12-31T00:00:00Z \
     --terms-reference "https://www.bls.gov/..." --terms-file ./bls-terms.txt \
     --reviewer "<owner name>" --permissions canIngest,canStoreMetadata,canStoreHeadline,canDerive,canDisplayTitle,canDisplayDerived,canRetainHistory \
     --attribution "Source: U.S. Bureau of Labor Statistics"
   ```
   - The database hashes the terms file (SHA-256) and stores the hash as evidence.
   - Dependent flags are enforced by CHECK constraints. For example, `canDisplayTitle` requires `canStoreHeadline` and `canDerive`.
   - Leave out every purpose the terms do not clearly allow. `canAlert`, `canExport` and `canModelProcess` stay off unless separately approved.
3. Enable the source:
   ```
   fi:source-enable --source-id bls-release-calendar --enabled true
   ```
   This is refused unless current APPROVED ingest and history rights exist. Recording rights never enables a source by itself.

**To withdraw:** record a new version with `--status SUSPENDED` or `--status REVOKED --revoked-at <iso>`, then `fi:source-enable … --enabled false`.
- Stored content is hidden from every view immediately, because the views re-check rights when read.
- Evidence is retained, not deleted.

## 2. Ingest (one bounded run)

```
fi:ingest --source-id bls-release-calendar
```

- Without rights and enablement the run is refused, audited, and nothing is fetched.
- The fetch limits are: no redirects, a 15 s timeout, a 2 MB body cap, at most 500 items per run, and rights re-read for each item.
- A second run of the same content stores nothing new (idempotent).
- Only one run per source can be active at a time. Close runs left open by a crash with `fi:fail-stale-runs --older-than-minutes 30`.

## 3. Asset identity and crosswalk

```
fi:asset-register --asset-id ethereum:native --symbol ETH --name Ether --identity VERIFIED --evidence "<why>"
fi:crosswalk-add --asset-id ethereum:native --market-id <vie.scan_markets.market_id> --relationship SAME_ASSET_SPOT \
  --evidence-url https://... --evidence-file ./evidence.html --valid-from <iso>
fi:link-event --event-id <uuid> --version <n> --asset-id ethereum:native --relationship DIRECT --confidence HIGH \
  --mechanism "<one sentence>" --observations <observation uuid,...>
```

- A crosswalk needs the market's `base_asset` to match the asset symbol or an active alias. Spot markets take `SAME_ASSET_SPOT`; perpetuals take `SAME_ASSET_PERPETUAL`.
- Ticker collisions stay `AMBIGUOUS`. They are never auto-resolved.

## 4. Surge context (retrospective, never causal)

```
fi:investigate-surges --limit 20 --since <iso>
```

- This needs a verified crosswalk to exactly one asset, the scanner's market-data entitlement, and a closed surge window.
- Every stored investigation has `causality = NOT_ESTABLISHED` and `directional_impact = NOT_INFERRED`.

## 5. Research: event studies and forecasts (never published)

```
fi:event-studies --timeframe 15m --pre-bars 24 --post-bars 12 --limit 10
fi:forecast-evaluate --samples-file ./samples.json --model-version m1 --methodology-version v1 --policies bls-release-calendar:3
```

- Event studies need:
  - the DERIVE right on every source of the event;
  - exchange candle series (never fixtures);
  - a fully closed window;
  - at least 20 controls from the same venue and product.
  
  Otherwise the result is stored as abstaining.
- Forecast runs are stored as `NOT_RELEASED`, and no view exposes them.
- Allowed timeframes are 5m, 15m and 1h only. S05 is not touched.

## 6. Product exposure

1. Set the flag with the product operator CLI: `node apps/product/dist/admin.js flag fundamentals.publication.enabled on --reason "<owner decision reference>"`.
   - In production it is locked off, like every publication flag, until the deployment's publication-rights authorization is set.
2. Users then see only items whose sources currently permit display. Coverage shows each source's refusal reason.
3. Surge context additionally needs `market.publication.enabled`, and is served only for markets in the scanner's `public` audience.

## Troubleshooting

| Symptom | Meaning |
|---|---|
| API returns `provisioned: false` | Migrations 042/043 are not applied on that database. |
| Coverage shows `no_rights_recorded` or `revoked:*` | Working as designed. Record rights (section 1). |
| `permission denied for function fi_…` | Migration 042 predates commit `d869347`. Re-validate it on an isolated database and re-apply. |
| `market_data_entitlement_missing` | The scanner's klines entitlement for that venue/product is not current. This is not fixed in CFIE. |
| Event study `INSUFFICIENT_CONTROLS` | Fewer than 20 comparable exchange series. Nothing is reported, by design. |
