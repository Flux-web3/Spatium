import type { ClassificationStatus, CoverageState, NonNegativeDecimalString, OneMinuteAggregate, ProductType, Venue } from "@vie-mavi/domain";
import type { Queryable } from "./database.js";

export interface MappingSeriesInfo {
  readonly mappingId: string;
  readonly venue: Venue;
  readonly productType: ProductType;
  readonly venueInstrumentId: string;
  readonly canonicalInstrumentId: string;
  readonly quoteAsset: string;
  readonly mappingVersion: string;
  readonly lifecycleState: string;
  readonly approved: boolean;
}

interface Row {
  window_start: Date; window_end: Date; coverage_state: CoverageState; covered_duration_ms: number | null;
  open_price: string | null; high_price: string | null; low_price: string | null; close_price: string | null; base_quantity: string | null; quote_turnover: string | null;
  trade_count: string | null; taker_buy_quote_turnover: string | null; taker_sell_quote_turnover: string | null;
  aggressor_classification_status: ClassificationStatus | null; aggressor_buy_quote_turnover: string | null; aggressor_sell_quote_turnover: string | null;
  aggressor_unknown_quote_turnover: string | null; aggressor_buy_trade_count: string | null; aggressor_sell_trade_count: string | null; aggressor_unknown_trade_count: string | null;
  duplicate_event_count: number | null; rpi_classification_status: ClassificationStatus; rpi_quote_turnover: string | null; non_rpi_quote_turnover: string | null;
  rpi_unclassified_quote_turnover: string | null; block_trade_classification_status: ClassificationStatus; block_trade_quote_turnover: string | null;
  non_block_trade_quote_turnover: string | null; block_trade_unclassified_quote_turnover: string | null; source_event_time_min: Date | null; source_event_time_max: Date | null;
  first_source_event_id: string | null; last_source_event_id: string | null; last_received_at: Date | null; adapter_versions: string[]; aggregation_version: string;
  quality_reasons: string[]; mapping_version: string; quote_asset: string;
}

const n = (v: string | null): number | null => (v === null ? null : Number(v));
const d = (v: string | null): NonNegativeDecimalString | null => v as NonNegativeDecimalString | null;

/**
 * Read-only access to stored one-minute trade aggregates for the feature
 * engine. Rows are returned exactly as stored (NUMERIC as text); rows written
 * before migration 011 carry no aggressor breakdown (status null), which the
 * feature layer reports as not_reported, never as zero.
 */
export class AggregateReader {
  public constructor(private readonly db: Queryable) {}

  public async mapping(mappingId: string): Promise<MappingSeriesInfo> {
    const r = (await this.db.query<{ mapping_id: string; venue: Venue; product_type: ProductType; venue_instrument_id: string; canonical_instrument_id: string; quote_asset: string; mapping_version: string; lifecycle_state: string; approved_at: Date | null }>(
      `SELECT m.mapping_id, m.venue, m.product_type, m.venue_instrument_id, m.canonical_instrument_id, i.quote_asset, m.mapping_version, m.lifecycle_state, m.approved_at
         FROM vie.venue_instrument_mappings m JOIN vie.instruments i ON i.canonical_instrument_id = m.canonical_instrument_id WHERE m.mapping_id = $1`, [mappingId])).rows[0];
    if (r === undefined) throw new Error("Unknown mapping " + mappingId);
    return { mappingId: r.mapping_id, venue: r.venue, productType: r.product_type, venueInstrumentId: r.venue_instrument_id, canonicalInstrumentId: r.canonical_instrument_id,
      quoteAsset: r.quote_asset, mappingVersion: r.mapping_version, lifecycleState: r.lifecycle_state, approved: r.approved_at !== null };
  }

