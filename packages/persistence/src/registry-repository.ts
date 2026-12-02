import {
  asNonNegativeDecimalString,
  legacyMappingStatus,
  nextMappingState,
  type MappingLifecycleState,
  type MappingTransition,
  type ProductType,
  type SourceQuantityUnit,
  type Venue,
  type VenueInstrumentIdentity
} from "@vie-mavi/domain";
import {
  approveInstrumentMapping,
  type InstrumentMetadataCandidate,
  type QuantityUnitApproval,
  type StreamKind
} from "@vie-mavi/exchange-adapters";
import {
  candidateFingerprint,
  compareMetadata,
  type ActiveMappingSpec,
  type MetadataChange,
  type MetadataResult
} from "@vie-mavi/ingestion";
import type pg from "pg";
import type { Database, Queryable } from "./database.js";

export class RegistryError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "RegistryError";
  }
}

export interface MappingRecord {
  readonly mappingId: string;
  readonly venue: Venue;
  readonly productType: ProductType;
  readonly venueInstrumentId: string;
  readonly canonicalInstrumentId: string;
  readonly baseAsset: string;
  readonly quoteAsset: string;
  readonly settlementAsset: string | null;
  readonly sourceQuantityUnit: SourceQuantityUnit | null;
  readonly contractSizeInBaseAsset: string | null;
  readonly mappingVersion: string;
  readonly lifecycleState: MappingLifecycleState;
  readonly mappingStatus: string;
  readonly metadataSnapshotId: string | null;
  readonly priceTickSize: string | null;
  readonly quantityStep: string | null;
  readonly exchangeStatus: string | null;
  readonly contractType: string | null;
  readonly quantityUnitEvidenceKind: string | null;
  readonly quantityUnitEvidenceUri: string | null;
  readonly entitlementId: string | null;
  readonly approvedAtMs: number | null;
  readonly activatedAtMs: number | null;
  readonly suspensionReason: string | null;
  readonly metadataCheckedAtMs: number | null;
  readonly metadataDrift: boolean;
}

interface MappingRow {
  mapping_id: string;
  venue: Venue;
  product_type: ProductType;
  venue_instrument_id: string;
  canonical_instrument_id: string;
  base_asset: string;
  quote_asset: string;
  settlement_asset: string | null;
  source_quantity_unit: SourceQuantityUnit | null;
  contract_size_in_base_asset: string | null;
  mapping_version: string;
  lifecycle_state: MappingLifecycleState;
  mapping_status: string;
  metadata_snapshot_id: string | null;
  price_tick_size: string | null;
  quantity_step: string | null;
  exchange_status: string | null;
  contract_type: string | null;
  quantity_unit_evidence_kind: string | null;
  quantity_unit_evidence_uri: string | null;
  entitlement_id: string | null;
  approved_at: Date | null;
  activated_at: Date | null;
  suspension_reason: string | null;
  metadata_checked_at: Date | null;
  metadata_drift: boolean;
}

const MAPPING_SELECT = `SELECT m.mapping_id, m.venue, m.product_type, m.venue_instrument_id, m.canonical_instrument_id,
  i.base_asset, i.quote_asset, m.settlement_asset, m.source_quantity_unit,
  m.contract_size_in_base_asset::text AS contract_size_in_base_asset, m.mapping_version, m.lifecycle_state,
  m.mapping_status, m.metadata_snapshot_id, m.price_tick_size::text AS price_tick_size,
  m.quantity_step::text AS quantity_step, m.exchange_status, m.contract_type,
  m.quantity_unit_evidence_kind, m.quantity_unit_evidence_uri, m.entitlement_id, m.approved_at,
  m.activated_at, m.suspension_reason, m.metadata_checked_at, m.metadata_drift
FROM vie.venue_instrument_mappings m
JOIN vie.instruments i ON i.canonical_instrument_id = m.canonical_instrument_id`;

