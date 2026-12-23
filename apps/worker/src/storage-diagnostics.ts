import type { Database } from "@vie-mavi/persistence";

/**
 * Build 23 storage diagnostics and capacity model.
 *
 * Two layers:
 *  - `collectStorageReport(db)` reads the live database (read-only). It uses vie.storage_diagnostics()
 *    when migration 050 is applied and falls back to catalogue queries otherwise, so it also runs
 *    against a production database still at migration 039.
 *  - `projectStorage(...)` is a deterministic model: per-component row rates, bytes per row and
 *    retention give the logical size on any future day. It is fed with measured numbers, never
 *    with guesses; the measurement that produced each input is recorded beside it.
 *
 * Logical size is not the quota figure until tables are rewritten: PostgreSQL reuses space freed
 * by DELETE inside the same table, but the database files only shrink after VACUUM FULL (or
 * pg_repack). `physicalAfterDeletes` reports that difference explicitly.
 */

/** Supabase Free: "500 MB". Decimal megabytes are assumed because that is the stricter reading. */
export const FREE_PLAN_QUOTA_BYTES = 500_000_000;
export const MB = 1024 * 1024;

export interface StorageComponent {
  readonly name: string;
  /** Rows now (measured). */
  readonly currentRows: number;
  /** Bytes per row including its share of indexes and TOAST (measured: total relation bytes / rows). */
  readonly bytesPerRow: number;
  /** New rows per day (measured over complete days). */
  readonly rowsPerDay: number;
  /** Rows older than this many days are removed; null = never removed (unbounded). */
  readonly retentionDays: number | null;
}

export interface StorageScenario {
  readonly id: string;
  readonly description: string;
  /** Per-component overrides: retention days, a stopped writer (rowsPerDay 0), or rows removed at once. */
  readonly overrides: Readonly<Record<string, Partial<Pick<StorageComponent, "retentionDays" | "rowsPerDay">> & { readonly removeAllNow?: boolean; readonly bytesPerRowFactor?: number }>>;
  /** Bytes removed by dropping objects (e.g. a redundant index), counted once. */
  readonly droppedBytes?: number;
}

export interface StorageModel {
  readonly measuredAt: string;
  readonly source: string;
  readonly databaseBytes: number;
  readonly quotaBytes: number;
  readonly components: readonly StorageComponent[];
}

export interface ComponentProjection { readonly name: string; readonly rows: number; readonly bytes: number; readonly bounded: boolean }
export interface ScenarioProjection {
  readonly scenario: string;
  readonly description: string;
  readonly day: number;
  readonly logicalBytes: number;
  readonly steadyStateBytes: number | null;
  readonly unboundedComponents: readonly string[];
  readonly components: readonly ComponentProjection[];
  readonly daysToQuota: number | null;
  readonly status: CapacityStatus;
}

export type CapacityStatus = "ok" | "warning" | "critical" | "over_quota" | "insufficient_samples";

/** Same rule as vie.storage_forecast (050): over quota → over_quota; < 7 days → critical; ≥ 80 % or < 30 days → warning. */
export function capacityStatus(bytes: number, quotaBytes: number, bytesPerDay: number | null, warnRatio = 0.8): { status: CapacityStatus; daysToQuota: number | null } {
  if (!(quotaBytes > 0) || !(bytes >= 0)) throw new Error("quota and size must be positive");
  if (bytes >= quotaBytes) return { status: "over_quota", daysToQuota: 0 };
  if (bytesPerDay === null || !Number.isFinite(bytesPerDay)) return { status: "insufficient_samples", daysToQuota: null };
  const days = bytesPerDay <= 0 ? null : Math.round(((quotaBytes - bytes) / bytesPerDay) * 10) / 10;
  if (days !== null && days < 7) return { status: "critical", daysToQuota: days };
  if (bytes >= quotaBytes * warnRatio || (days !== null && days < 30)) return { status: "warning", daysToQuota: days };
  return { status: "ok", daysToQuota: days };
}

/** Least-squares bytes/day over (time, bytes) samples; null with fewer than two distinct times. */
export function growthRate(samples: ReadonlyArray<{ readonly at: string; readonly bytes: number }>): number | null {
  const pts = samples.map(s => ({ x: Date.parse(s.at) / 86_400_000, y: s.bytes })).filter(p => Number.isFinite(p.x) && Number.isFinite(p.y));
  if (pts.length < 2) return null;
  const mx = pts.reduce((a, p) => a + p.x, 0) / pts.length;
  const my = pts.reduce((a, p) => a + p.y, 0) / pts.length;
  const sxx = pts.reduce((a, p) => a + (p.x - mx) ** 2, 0);
  if (sxx === 0) return null;
  return pts.reduce((a, p) => a + (p.x - mx) * (p.y - my), 0) / sxx;
}

