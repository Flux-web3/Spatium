import type { SurgeFeedRow } from "./surge-feed.js";
import type { Queryable } from "@vie-mavi/persistence";
import type { Rec } from "./views.js";

/**
 * Read access to the sanitized publication (vie_pub views) for the product.
 * These are the same records the read-only publication API serves, so the
 * bot, the Mini App and reports agree (AC-DATA-01/02). Parameterised SQL,
 * bounded LIMITs, read-only.
 */
export interface SignalQuery {
  readonly view: "active" | "history" | "all";
  readonly venue?: string | undefined; readonly productType?: string | undefined; readonly symbol?: string | undefined; readonly strategy?: string | undefined; readonly outcome?: string | undefined;
  readonly cursor: { readonly at: string; readonly id: string } | null;
  readonly limit: number;
}

export interface MarketCatalogueInstrument {
  readonly venue: string;
  readonly productType: string;
  readonly symbol: string;
  readonly lastSuccessAt: string | null;
}

export interface ScannerVolumeProfile {
  readonly windowMinutes: number;
  readonly label: string;
  readonly baselineMode: string;
  readonly baselineLookbackMinutes: number | null;
  readonly baselineLookbackDays: number | null;
  readonly minBaselineSamples: number;
  readonly alertMultiple: number;
  readonly cooldownMinutes: number;
  readonly minBaselineTurnover: number;
}

export interface ProductData {
  /** Enabled scanner intervals; user preferences may target only intervals the scanner actually emits. */
  volumeProfiles?(): Promise<readonly ScannerVolumeProfile[]>;
  /** Scanner catalogue is independent of publication; optional only for legacy test adapters. */
  marketCatalogue?(): Promise<readonly MarketCatalogueInstrument[]>;
  status(): Promise<{ readonly mode: string; readonly asOf: string; readonly publishedAt: string } | null>;
  signals(q: SignalQuery): Promise<readonly Rec[]>;
  signal(publicId: string): Promise<Rec | null>;
  allSignals(max: number): Promise<readonly Rec[]>;
  reports(kind: string, limit: number, cursor: { readonly at: string; readonly id: string } | null): Promise<readonly Rec[]>;
  report(kind: string, label: string): Promise<Rec | null>;
  latestReports(): Promise<readonly Rec[]>;
  methodology(): Promise<Rec | null>;
  /** Fundamental intelligence (ADR 0016). Optional: absent or not provisioned (migrations 042/043 not applied) reads as "not_provisioned". */
  fundamentalEvents?(q: FundamentalEventQuery): Promise<Provisioned<readonly Rec[]>>;
  fundamentalEvent?(eventId: string): Promise<Provisioned<Rec | null>>;
  fundamentalCoverage?(): Promise<Provisioned<readonly Rec[]>>;
  surgeExplanation?(surgeEventId: string): Promise<Provisioned<Rec | null>>;
  /** Public-audience surges from the last 48 hours (migration 049); provisioned=false before 049. */
  recentSurges?(limit: number): Promise<Provisioned<readonly SurgeFeedRow[]>>;
}

export interface FundamentalEventQuery {
  readonly category?: string | undefined;
  readonly assetId?: string | undefined;
  readonly cursor: { readonly at: string; readonly id: string } | null;
  readonly limit: number;
}

/** A read that may run before the fundamentals schema exists: the product never assumes migrations were applied. */
export type Provisioned<T> = { readonly provisioned: true; readonly value: T } | { readonly provisioned: false };

const NOT_PROVISIONED_CODES: ReadonlySet<string> = new Set(["42P01", "42883"]);

async function provisioned<T>(read: () => Promise<T>): Promise<Provisioned<T>> {
  try {
    return { provisioned: true, value: await read() };
  } catch (e) {
    // undefined_table / undefined_function: migrations 042/043 are not applied. A missing grant (42501) stays a loud error.
    if (NOT_PROVISIONED_CODES.has((e as { code?: string } | null)?.code ?? "")) return { provisioned: false };
    throw e;
  }
}