function toRecord(row: MappingRow): MappingRecord {
  return {
    mappingId: row.mapping_id,
    venue: row.venue,
    productType: row.product_type,
    venueInstrumentId: row.venue_instrument_id,
    canonicalInstrumentId: row.canonical_instrument_id,
    baseAsset: row.base_asset,
    quoteAsset: row.quote_asset,
    settlementAsset: row.settlement_asset,
    sourceQuantityUnit: row.source_quantity_unit,
    contractSizeInBaseAsset: row.contract_size_in_base_asset,
    mappingVersion: row.mapping_version,
    lifecycleState: row.lifecycle_state,
    mappingStatus: row.mapping_status,
    metadataSnapshotId: row.metadata_snapshot_id,
    priceTickSize: row.price_tick_size,
    quantityStep: row.quantity_step,
    exchangeStatus: row.exchange_status,
    contractType: row.contract_type,
    quantityUnitEvidenceKind: row.quantity_unit_evidence_kind,
    quantityUnitEvidenceUri: row.quantity_unit_evidence_uri,
    entitlementId: row.entitlement_id,
    approvedAtMs: row.approved_at?.getTime() ?? null,
    activatedAtMs: row.activated_at?.getTime() ?? null,
    suspensionReason: row.suspension_reason,
    metadataCheckedAtMs: row.metadata_checked_at?.getTime() ?? null,
    metadataDrift: row.metadata_drift
  };
}

export function streamKindFor(venue: Venue, productType: ProductType): StreamKind {
  if (venue === "binance") return productType === "spot" ? "binance_spot" : "binance_usdm";
  return productType === "spot" ? "bybit_spot" : "bybit_linear";
}

export function streamNameFor(kind: StreamKind, symbol: string): string {
  return kind + ":" + symbol;
}

async function audit(client: Queryable, actor: string, eventType: string, entityId: string, payload: Record<string, unknown>): Promise<void> {
  await client.query(
    `INSERT INTO vie.audit_events (actor_key, event_type, entity_type, entity_id, event_payload)
     VALUES ($1, $2, 'venue_instrument_mapping', $3, $4::jsonb)`,
    [actor, eventType, entityId, JSON.stringify(payload)]
  );
}

/**
 * Instrument registry. Every lifecycle step is a single transaction that
 * locks the mapping, validates the domain transition and evidence, updates
 * the row (database constraints and triggers enforce the same rules again)
 * and appends an audit event.
 */
export class RegistryRepository {
  private readonly db: Database;

  public constructor(db: Database) {
    this.db = db;
  }

  public async recordMetadataSnapshot(
    candidate: InstrumentMetadataCandidate,
    sourceEndpoint: string,
    fetchedAtMs: number,
    client: Queryable = this.db
  ): Promise<string> {
    const fingerprint = candidateFingerprint(candidate);
    const inserted = await client.query<{ snapshot_id: string }>(
      `INSERT INTO vie.instrument_metadata_snapshots
         (venue, product_type, venue_instrument_id, fingerprint, candidate, exchange_status, is_trading, source_endpoint, fetched_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)
       ON CONFLICT (venue, product_type, venue_instrument_id, fingerprint) DO NOTHING
       RETURNING snapshot_id`,
      [candidate.venue, candidate.productType, candidate.venueInstrumentId, fingerprint, JSON.stringify(candidate),
        candidate.exchangeStatus, candidate.isTrading, sourceEndpoint, new Date(fetchedAtMs)]
    );
    if (inserted.rows[0] !== undefined) return inserted.rows[0].snapshot_id;
    const existing = await client.query<{ snapshot_id: string }>(
      `SELECT snapshot_id FROM vie.instrument_metadata_snapshots
       WHERE venue = $1 AND product_type = $2 AND venue_instrument_id = $3 AND fingerprint = $4`,
      [candidate.venue, candidate.productType, candidate.venueInstrumentId, fingerprint]
    );
    const row = existing.rows[0];
    if (row === undefined) throw new RegistryError("Metadata snapshot vanished after conflict.");
    return row.snapshot_id;
  }

  public async snapshotCandidate(snapshotId: string, client: Queryable = this.db): Promise<InstrumentMetadataCandidate> {
    const result = await client.query<{ candidate: InstrumentMetadataCandidate }>(
      "SELECT candidate FROM vie.instrument_metadata_snapshots WHERE snapshot_id = $1",
      [snapshotId]
    );
    const row = result.rows[0];
    if (row === undefined) throw new RegistryError("Unknown metadata snapshot " + snapshotId);
    return row.candidate;
  }