  public async load(info: MappingSeriesInfo, fromMs: number, toMs: number): Promise<OneMinuteAggregate[]> {
    const rows = (await this.db.query<Row>(
      `SELECT window_start, window_end, coverage_state, covered_duration_ms, open_price::text, high_price::text, low_price::text, close_price::text, base_quantity::text,
              quote_turnover::text, trade_count::text, taker_buy_quote_turnover::text, taker_sell_quote_turnover::text, aggressor_classification_status,
              aggressor_buy_quote_turnover::text, aggressor_sell_quote_turnover::text, aggressor_unknown_quote_turnover::text, aggressor_buy_trade_count::text,
              aggressor_sell_trade_count::text, aggressor_unknown_trade_count::text, duplicate_event_count, rpi_classification_status, rpi_quote_turnover::text,
              non_rpi_quote_turnover::text, rpi_unclassified_quote_turnover::text, block_trade_classification_status, block_trade_quote_turnover::text,
              non_block_trade_quote_turnover::text, block_trade_unclassified_quote_turnover::text, source_event_time_min, source_event_time_max, first_source_event_id,
              last_source_event_id, last_received_at, adapter_versions, aggregation_version, quality_reasons, mapping_version, quote_asset
         FROM vie.market_aggregates_1m WHERE mapping_id = $1 AND provenance = 'trade_derived' AND window_start >= $2 AND window_start < $3 ORDER BY window_start`,
      [info.mappingId, new Date(fromMs), new Date(toMs)])).rows;
    return rows.map(r => ({
      series: { mappingId: info.mappingId, venue: info.venue, productType: info.productType, venueInstrumentId: info.venueInstrumentId, canonicalInstrumentId: info.canonicalInstrumentId,
        quoteAsset: r.quote_asset, mappingVersion: r.mapping_version },
      windowStartMs: r.window_start.getTime(), windowEndMs: r.window_end.getTime(), coverageState: r.coverage_state, coveredDurationMs: r.covered_duration_ms ?? 0,
      openPrice: d(r.open_price), highPrice: d(r.high_price), lowPrice: d(r.low_price), closePrice: d(r.close_price), baseQuantity: d(r.base_quantity), quoteTurnover: d(r.quote_turnover),
      tradeCount: n(r.trade_count), takerBuyQuoteTurnover: d(r.taker_buy_quote_turnover), takerSellQuoteTurnover: d(r.taker_sell_quote_turnover),
      aggressorClassificationStatus: (r.aggressor_classification_status ?? null) as ClassificationStatus,
      aggressorBuyQuoteTurnover: d(r.aggressor_buy_quote_turnover), aggressorSellQuoteTurnover: d(r.aggressor_sell_quote_turnover), aggressorUnknownQuoteTurnover: d(r.aggressor_unknown_quote_turnover),
      aggressorBuyTradeCount: n(r.aggressor_buy_trade_count), aggressorSellTradeCount: n(r.aggressor_sell_trade_count), aggressorUnknownTradeCount: n(r.aggressor_unknown_trade_count),
      duplicateEventCount: r.duplicate_event_count as number,
      rpiClassificationStatus: r.rpi_classification_status, rpiQuoteTurnover: d(r.rpi_quote_turnover), nonRpiQuoteTurnover: d(r.non_rpi_quote_turnover), rpiUnclassifiedQuoteTurnover: d(r.rpi_unclassified_quote_turnover),
      blockTradeClassificationStatus: r.block_trade_classification_status, blockTradeQuoteTurnover: d(r.block_trade_quote_turnover), nonBlockTradeQuoteTurnover: d(r.non_block_trade_quote_turnover),
      blockTradeUnclassifiedQuoteTurnover: d(r.block_trade_unclassified_quote_turnover), firstSourceEventTimeMs: r.source_event_time_min?.getTime() ?? null,
      lastSourceEventTimeMs: r.source_event_time_max?.getTime() ?? null, firstSourceEventId: r.first_source_event_id, lastSourceEventId: r.last_source_event_id,
      lastReceivedAtMs: r.last_received_at?.getTime() ?? null, adapterVersions: r.adapter_versions, aggregationVersion: r.aggregation_version, qualityReasons: r.quality_reasons
    }));
  }
}