export const MAX_PAGE = 50;

/**
 * Deployed environments (staging and production) display only publications the pipeline produced in
 * production mode, which the database restricts to exchange-sourced data (migration 005). A test_demo or
 * fixture publication, or none at all, reads as "nothing published": users never see mock or fixture data.
 */
export class ProductionPublicationsOnly implements ProductData {
  public constructor(private readonly inner: ProductData) {}
  private async live(): Promise<boolean> {
    const s = await this.inner.status();
    return s !== null && s.mode === "production";
  }
  public async marketCatalogue(): Promise<readonly MarketCatalogueInstrument[]> {
    return this.inner.marketCatalogue === undefined ? [] : this.inner.marketCatalogue();
  }
  public async volumeProfiles(): Promise<readonly ScannerVolumeProfile[]> {
    return this.inner.volumeProfiles === undefined ? [] : this.inner.volumeProfiles();
  }

  public async status(): Promise<{ readonly mode: string; readonly asOf: string; readonly publishedAt: string } | null> {
    const s = await this.inner.status();
    return s !== null && s.mode === "production" ? s : null;
  }
  public async signals(q: SignalQuery): Promise<readonly Rec[]> { return (await this.live()) ? this.inner.signals(q) : []; }
  public async signal(publicId: string): Promise<Rec | null> { return (await this.live()) ? this.inner.signal(publicId) : null; }
  public async allSignals(max: number): Promise<readonly Rec[]> { return (await this.live()) ? this.inner.allSignals(max) : []; }
  public async reports(kind: string, limit: number, cursor: { readonly at: string; readonly id: string } | null): Promise<readonly Rec[]> {
    return (await this.live()) ? this.inner.reports(kind, limit, cursor) : [];
  }
  public async report(kind: string, label: string): Promise<Rec | null> { return (await this.live()) ? this.inner.report(kind, label) : null; }
  public async latestReports(): Promise<readonly Rec[]> { return (await this.live()) ? this.inner.latestReports() : []; }
  public async methodology(): Promise<Rec | null> { return (await this.live()) ? this.inner.methodology() : null; }
  // Fundamentals are not part of the signal publication: their visibility is decided per item by recorded source rights
  // in the vie_app views (synthetic and unlicensed items are never shown), so they pass through unchanged.
  public async fundamentalEvents(q: FundamentalEventQuery): Promise<Provisioned<readonly Rec[]>> {
    return this.inner.fundamentalEvents === undefined ? { provisioned: false } : this.inner.fundamentalEvents(q);
  }
  public async fundamentalEvent(eventId: string): Promise<Provisioned<Rec | null>> {
    return this.inner.fundamentalEvent === undefined ? { provisioned: false } : this.inner.fundamentalEvent(eventId);
  }
  public async fundamentalCoverage(): Promise<Provisioned<readonly Rec[]>> {
    return this.inner.fundamentalCoverage === undefined ? { provisioned: false } : this.inner.fundamentalCoverage();
  }
  public async surgeExplanation(surgeEventId: string): Promise<Provisioned<Rec | null>> {
    return this.inner.surgeExplanation === undefined ? { provisioned: false } : this.inner.surgeExplanation(surgeEventId);
  }
  // The surge feed is scanner market data gated by the scanner's own public audience (vie.market_alert_audience), like alerts.
  public async recentSurges(limit: number): Promise<Provisioned<readonly SurgeFeedRow[]>> {
    return this.inner.recentSurges === undefined ? { provisioned: false } : this.inner.recentSurges(limit);
  }
}

export class PostgresProductData implements ProductData {
  public constructor(private readonly db: Queryable) {}