  /**
   * Register a discovered candidate as a new mapping version. The quantity
   * unit stays NULL (unknown). If the instrument is currently trading the
   * metadata is validated in the same transaction; otherwise it remains
   * "discovered" and cannot progress.
   */
  public async discover(input: {
    readonly candidate: InstrumentMetadataCandidate;
    readonly sourceEndpoint: string;
    readonly fetchedAtMs: number;
    readonly mappingVersion: string;
    readonly actor: string;
  }): Promise<MappingRecord> {
    const candidate = input.candidate;
    if (!/^[a-z0-9][a-z0-9._-]{2,63}$/u.test(input.mappingVersion)) {
      throw new RegistryError("mappingVersion must be 3-64 lowercase characters [a-z0-9._-].");
    }
    return this.db.withTransaction(async client => {
      const snapshotId = await this.recordMetadataSnapshot(candidate, input.sourceEndpoint, input.fetchedAtMs, client);
      await client.query(
        `INSERT INTO vie.instruments (canonical_instrument_id, base_asset, quote_asset)
         VALUES ($1, $2, $3) ON CONFLICT (canonical_instrument_id) DO NOTHING`,
        [candidate.canonicalInstrumentId, candidate.baseAsset, candidate.quoteAsset]
      );
      const instrument = await client.query<{ base_asset: string; quote_asset: string }>(
        "SELECT base_asset, quote_asset FROM vie.instruments WHERE canonical_instrument_id = $1",
        [candidate.canonicalInstrumentId]
      );
      const instrumentRow = instrument.rows[0];
      if (instrumentRow?.base_asset !== candidate.baseAsset || instrumentRow.quote_asset !== candidate.quoteAsset) {
        throw new RegistryError("Canonical instrument assets do not match the candidate.");
      }
      const state: MappingLifecycleState = candidate.isTrading ? "metadata_validated" : "discovered";
      const inserted = await client.query<{ mapping_id: string }>(
        `INSERT INTO vie.venue_instrument_mappings (
           venue, product_type, venue_instrument_id, canonical_instrument_id, settlement_asset,
           source_quantity_unit, mapping_version, mapping_status, lifecycle_state, metadata_snapshot_id,
           contract_type, exchange_status, price_tick_size, quantity_step, min_source_quantity,
           max_source_quantity, max_market_source_quantity, min_notional_or_order_amount,
           base_precision, quote_precision, metadata_checked_at
         ) VALUES ($1, $2, $3, $4, $5, NULL, $6, 'pending', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
         RETURNING mapping_id`,
        [candidate.venue, candidate.productType, candidate.venueInstrumentId, candidate.canonicalInstrumentId,
          candidate.settlementAsset, input.mappingVersion, state, snapshotId, candidate.contractType,
          candidate.exchangeStatus, candidate.priceTickSize, candidate.quantityStep, candidate.minSourceQuantity,
          candidate.maxSourceQuantity, candidate.maxMarketSourceQuantity, candidate.minQuoteOrderAmount,
          candidate.basePrecision, candidate.quotePrecision, new Date(input.fetchedAtMs)]
      );
      const mappingId = inserted.rows[0]?.mapping_id;
      if (mappingId === undefined) throw new RegistryError("Mapping insert returned no id.");
      await audit(client, input.actor, "mapping_discovered", mappingId, {
        snapshotId, state, exchangeStatus: candidate.exchangeStatus, mappingVersion: input.mappingVersion
      });
      return this.getLocked(client, mappingId);
    });
  }

  private async getLocked(client: Queryable, mappingId: string, lock = false): Promise<MappingRecord> {
    const result = await client.query<MappingRow>(
      MAPPING_SELECT + " WHERE m.mapping_id = $1" + (lock ? " FOR UPDATE OF m" : ""),
      [mappingId]
    );
    const row = result.rows[0];
    if (row === undefined) throw new RegistryError("Unknown mapping " + mappingId);
    return toRecord(row);
  }

  public async get(mappingId: string): Promise<MappingRecord> {
    return this.getLocked(this.db, mappingId);
  }

  public async list(): Promise<readonly MappingRecord[]> {
    const result = await this.db.query<MappingRow>(MAPPING_SELECT + " ORDER BY m.venue, m.product_type, m.venue_instrument_id, m.created_at");
    return result.rows.map(toRecord);
  }

  private async transition(
    mappingId: string,
    transition: MappingTransition,
    actor: string,
    apply: (client: pg.PoolClient, record: MappingRecord, next: MappingLifecycleState) => Promise<Record<string, unknown>>
  ): Promise<MappingRecord> {
    return this.db.withTransaction(async client => {
      const record = await this.getLocked(client, mappingId, true);
      const next = nextMappingState(record.lifecycleState, transition);
      const detail = await apply(client, record, next);
      await client.query(
        "UPDATE vie.venue_instrument_mappings SET lifecycle_state = $2, mapping_status = $3 WHERE mapping_id = $1",
        [mappingId, next, legacyMappingStatus(next)]
      );
      await audit(client, actor, "mapping_" + transition, mappingId, { from: record.lifecycleState, to: next, ...detail });
      return this.getLocked(client, mappingId);
    });
  }