function rowsOnDay(c: StorageComponent, day: number): number {
  if (c.retentionDays === null) return c.currentRows + c.rowsPerDay * day;
  if (c.retentionDays === 0) return 0;
  // Rows present today age out uniformly across the retention window (an approximation: the
  // historical write rate was not constant), while new rows accumulate up to rowsPerDay × retention.
  const remainingOld = c.currentRows * Math.max(0, 1 - day / c.retentionDays);
  const fresh = c.rowsPerDay * Math.min(day, c.retentionDays);
  return remainingOld + fresh;
}

export function applyScenario(model: StorageModel, s: StorageScenario): StorageComponent[] {
  return model.components.map(c => {
    const o = s.overrides[c.name];
    if (o === undefined) return c;
    return {
      ...c,
      currentRows: o.removeAllNow === true ? 0 : c.currentRows,
      rowsPerDay: o.rowsPerDay ?? c.rowsPerDay,
      retentionDays: o.retentionDays === undefined ? c.retentionDays : o.retentionDays,
      bytesPerRow: c.bytesPerRow * (o.bytesPerRowFactor ?? 1),
    };
  });
}

/** Logical size on `day` (0 = after the scenario's one-off actions), plus the steady state when every component is bounded. */
export function projectStorage(model: StorageModel, s: StorageScenario, day: number): ScenarioProjection {
  if (!Number.isFinite(day) || day < 0) throw new Error("day must be ≥ 0");
  const comps = applyScenario(model, s);
  const measuredComponentBytes = model.components.reduce((a, c) => a + c.currentRows * c.bytesPerRow, 0);
  // Everything not modelled (catalogue, small tables, other schemas) is carried as a constant.
  const other = Math.max(0, model.databaseBytes - measuredComponentBytes) - (s.droppedBytes ?? 0);
  const projected = comps.map(c => {
    const rows = rowsOnDay(c, day);
    return { name: c.name, rows: Math.round(rows), bytes: Math.round(rows * c.bytesPerRow), bounded: c.retentionDays !== null || c.rowsPerDay === 0 };
  });
  const logical = Math.round(other + projected.reduce((a, p) => a + p.bytes, 0));
  const unbounded = comps.filter(c => c.retentionDays === null && c.rowsPerDay > 0).map(c => c.name);
  const steady = unbounded.length > 0 ? null
    : Math.round(other + comps.reduce((a, c) => a + (c.retentionDays === null ? c.currentRows : Math.max(c.rowsPerDay * c.retentionDays, 0)) * c.bytesPerRow, 0));
  const perDay = comps.reduce((a, c) => a + (c.retentionDays === null ? c.rowsPerDay * c.bytesPerRow : 0), 0);
  const cap = capacityStatus(logical, model.quotaBytes, unbounded.length === 0 ? (steady !== null && steady >= model.quotaBytes ? 1 : 0) : perDay);
  return { scenario: s.id, description: s.description, day, logicalBytes: logical, steadyStateBytes: steady, unboundedComponents: unbounded, components: projected,
    daysToQuota: cap.daysToQuota, status: steady !== null && steady >= model.quotaBytes ? "over_quota" : cap.status };
}

/**
 * Production measurement, 20 Dec 2026 06:10 UTC (read-only SQL against spatium-prod, migration 039).
 * Row rates are complete UTC days 11–19 Dec (mean), bytes per row are pg_total_relation_size / (live + dead) rows.
 */
export const PRODUCTION_MEASUREMENT_2026_12_20: StorageModel = {
  measuredAt: "2026-12-20T06:10:33Z",
  source: "spatium-prod read-only: pg_total_relation_size, pg_stat_user_tables, per-day counts",
  databaseBytes: 649_991_859,
  quotaBytes: FREE_PLAN_QUOTA_BYTES,
  components: [
    // 771,529 of 884,621 market_candles rows are 5m mirror copies (031 trigger); 236.7 MB incl. 84.7 MB of two indexes.
    { name: "market_candles.mirror_5m", currentRows: 771_529, bytesPerRow: 267.6, rowsPerDay: 39_249, retentionDays: null },
    { name: "market_candles.daily_1d", currentRows: 113_399, bytesPerRow: 267.6, rowsPerDay: 330, retentionDays: null },
    // 1,075,236 live + 160,957 dead rows, 171.4 MB; 19 Dec complete-day insert count; retention 15 days (scan_settings).
    { name: "scan_bars", currentRows: 1_236_193, bytesPerRow: 138.7, rowsPerDay: 39_249, retentionDays: 15 },
    // 260,470 rows, 154.8 MB; 26,581 rows/day (mean 11–19 Dec). No retention at migration 039.
    { name: "volume_baseline_observations", currentRows: 260_470, bytesPerRow: 594.4, rowsPerDay: 26_581, retentionDays: null },
    // 12,570 rows, 34.1 MB (mostly TOAST); ~950 rows/day; product retention sweep: finished messages 30 days.
    { name: "bot_messages", currentRows: 12_570, bytesPerRow: 2_709, rowsPerDay: 950, retentionDays: 30 },
    // 5,048 rows, 3.8 MB, append-only; ~430/day.
    { name: "volume_surge_events", currentRows: 5_048, bytesPerRow: 746.5, rowsPerDay: 430, retentionDays: null },
  ],
};