  /**
   * Rights-scoped instrument metadata from the live scanner universe. This deliberately
   * returns no price, volume, ticker, or candle fields. It is not derived from published
   * signals, so the market and watchlist catalogue works before the first signal exists.
   */
  public async marketCatalogue(): Promise<readonly MarketCatalogueInstrument[]> {
    const rows = (await this.db.query<{ venue: string; product_type: string; symbol: string; last_success_at: Date | null }>(
      `SELECT venue, product_type, symbol, last_success_at
         FROM vie_app.v_market_catalogue
        ORDER BY venue, product_type, symbol
        LIMIT 500`)).rows;
    return rows.map(r => ({ venue: r.venue, productType: r.product_type, symbol: r.symbol,
      lastSuccessAt: r.last_success_at?.toISOString() ?? null }));
  }

  /** Enabled global scanner intervals exposed as read-only choices for each user's own delivery rules. */
  public async volumeProfiles(): Promise<readonly ScannerVolumeProfile[]> {
    const rows = (await this.db.query<{ window_minutes: number; label: string; baseline_mode: string;
      baseline_lookback_minutes: number | null; baseline_lookback_days: number | null; min_baseline_samples: number;
      alert_multiple: string | number; cooldown_minutes: number; min_baseline_turnover: string | number }>(
      `SELECT window_minutes,label,baseline_mode,baseline_lookback_minutes,baseline_lookback_days,
              min_baseline_samples,alert_multiple,cooldown_minutes,min_baseline_turnover
         FROM vie_app.v_scan_surge_rules
        WHERE enabled=true
        ORDER BY window_minutes,rule_id
        LIMIT 20`)).rows;
    return rows.map(r => ({ windowMinutes:r.window_minutes,label:r.label,baselineMode:r.baseline_mode,
      baselineLookbackMinutes:r.baseline_lookback_minutes,baselineLookbackDays:r.baseline_lookback_days,
      minBaselineSamples:r.min_baseline_samples,alertMultiple:Number(r.alert_multiple),cooldownMinutes:r.cooldown_minutes,
      minBaselineTurnover:Number(r.min_baseline_turnover) }));
  }

  public async status(): Promise<{ readonly mode: string; readonly asOf: string; readonly publishedAt: string } | null> {
    const r = (await this.db.query<{ mode: string; as_of: Date; published_at: Date }>("SELECT mode, as_of, published_at FROM vie_pub.v_status")).rows[0];
    return r === undefined ? null : { mode: r.mode, asOf: r.as_of.toISOString(), publishedAt: r.published_at.toISOString() };
  }

  public async signals(q: SignalQuery): Promise<readonly Rec[]> {
    const rows = (await this.db.query<{ record: Rec }>(
      `SELECT record FROM vie_pub.v_signals
        WHERE ($1::text = 'all' OR ($1 = 'active') = (record->>'lifecycleState' IN ('qualified', 'active')))
          AND ($2::text IS NULL OR venue = $2) AND ($3::text IS NULL OR product_type = $3) AND ($4::text IS NULL OR symbol = $4)
          AND ($5::text IS NULL OR strategy_id = $5) AND ($6::text IS NULL OR outcome = $6)
          AND ($7::timestamptz IS NULL OR (issued_at, public_id) < ($7::timestamptz, $8::text))
        ORDER BY issued_at DESC, public_id DESC LIMIT $9`,
      [q.view, q.venue ?? null, q.productType ?? null, q.symbol ?? null, q.strategy ?? null, q.outcome ?? null, q.cursor?.at ?? null, q.cursor?.id ?? null, Math.min(q.limit, MAX_PAGE)])).rows;
    return rows.map(r => r.record);
  }

  public async signal(publicId: string): Promise<Rec | null> {
    return (await this.db.query<{ record: Rec }>("SELECT record FROM vie_pub.v_signals WHERE public_id = $1", [publicId])).rows[0]?.record ?? null;
  }

  public async allSignals(max: number): Promise<readonly Rec[]> {
    return (await this.db.query<{ record: Rec }>("SELECT record FROM vie_pub.v_signals ORDER BY issued_at DESC, public_id DESC LIMIT $1", [max])).rows.map(r => r.record);
  }

