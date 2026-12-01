import { createHash } from "node:crypto";
import type { Queryable } from "@vie-mavi/persistence";

/**
 * Read-only access to the sanitized publication. Every query targets the
 * vie_pub views (or the token-check function) only, with parameterised SQL
 * and bounded LIMITs. Intended to run under the vie_publication_reader role,
 * which cannot read schema vie or write anything.
 */
export const MAX_PAGE_SIZE = 100;

export interface SignalFilters {
  readonly strategy?: string;
  readonly venue?: string;
  readonly symbol?: string;
  readonly product?: string;
  readonly timeframe?: string;
  readonly outcome?: string;
}

export interface Cursor {
  readonly at: string;
  readonly id: string;
}

export interface PublicationReader {
  verifyToken(token: string): Promise<boolean>;
  status(): Promise<Record<string, unknown> | null>;
  methodology(): Promise<Record<string, unknown> | null>;
  listReports(kind: string, limit: number, cursor: Cursor | null): Promise<readonly Record<string, unknown>[]>;
  report(kind: string, label: string): Promise<Record<string, unknown> | null>;
  latestReports(): Promise<readonly Record<string, unknown>[]>;
  listSignals(filters: SignalFilters, limit: number, cursor: Cursor | null): Promise<readonly Record<string, unknown>[]>;
  signal(publicId: string): Promise<Record<string, unknown> | null>;
  dataQuality(): Promise<Record<string, unknown>>;
}

export function tokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export class PostgresPublicationReader implements PublicationReader {
  public constructor(private readonly db: Queryable) {}

  public async verifyToken(token: string): Promise<boolean> {
    const row = (await this.db.query<{ valid: boolean }>("SELECT vie_pub.viewer_token_valid($1) AS valid", [tokenHash(token)])).rows[0];
    return row?.valid === true;
  }

  public async status(): Promise<Record<string, unknown> | null> {
    const row = (await this.db.query<{ mode: string; as_of: Date; published_at: Date; signal_count: string; snapshot_count: string }>(
      "SELECT mode, as_of, published_at, signal_count::text, snapshot_count::text FROM vie_pub.v_status"
    )).rows[0];
    if (row === undefined) return null;
    return { mode: row.mode, asOf: row.as_of.toISOString(), publishedAt: row.published_at.toISOString(), signalCount: Number(row.signal_count), snapshotCount: Number(row.snapshot_count) };
  }

  public async methodology(): Promise<Record<string, unknown> | null> {
    const row = (await this.db.query<{ document: Record<string, unknown> }>("SELECT document FROM vie_pub.v_methodology")).rows[0];
    return row?.document ?? null;
  }

  public async listReports(kind: string, limit: number, cursor: Cursor | null): Promise<readonly Record<string, unknown>[]> {
    const rows = (await this.db.query<{ record: Record<string, unknown> }>(
      `SELECT record FROM vie_pub.v_snapshots
        WHERE period_kind = $1 AND ($2::timestamptz IS NULL OR (period_start, snapshot_public_id) < ($2::timestamptz, $3::text))
        ORDER BY period_start DESC, snapshot_public_id DESC LIMIT $4`,
      [kind, cursor?.at ?? null, cursor?.id ?? null, Math.min(limit, MAX_PAGE_SIZE)]
    )).rows;
    return rows.map(r => r.record);
  }

  public async report(kind: string, label: string): Promise<Record<string, unknown> | null> {
    const row = (await this.db.query<{ record: Record<string, unknown> }>(
      "SELECT record FROM vie_pub.v_snapshots WHERE period_kind = $1 AND period_label = $2 LIMIT 1", [kind, label]
    )).rows[0];
    return row?.record ?? null;
  }

  public async latestReports(): Promise<readonly Record<string, unknown>[]> {
    const rows = (await this.db.query<{ record: Record<string, unknown> }>(
      `SELECT DISTINCT ON (period_kind) record FROM vie_pub.v_snapshots ORDER BY period_kind, period_start DESC, snapshot_public_id DESC`
    )).rows;
    return rows.map(r => r.record);
  }

  public async listSignals(filters: SignalFilters, limit: number, cursor: Cursor | null): Promise<readonly Record<string, unknown>[]> {
    const rows = (await this.db.query<{ record: Record<string, unknown> }>(
      `SELECT record FROM vie_pub.v_signals
        WHERE ($1::text IS NULL OR strategy_id = $1) AND ($2::text IS NULL OR venue = $2) AND ($3::text IS NULL OR symbol = $3)
          AND ($4::text IS NULL OR product_type = $4) AND ($5::text IS NULL OR timeframe = $5) AND ($6::text IS NULL OR outcome = $6)
          AND ($7::timestamptz IS NULL OR (issued_at, public_id) < ($7::timestamptz, $8::text))
        ORDER BY issued_at DESC, public_id DESC LIMIT $9`,
      [filters.strategy ?? null, filters.venue ?? null, filters.symbol ?? null, filters.product ?? null, filters.timeframe ?? null,
        filters.outcome ?? null, cursor?.at ?? null, cursor?.id ?? null, Math.min(limit, MAX_PAGE_SIZE)]
    )).rows;
    return rows.map(r => r.record);
  }

  public async signal(publicId: string): Promise<Record<string, unknown> | null> {
    const row = (await this.db.query<{ record: Record<string, unknown> }>("SELECT record FROM vie_pub.v_signals WHERE public_id = $1", [publicId])).rows[0];
    return row?.record ?? null;
  }

  public async dataQuality(): Promise<Record<string, unknown>> {
    const counts = (await this.db.query<{ key: string; value: string; n: string }>(
      `SELECT 'netCompleteness' AS key, record->>'netCompleteness' AS value, count(*)::text AS n FROM vie_pub.v_signals GROUP BY 2
       UNION ALL SELECT 'fundingStatus', record->>'fundingStatus', count(*)::text FROM vie_pub.v_signals GROUP BY 2
       UNION ALL SELECT 'dataClass', data_class, count(*)::text FROM vie_pub.v_signals GROUP BY 2
       UNION ALL SELECT 'outcome', outcome, count(*)::text FROM vie_pub.v_signals GROUP BY 2
       UNION ALL SELECT 'flag', f.flag, count(*)::text FROM vie_pub.v_signals s, jsonb_array_elements_text(s.record->'flags') AS f(flag) GROUP BY 2
       ORDER BY 1, 2`
    )).rows;
    const grouped: Record<string, Record<string, number>> = {};
    for (const row of counts) {
      grouped[row.key] = grouped[row.key] ?? {};
      grouped[row.key]![row.value ?? "null"] = Number(row.n);
    }
    const limitations = (await this.db.query<{ limitation: string; n: string }>(
      `SELECT l.limitation, count(*)::text AS n FROM vie_pub.v_snapshots s, jsonb_array_elements_text(s.record->'limitations') AS l(limitation)
        GROUP BY 1 ORDER BY 1`
    )).rows;
    return { signals: grouped, reportLimitations: Object.fromEntries(limitations.map(l => [l.limitation, Number(l.n)])) };
  }
}