  /**
   * Verify the quantity unit through the existing approval gate
   * (approveInstrumentMapping): Spot base-asset documentation, or
   * trade-to-kline reconciliation evidence where cross-checking is required.
   */
  public async verifyQuantityUnit(mappingId: string, approval: QuantityUnitApproval, actor: string): Promise<MappingRecord> {
    return this.transition(mappingId, "verify_quantity_unit", actor, async (client, record) => {
      if (record.metadataSnapshotId === null) throw new RegistryError("Mapping has no metadata snapshot.");
      if (approval.mappingVersion !== record.mappingVersion) {
        throw new RegistryError("Approval mapping version must equal the mapping's version " + record.mappingVersion + ".");
      }
      const candidate = await this.snapshotCandidate(record.metadataSnapshotId, client);
      const identity = approveInstrumentMapping(candidate, approval);
      await client.query(
        `UPDATE vie.venue_instrument_mappings SET
           source_quantity_unit = $2, contract_size_in_base_asset = $3,
           quantity_unit_evidence_kind = $4, quantity_unit_evidence_uri = $5, quantity_unit_verified_at = $6
         WHERE mapping_id = $1`,
        [mappingId, identity.sourceQuantityUnit, identity.contractSizeInBaseAsset, approval.evidenceKind,
          approval.evidenceUri, new Date(approval.reviewedAtMs)]
      );
      return { evidenceKind: approval.evidenceKind, evidenceUri: approval.evidenceUri, unit: identity.sourceQuantityUnit };
    });
  }

  public async recordEntitlement(input: {
    readonly provider: string;
    readonly venue: Venue;
    readonly productType: ProductType;
    readonly dataset: string;
    readonly accessChannel: string;
    readonly purpose: string;
    readonly territoryCode: string;
    readonly termsVersion: string;
    readonly rightsStatus: "pending" | "approved" | "rejected";
    readonly evidenceUri: string | null;
    readonly reviewedAtMs: number | null;
    readonly expiresAtMs: number | null;
    readonly reviewNotes: string | null;
    readonly actor: string;
  }): Promise<string> {
    return this.db.withTransaction(async client => {
      const result = await client.query<{ entitlement_id: string }>(
        `INSERT INTO vie.provider_entitlements (
           provider, venue, product_type, dataset, access_channel, purpose, territory_code,
           terms_version, rights_status, evidence_uri, reviewed_at, effective_at, expires_at, review_notes
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, $12, $13)
         RETURNING entitlement_id`,
        [input.provider, input.venue, input.productType, input.dataset, input.accessChannel, input.purpose,
          input.territoryCode, input.termsVersion, input.rightsStatus, input.evidenceUri,
          input.reviewedAtMs === null ? null : new Date(input.reviewedAtMs),
          input.expiresAtMs === null ? null : new Date(input.expiresAtMs), input.reviewNotes]
      );
      const entitlementId = result.rows[0]?.entitlement_id;
      if (entitlementId === undefined) throw new RegistryError("Entitlement insert returned no id.");
      await client.query(
        `INSERT INTO vie.audit_events (actor_key, event_type, entity_type, entity_id, event_payload)
         VALUES ($1, 'entitlement_recorded', 'provider_entitlement', $2, $3::jsonb)`,
        [input.actor, entitlementId, JSON.stringify({ venue: input.venue, productType: input.productType, rightsStatus: input.rightsStatus, termsVersion: input.termsVersion })]
      );
      return entitlementId;
    });
  }

  /** Link an approved, current entitlement (the DB trigger re-checks it). */
  public async reviewRights(mappingId: string, entitlementId: string, actor: string, reviewedAtMs: number): Promise<MappingRecord> {
    return this.transition(mappingId, "review_rights", actor, async client => {
      await client.query(
        "UPDATE vie.venue_instrument_mappings SET entitlement_id = $2, rights_reviewed_at = $3 WHERE mapping_id = $1",
        [mappingId, entitlementId, new Date(reviewedAtMs)]
      );
      return { entitlementId };
    });
  }