  public async reports(kind: string, limit: number, cursor: { readonly at: string; readonly id: string } | null): Promise<readonly Rec[]> {
    return (await this.db.query<{ record: Rec }>(
      `SELECT record FROM vie_pub.v_snapshots WHERE period_kind = $1 AND ($2::timestamptz IS NULL OR (period_start, snapshot_public_id) < ($2::timestamptz, $3::text))
        ORDER BY period_start DESC, snapshot_public_id DESC LIMIT $4`, [kind, cursor?.at ?? null, cursor?.id ?? null, Math.min(limit, MAX_PAGE)])).rows.map(r => r.record);
  }

  public async report(kind: string, label: string): Promise<Rec | null> {
    return (await this.db.query<{ record: Rec }>("SELECT record FROM vie_pub.v_snapshots WHERE period_kind = $1 AND period_label = $2 ORDER BY revision DESC LIMIT 1", [kind, label])).rows[0]?.record ?? null;
  }

  public async latestReports(): Promise<readonly Rec[]> {
    return (await this.db.query<{ record: Rec }>("SELECT DISTINCT ON (period_kind) record FROM vie_pub.v_snapshots ORDER BY period_kind, period_start DESC, snapshot_public_id DESC")).rows.map(r => r.record);
  }

  public async methodology(): Promise<Rec | null> {
    return (await this.db.query<{ document: Rec }>("SELECT document FROM vie_pub.v_methodology")).rows[0]?.document ?? null;
  }

  // ---------------------------------------------------------------- fundamental intelligence (vie_app views only)

  public async fundamentalEvents(q: FundamentalEventQuery): Promise<Provisioned<readonly Rec[]>> {
    return provisioned(async () => (await this.db.query<{ record: Rec }>(
      `SELECT jsonb_build_object('eventId', e.event_id, 'version', e.version, 'category', e.category, 'status', e.status, 'severity', e.severity,
                'sourceConfidence', e.source_confidence, 'title', e.title, 'summary', e.summary, 'eventOccurredAt', e.event_occurred_at,
                'timePrecision', e.time_precision, 'firstPublishedAt', e.first_published_at, 'firstSeenAt', e.first_seen_at,
                'recordedAt', e.version_recorded_at, 'sources', coalesce(e.sources, '[]'::jsonb),
                'assets', coalesce((SELECT jsonb_agg(jsonb_build_object('assetId', a.asset_id, 'symbol', a.symbol, 'relationship', a.relationship,
                                     'confidence', a.confidence) ORDER BY a.symbol) FROM vie_app.v_fi_event_assets a
                                     WHERE a.event_id = e.event_id AND a.event_version = e.version), '[]'::jsonb)) AS record
         FROM vie_app.v_fi_events e
        WHERE ($1::text IS NULL OR e.category = $1)
          AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM vie_app.v_fi_event_assets a WHERE a.event_id = e.event_id AND a.event_version = e.version AND a.asset_id = $2))
          AND ($3::timestamptz IS NULL OR (e.version_recorded_at, e.event_id::text) < ($3::timestamptz, $4::text))
        ORDER BY e.version_recorded_at DESC, e.event_id::text DESC LIMIT $5`,
      [q.category ?? null, q.assetId ?? null, q.cursor?.at ?? null, q.cursor?.id ?? null, Math.min(q.limit, MAX_PAGE)])).rows.map(r => r.record));
  }