/** 84.7 MB of index on market_candles; 046 drops market_candles_baseline_5m_lookup (42.2 MB). */
export const LOOKUP_INDEX_BYTES_2026_12_20 = 42_213_376;

export const STORAGE_SCENARIOS: readonly StorageScenario[] = [
  { id: "status_quo_039", description: "Production today (migration 039): mirror copy and observations unbounded", overrides: {} },
  { id: "apply_045", description: "045 only: mirror rows kept 10 days, observations 14 days", overrides: {
    "market_candles.mirror_5m": { retentionDays: 10 }, "volume_baseline_observations": { retentionDays: 14 } } },
  { id: "apply_045_046", description: "045 + 046: mirror copy stopped (ages out in 10 days), lookup index dropped, observations 14 days",
    overrides: { "market_candles.mirror_5m": { rowsPerDay: 0, retentionDays: 10 }, "volume_baseline_observations": { retentionDays: 14 } },
    droppedBytes: LOOKUP_INDEX_BYTES_2026_12_20 },
  { id: "apply_045_046_050", description: "045 + 046 + 050 cleanup + VACUUM FULL market_candles: redundant mirror rows removed now, observations 14 days",
    overrides: { "market_candles.mirror_5m": { rowsPerDay: 0, removeAllNow: true, retentionDays: 0 }, "volume_baseline_observations": { retentionDays: 14 } },
    droppedBytes: LOOKUP_INDEX_BYTES_2026_12_20 },
  { id: "apply_045_046_050_obs7_bars9", description: "As above, plus observation retention 7 days (owner decision) and scan_bars retention 9 days (setting)",
    overrides: { "market_candles.mirror_5m": { rowsPerDay: 0, removeAllNow: true, retentionDays: 0 }, "volume_baseline_observations": { retentionDays: 7 },
      "scan_bars": { retentionDays: 9 } }, droppedBytes: LOOKUP_INDEX_BYTES_2026_12_20 },
];

/** Bytes that DELETE alone cannot return to the quota (space stays in the table files until a rewrite). */
export function physicalAfterDeletes(currentTableBytes: number, liveBytesAfter: number): { physicalBytes: number; reclaimableByRewrite: number } {
  return { physicalBytes: currentTableBytes, reclaimableByRewrite: Math.max(0, currentTableBytes - liveBytesAfter) };
}

export interface LiveStorageReport {
  readonly source: "vie.storage_diagnostics (050)" | "catalogue fallback";
  readonly databaseBytes: number;
  readonly quotaBytes: number;
  readonly capacity: { readonly status: CapacityStatus; readonly daysToQuota: number | null; readonly bytesPerDay: number | null };
  readonly relations: Readonly<Record<string, { totalBytes: number; heapBytes: number; indexBytes: number; toastBytes: number; liveRows: number; deadRows: number }>>;
  readonly mirrorTriggerPresent: boolean;
  readonly appliedMigration: string | null;
  readonly findings: readonly string[];
}

const RELATIONS_SQL = `SELECT n.nspname || '.' || c.relname AS rel, pg_total_relation_size(c.oid)::bigint AS total, pg_relation_size(c.oid)::bigint AS heap,
  pg_indexes_size(c.oid)::bigint AS idx, (CASE WHEN c.reltoastrelid = 0 THEN 0 ELSE pg_total_relation_size(c.reltoastrelid) END)::bigint AS toast,
  coalesce(s.n_live_tup, 0)::bigint AS live, coalesce(s.n_dead_tup, 0)::bigint AS dead
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
 WHERE n.nspname IN ('vie', 'vie_app', 'vie_pub') AND c.relkind = 'r' AND pg_total_relation_size(c.oid) >= 1048576`;