  public async approve(mappingId: string, actor: string, approvedAtMs: number): Promise<MappingRecord> {
    return this.transition(mappingId, "approve", actor, async (client, record) => {
      const current = await client.query<{ mapping_id: string }>(
        `SELECT mapping_id FROM vie.venue_instrument_mappings
         WHERE venue = $1 AND product_type = $2 AND venue_instrument_id = $3
           AND mapping_status = 'verified' AND valid_to IS NULL AND mapping_id <> $4`,
        [record.venue, record.productType, record.venueInstrumentId, mappingId]
      );
      if ((current.rowCount ?? 0) > 0) {
        throw new RegistryError("Another approved mapping version is current for this instrument; retire it first.");
      }
      await client.query(
        `UPDATE vie.venue_instrument_mappings SET approved_at = $2, approved_by = $3, verified_at = $2,
           mapping_evidence_uri = quantity_unit_evidence_uri
         WHERE mapping_id = $1`,
        [mappingId, new Date(approvedAtMs), actor]
      );
      return {};
    });
  }

  /** Enable ingestion. Requires metadata confirmed within maxMetadataAgeMs. */
  public async activate(mappingId: string, actor: string, nowMs: number, maxMetadataAgeMs: number): Promise<MappingRecord> {
    return this.transition(mappingId, "activate", actor, async (client, record) => {
      if (record.metadataCheckedAtMs === null || nowMs - record.metadataCheckedAtMs > maxMetadataAgeMs) {
        throw new RegistryError("Metadata must be re-confirmed (refresh-metadata) within " + maxMetadataAgeMs + " ms before activation.");
      }
      if (record.metadataDrift) {
        throw new RegistryError("Metadata drift is unresolved; review and create a new mapping version if required.");
      }
      await client.query("UPDATE vie.venue_instrument_mappings SET activated_at = $2 WHERE mapping_id = $1", [mappingId, new Date(nowMs)]);
      return {};
    });
  }

  public async deactivate(mappingId: string, actor: string): Promise<MappingRecord> {
    return this.transition(mappingId, "deactivate", actor, async () => ({}));
  }

  public async suspend(mappingId: string, reason: string, actor: string, client?: pg.PoolClient): Promise<MappingRecord> {
    if (reason.trim().length === 0) throw new RegistryError("A suspension reason is required.");
    const apply = async (c: Queryable): Promise<Record<string, unknown>> => {
      await c.query(
        "UPDATE vie.venue_instrument_mappings SET suspended_at = now(), suspension_reason = $2 WHERE mapping_id = $1",
        [mappingId, reason]
      );
      return { reason };
    };
    if (client === undefined) return this.transition(mappingId, "suspend", actor, c => apply(c));
    const record = await this.getLocked(client, mappingId, true);
    const next = nextMappingState(record.lifecycleState, "suspend");
    await apply(client);
    await client.query(
      "UPDATE vie.venue_instrument_mappings SET lifecycle_state = $2, mapping_status = $3 WHERE mapping_id = $1",
      [mappingId, next, legacyMappingStatus(next)]
    );
    await audit(client, actor, "mapping_suspend", mappingId, { from: record.lifecycleState, to: next, reason });
    return this.getLocked(client, mappingId);
  }

  public async retire(mappingId: string, actor: string): Promise<MappingRecord> {
    return this.transition(mappingId, "retire", actor, async client => {
      await client.query("UPDATE vie.venue_instrument_mappings SET valid_to = now() WHERE mapping_id = $1", [mappingId]);
      return {};
    });
  }