  public async fundamentalEvent(eventId: string): Promise<Provisioned<Rec | null>> {
    return provisioned(async () => (await this.db.query<{ record: Rec }>(
      `SELECT jsonb_build_object('eventId', e.event_id, 'version', e.version, 'category', e.category, 'status', e.status, 'severity', e.severity,
                'sourceConfidence', e.source_confidence, 'title', e.title, 'summary', e.summary, 'eventOccurredAt', e.event_occurred_at,
                'timePrecision', e.time_precision, 'firstPublishedAt', e.first_published_at, 'firstSeenAt', e.first_seen_at,
                'recordedAt', e.version_recorded_at, 'firstRecordedAt', e.first_recorded_at, 'sources', coalesce(e.sources, '[]'::jsonb),
                'assets', coalesce((SELECT jsonb_agg(jsonb_build_object('assetId', a.asset_id, 'symbol', a.symbol, 'name', a.name, 'relationship', a.relationship,
                                     'confidence', a.confidence, 'mechanism', a.mechanism) ORDER BY a.symbol) FROM vie_app.v_fi_event_assets a
                                     WHERE a.event_id = e.event_id AND a.event_version = e.version), '[]'::jsonb)) AS record
         FROM vie_app.v_fi_events e WHERE e.event_id = $1::uuid`, [eventId])).rows[0]?.record ?? null);
  }

  public async fundamentalCoverage(): Promise<Provisioned<readonly Rec[]>> {
    return provisioned(async () => (await this.db.query<{ record: Rec }>(
      `SELECT jsonb_build_object('sourceId', source_id, 'displayName', display_name, 'sourceClass', source_class, 'enabled', enabled,
                'ingestRefusal', ingest_refusal, 'displayRefusal', display_refusal, 'lastSuccessAt', last_success_at,
                'lastFailureAt', last_failure_at, 'observations7d', observations_7d) AS record
         FROM vie_app.v_fi_source_coverage ORDER BY source_id LIMIT 100`)).rows.map(r => r.record));
  }

  /** Only surges whose market data may be shown to everyone ('public' audience) are explained; anything else reads as not found. */
  public async surgeExplanation(surgeEventId: string): Promise<Provisioned<Rec | null>> {
    return provisioned(async () => (await this.db.query<{ record: Rec }>(
      `SELECT jsonb_build_object('surgeEventId', surge_event_id, 'venue', venue, 'productType', product_type, 'symbol', symbol,
                'windowMinutes', window_minutes, 'windowStart', window_start, 'windowEnd', window_end, 'multiple', multiple, 'severity', severity,
                'assetSymbol', asset_symbol, 'assetName', asset_name, 'methodologyVersion', methodology_version, 'status', status,
                'causality', causality, 'directionalImpact', directional_impact, 'attributionAsOf', attribution_as_of,
                'events', events, 'hiddenEventCount', hidden_event_count,
                -- Migration 048 columns, read through to_jsonb so this query also works before 048 (they are then null).
                'priceChangePct', to_jsonb(e) -> 'price_change_pct', 'marketConcurrency', to_jsonb(e) -> 'market_concurrency') AS record
         FROM vie_app.v_fi_surge_explanations e WHERE surge_event_id = $1::uuid AND market_audience = 'public'`, [surgeEventId])).rows[0]?.record ?? null);
  }

  public async recentSurges(limit: number): Promise<Provisioned<readonly SurgeFeedRow[]>> {
    return provisioned(async () => (await this.db.query<{ event_id: string; venue: string; product_type: string; symbol: string; window_minutes: number;
      window_start: Date; window_end: Date; multiple: string; severity: string; price_change_pct: string | null; detected_at: Date; investigation_status: string | null }>(
      `SELECT event_id, venue, product_type, symbol, window_minutes, window_start, window_end, multiple, severity, price_change_pct, detected_at, investigation_status
         FROM vie_app.v_public_volume_surges ORDER BY detected_at DESC, event_id LIMIT $1`, [Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.floor(limit))) : 100])).rows.map(r => ({
      eventId: r.event_id, venue: r.venue, productType: r.product_type, symbol: r.symbol, windowMinutes: Number(r.window_minutes),
      windowStart: new Date(r.window_start).toISOString(), windowEnd: new Date(r.window_end).toISOString(), multiple: Number(r.multiple), severity: r.severity,
      priceChangePct: r.price_change_pct === null ? null : Number(r.price_change_pct), detectedAt: new Date(r.detected_at).toISOString(),
      investigationStatus: r.investigation_status })));
  }
}