/** Read-only. Works at any migration level; never writes (record_storage_sample is a separate, explicit call). */
export async function collectStorageReport(db: Database, quotaBytes = FREE_PLAN_QUOTA_BYTES): Promise<LiveStorageReport> {
  const meta = (await db.query<{ v: string | null; has050: boolean; trig: boolean; size: string }>(
    `SELECT (SELECT max(version) FROM vie.schema_migrations) AS v,
            to_regprocedure('vie.storage_forecast(bigint,integer,numeric,timestamptz)') IS NOT NULL AS has050,
            EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'scan_bars_mirror_baseline') AS trig,
            pg_database_size(current_database())::text AS size`)).rows[0]!;
  const rows = (await db.query<{ rel: string; total: string; heap: string; idx: string; toast: string; live: string; dead: string }>(RELATIONS_SQL)).rows;
  const relations: Record<string, { totalBytes: number; heapBytes: number; indexBytes: number; toastBytes: number; liveRows: number; deadRows: number }> = {};
  for (const r of rows) relations[r.rel] = { totalBytes: Number(r.total), heapBytes: Number(r.heap), indexBytes: Number(r.idx), toastBytes: Number(r.toast), liveRows: Number(r.live), deadRows: Number(r.dead) };
  const databaseBytes = Number(meta.size);
  let bytesPerDay: number | null = null;
  if (meta.has050) {
    const f = (await db.query<{ f: Record<string, unknown> }>("SELECT vie.storage_forecast($1::bigint, 7) AS f", [quotaBytes])).rows[0]!.f;
    bytesPerDay = typeof f["bytesPerDay"] === "number" ? f["bytesPerDay"] : f["bytesPerDay"] === null || f["bytesPerDay"] === undefined ? null : Number(f["bytesPerDay"]);
  }
  const capacity = { ...capacityStatus(databaseBytes, quotaBytes, bytesPerDay), bytesPerDay };
  const findings: string[] = [];
  if (capacity.status === "over_quota") findings.push("database_over_free_plan_quota: Supabase Free enters read-only mode above 500 MB database size");
  if (meta.trig) findings.push("mirror_trigger_present: scanner bars are still copied into market_candles (apply 046)");
  for (const [rel, r] of Object.entries(relations)) {
    if (r.deadRows > 0 && r.deadRows / Math.max(1, r.liveRows + r.deadRows) > 0.1 && r.totalBytes > 10 * MB) findings.push("dead_tuples_above_10pct:" + rel);
    if (r.toastBytes > r.heapBytes && r.totalBytes > 10 * MB) findings.push("toast_dominated:" + rel);
  }
  if (!meta.has050) findings.push("growth_samples_unavailable: migration 050 not applied; growth rate comes from the measured model only");
  return { source: meta.has050 ? "vie.storage_diagnostics (050)" : "catalogue fallback", databaseBytes, quotaBytes, capacity, relations,
    mirrorTriggerPresent: meta.trig, appliedMigration: meta.v, findings };
}

export interface CleanupStep { readonly order: number; readonly action: string; readonly sql: string | null; readonly lock: string; readonly reversible: string; readonly approval: string }

/** The ordered operator procedure (docs/runbooks/storage-growth-control.md mirrors it). */
export function cleanupProcedure(): readonly CleanupStep[] {
  return [
    { order: 1, action: "Take and verify an encrypted backup; record ops:storage output", sql: null, lock: "none (REPEATABLE READ snapshot)", reversible: "n/a", approval: "owner approval: backup run against production" },
    { order: 2, action: "Apply migrations 045 and 046 (in order)", sql: "npm run migrate", lock: "short ACCESS EXCLUSIVE on scan_bars / market_candles for trigger and index DDL", reversible: "046 down re-creates the trigger and index; 045 down restores strict append-only", approval: "owner approval: production migrations" },
    { order: 3, action: "Apply migration 050", sql: "npm run migrate", lock: "catalogue only", reversible: "050 down", approval: "owner approval: production migrations" },
    { order: 4, action: "Dry run the redundant-mirror cleanup", sql: "SELECT vie.retire_redundant_mirror_candles(50000, true);", lock: "none", reversible: "nothing changed", approval: "none (read + audit row)" },
    { order: 5, action: "Retire redundant mirror rows in batches until candidates = 0", sql: "SELECT vie.retire_redundant_mirror_candles(50000, false);  -- repeat", lock: "ROW EXCLUSIVE; each batch one short transaction", reversible: "vie.rematerialize_mirror_candles(series, since) within the scanner window", approval: "owner approval: production data deletion" },
    { order: 6, action: "Rewrite market_candles to return space to the quota", sql: "VACUUM (FULL, ANALYZE) vie.market_candles;", lock: "ACCESS EXCLUSIVE on market_candles for the rewrite (~113k rows; seconds to a minute); readers and the candle writer wait", reversible: "no (space only)", approval: "owner approval: VACUUM FULL in production" },
    { order: 7, action: "Post-cleanup integrity checks", sql: "SELECT vie.storage_diagnostics();  -- storedMirrorRowsDuplicatingScanBars = 0, read path counts unchanged", lock: "none", reversible: "n/a", approval: "none" },
  ];
}