  /**
   * Apply a metadata refresh result. Contract changes, loss of trading
   * status and delisting suspend the mapping (fail closed); limit changes are
   * recorded as drift. Fetch errors are audited without changing state.
   */
  public async applyMetadataRefresh(
    mappingId: string,
    result: MetadataResult,
    sourceEndpoint: string,
    actor = "metadata_refresh"
  ): Promise<{ readonly change: MetadataChange | null; readonly suspended: boolean; readonly record: MappingRecord }> {
    return this.db.withTransaction(async client => {
      const record = await this.getLocked(client, mappingId, true);
      const terminal = record.lifecycleState === "suspended" || record.lifecycleState === "retired";
      if (result.status === "error") {
        await audit(client, actor, "metadata_refresh_failed", mappingId, { errorKind: result.errorKind, message: result.message });
        if (result.errorKind === "not_listed" && !terminal) {
          const suspended = await this.suspend(mappingId, "metadata_not_listed", actor, client);
          return { change: null, suspended: true, record: suspended };
        }
        return { change: null, suspended: false, record };
      }
      if (record.metadataSnapshotId === null) throw new RegistryError("Mapping has no metadata snapshot to compare.");
      const previous = await this.snapshotCandidate(record.metadataSnapshotId, client);
      const change = compareMetadata(previous, result.candidate);
      const snapshotId = await this.recordMetadataSnapshot(result.candidate, sourceEndpoint, result.fetchedAtMs, client);
      await client.query(
        `UPDATE vie.venue_instrument_mappings SET metadata_checked_at = $2,
           metadata_drift = metadata_drift OR $3
         WHERE mapping_id = $1`,
        [mappingId, new Date(result.fetchedAtMs), change.kind === "limits_changed"]
      );
      await audit(client, actor, "metadata_refreshed", mappingId, { change, snapshotId });
      const invalidating = change.kind === "contract_changed" ||
        (change.kind === "status_changed" && !result.candidate.isTrading);
      if (invalidating && !terminal) {
        const suspended = await this.suspend(mappingId, "metadata_" + change.kind, actor, client);
        return { change, suspended: true, record: suspended };
      }
      return { change, suspended: false, record: await this.getLocked(client, mappingId) };
    });
  }

  /** Approved mapping versions (approved or active) for health/refresh. */
  public async listApprovedOrActive(): Promise<readonly MappingRecord[]> {
    const result = await this.db.query<MappingRow>(MAPPING_SELECT + " WHERE m.lifecycle_state IN ('approved', 'active') ORDER BY m.venue, m.product_type, m.venue_instrument_id");
    return result.rows.map(toRecord);
  }

  /**
   * Load active mappings with their durable checkpoints. Each identity is
   * reconstructed only from verified columns and re-validated; a mapping
   * with an unknown unit or missing contract size fails closed.
   */
  public async loadActiveMappings(): Promise<readonly ActiveMappingSpec[]> {
    const result = await this.db.query<MappingRow & { last_finalized_window_end: Date | null; last_source_event_id: string | null; last_event_time: Date | null }>(
      `SELECT x.*, c.last_finalized_window_end, c.last_source_event_id, c.last_event_time
       FROM (${MAPPING_SELECT} WHERE m.lifecycle_state = 'active') x
       LEFT JOIN vie.ingestion_checkpoints c
         ON c.mapping_id = x.mapping_id
        AND c.endpoint_group = CASE WHEN x.venue = 'binance' AND x.product_type = 'spot' THEN 'binance_spot'
                                    WHEN x.venue = 'binance' THEN 'binance_usdm'
                                    WHEN x.product_type = 'spot' THEN 'bybit_spot' ELSE 'bybit_linear' END
        AND c.stream_name = c.endpoint_group || ':' || x.venue_instrument_id
       ORDER BY x.venue, x.product_type, x.venue_instrument_id`
    );
    return result.rows.map(row => {
      const record = toRecord(row);
      if (record.sourceQuantityUnit === null) throw new RegistryError("Active mapping " + record.mappingId + " has no verified unit.");
      if (record.sourceQuantityUnit === "contracts" && record.contractSizeInBaseAsset === null) {
        throw new RegistryError("Active mapping " + record.mappingId + " lacks a contract size.");
      }
      const identity: VenueInstrumentIdentity = {
        venue: record.venue,
        productType: record.productType,
        venueInstrumentId: record.venueInstrumentId,
        canonicalInstrumentId: record.canonicalInstrumentId,
        baseAsset: record.baseAsset,
        quoteAsset: record.quoteAsset,
        settlementAsset: record.settlementAsset,
        sourceQuantityUnit: record.sourceQuantityUnit,
        contractSizeInBaseAsset: record.contractSizeInBaseAsset === null ? null : asNonNegativeDecimalString(record.contractSizeInBaseAsset),
        mappingVersion: record.mappingVersion
      };
      return {
        mappingId: record.mappingId,
        identity,
        streamKind: streamKindFor(record.venue, record.productType),
        checkpoint: row.last_finalized_window_end === null
          ? null
          : {
              finalizedThroughMs: row.last_finalized_window_end.getTime(),
              lastSourceEventId: row.last_source_event_id,
              lastEventTimeMs: row.last_event_time?.getTime() ?? null
            }
      };
    });
  }
}
