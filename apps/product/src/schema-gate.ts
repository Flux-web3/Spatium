import path from "node:path";
import { fileURLToPath } from "node:url";
import { Database, DatabaseUnavailableError, PRODUCT_LEDGER_VIEW, loadMigrationFiles, validateSchema, type MigrationFile, type SchemaValidation } from "@vie-mavi/persistence";
import type { Log } from "./workers.js";

/**
 * Product startup schema gate.
 *
 * The product service does not accept application traffic or start its background loops until the database's
 * migration ledger matches the migrations shipped in this image exactly. That is the worker's startup rule
 * (packages/persistence evaluateLedger): every migration applied, none unknown, every checksum equal to the
 * file's. The ledger is read through vie_app.v_schema_migrations (migration 051), because the product role
 * cannot use schema vie.
 *
 * It fails closed. If the database is unreachable, the ledger cannot be read, validation errors or exceeds its
 * timeout, or the schema is incompatible, the service is not ready: the Render health path returns 503 and every
 * other route returns 503. The gate keeps checking, so it becomes ready once an operator fixes the cause, and it
 * re-checks while ready. It never runs migrations.
 *
 * Logs carry reason codes and allow-listed problem codes only. Raw driver or PostgreSQL error text, connection
 * details and SQL parameters are never logged.
 */

export type GateStatus = "checking" | "ready" | "refused";
export type GateReason =
  | "schema_incompatible"
  | "ledger_view_missing"
  | "ledger_permission_denied"
  | "database_unreachable"
  | "validation_query_failed"
  | "validation_timeout"
  | "migration_files_unreadable";

export interface GateState {
  readonly status: GateStatus;
  readonly reason: GateReason | null;
  readonly problems: readonly string[];
  readonly attempts: number;
  readonly checkedAt: number | null;
}

export interface SchemaGateOptions {
  readonly validate: () => Promise<SchemaValidation>;
  readonly log: Log;
  /** One validation's time limit; exceeding it refuses readiness. */
  readonly timeoutMs?: number;
  /** Interval between checks while not ready (startup, outage, incompatible schema). */
  readonly retryMs?: number;
  /** Interval between re-checks while ready. */
  readonly recheckMs?: number;
  /**
   * While ready, how many consecutive availability failures (database unreachable, validation timeout) are
   * tolerated before the gate closes. A schema, permission or query failure always closes it at once, and
   * the first check after start is never tolerated (fail closed).
   */
  readonly transientFailuresTolerated?: number;
  readonly now?: () => number;
}

export const SCHEMA_GATE_DEFAULTS = { timeoutMs: 10_000, retryMs: 15_000, recheckMs: 60_000, transientFailuresTolerated: 2 } as const;

const PROBLEM = /^(?:pending_migration|unknown_applied_migration|checksum_mismatch|checksum_not_recorded):\d{3}_[a-z0-9_]{1,80}$|^(?:schema_not_initialised|ledger_view_missing:051_product_schema_status|migration_files_unreadable)$/u;
const MAX_PROBLEMS = 20;

class GateTimeout extends Error {}

/** Problem codes from the ledger are logged only if they match the known shapes; anything else is withheld. */
export function safeProblems(problems: readonly string[]): string[] {
  const out = problems.slice(0, MAX_PROBLEMS).map(p => (PROBLEM.test(p) ? p : (p.split(":")[0] ?? "problem").replace(/[^a-z_]/gu, "").slice(0, 40) + ":<withheld>"));
  if (problems.length > MAX_PROBLEMS) out.push("more:" + String(problems.length - MAX_PROBLEMS));
  return out;
}

/** Classify a thrown error by code only (never by its message), so nothing sensitive reaches the log. */
export function classifyError(e: unknown): { reason: GateReason; sqlstate?: string } {
  if (e instanceof GateTimeout) return { reason: "validation_timeout" };
  if (e instanceof DatabaseUnavailableError) return { reason: "database_unreachable" };
  const code = typeof (e as { code?: unknown } | null)?.code === "string" ? (e as { code: string }).code : "";
  const sqlstate = /^[0-9A-Z]{5}$/u.test(code) ? code : undefined;
  if (/^(ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE)$/u.test(code)) return { reason: "database_unreachable" };
  if (sqlstate !== undefined) {
    if (sqlstate.startsWith("08") || sqlstate.startsWith("28") || sqlstate.startsWith("53") || /^57P0[1-3]$/u.test(sqlstate)) return { reason: "database_unreachable", sqlstate };
    if (sqlstate === "42501") return { reason: "ledger_permission_denied", sqlstate };
    if (sqlstate === "42P01") return { reason: "ledger_view_missing", sqlstate };
    if (sqlstate === "57014" || sqlstate === "55P03") return { reason: "validation_timeout", sqlstate };
    return { reason: "validation_query_failed", sqlstate };
  }
  if (e instanceof Error && /connection terminated|timeout exceeded when trying to connect|connect ECONNREFUSED/iu.test(e.message)) return { reason: "database_unreachable" };
  return { reason: "validation_query_failed" };
}

export class SchemaGate {
  private current: GateState = { status: "checking", reason: null, problems: [], attempts: 0, checkedAt: null };
  private readonly waiters: Array<(ready: boolean) => void> = [];
  private readonly timeoutMs: number;
  private readonly retryMs: number;
  private readonly recheckMs: number;
  private readonly tolerated: number;
  private readonly now: () => number;
  private inFlight: Promise<SchemaValidation> | null = null;
  private transientFailures = 0;

  public constructor(private readonly options: SchemaGateOptions) {
    this.timeoutMs = options.timeoutMs ?? SCHEMA_GATE_DEFAULTS.timeoutMs;
    this.retryMs = options.retryMs ?? SCHEMA_GATE_DEFAULTS.retryMs;
    this.recheckMs = options.recheckMs ?? SCHEMA_GATE_DEFAULTS.recheckMs;
    this.tolerated = options.transientFailuresTolerated ?? SCHEMA_GATE_DEFAULTS.transientFailuresTolerated;
    this.now = options.now ?? Date.now;
  }

  public ready(): boolean { return this.current.status === "ready"; }
  public state(): GateState { return this.current; }

  /** Run one validation and update the state. Never throws. */
  public async checkOnce(): Promise<GateState> {
    const attempts = this.current.attempts + 1;
    let next: GateState;
    let sqlstate: string | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      // Single flight: never start a second validation while an earlier one is still running (it would queue
      // behind the same lock and take another pooled connection from application traffic).
      const pending = this.inFlight ?? (this.inFlight = this.options.validate().finally(() => { this.inFlight = null; }));
      const result = await Promise.race([
        pending,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new GateTimeout()), this.timeoutMs); })
      ]);
      next = result.status === "ok"
        ? { status: "ready", reason: null, problems: [], attempts, checkedAt: this.now() }
        : { status: "refused", reason: result.problems.includes("migration_files_unreadable") ? "migration_files_unreadable"
              : result.problems.some(p => p.startsWith("ledger_view_missing")) ? "ledger_view_missing" : "schema_incompatible",
            problems: safeProblems(result.problems), attempts, checkedAt: this.now() };
    } catch (e) {
      const c = classifyError(e);
      sqlstate = c.sqlstate;
      next = { status: "refused", reason: c.reason, problems: [], attempts, checkedAt: this.now() };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (next.status === "refused" && this.current.status === "ready" && (next.reason === "database_unreachable" || next.reason === "validation_timeout")
        && this.transientFailures < this.tolerated) {
      this.transientFailures += 1;
      this.options.log("schema_gate_recheck_failed", { reason: next.reason, ...(sqlstate === undefined ? {} : { sqlstate }), consecutive: this.transientFailures,
        tolerated: this.tolerated, action: OPERATOR_ACTION[next.reason] });
      this.current = { ...this.current, attempts, checkedAt: this.now() };
      return this.current;
    }
    this.transientFailures = 0;
    const changed = next.status !== this.current.status || next.reason !== this.current.reason || next.problems.join(",") !== this.current.problems.join(",");
    this.current = next;
    if (changed) {
      if (next.status === "ready") this.options.log("schema_gate_ready", { attempts, ledger: PRODUCT_LEDGER_VIEW });
      else this.options.log("schema_gate_refused", { reason: next.reason, problems: next.problems, attempts, retryMs: this.retryMs, ...(sqlstate === undefined ? {} : { sqlstate }),
        action: OPERATOR_ACTION[next.reason ?? "validation_query_failed"] });
    }
    if (next.status === "ready") for (const w of this.waiters.splice(0)) w(true);
    return next;
  }

  /** Check now, then keep checking until aborted: every retryMs while not ready, every recheckMs while ready. */
  public run(signal: AbortSignal): Promise<void> {
    signal.addEventListener("abort", () => { for (const w of this.waiters.splice(0)) w(false); }, { once: true });
    return (async () => {
      while (!signal.aborted) {
        await this.checkOnce();
        await new Promise<void>(resolve => {
          const t = setTimeout(resolve, this.ready() ? this.recheckMs : this.retryMs);
          signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
        });
      }
    })();
  }

  /** Resolves true the first time the gate is ready, or false if aborted first. */
  public whenReady(signal: AbortSignal): Promise<boolean> {
    if (this.ready()) return Promise.resolve(true);
    if (signal.aborted) return Promise.resolve(false);
    return new Promise(resolve => this.waiters.push(resolve));
  }
}

const OPERATOR_ACTION: Record<GateReason, string> = {
  schema_incompatible: "apply the pending migrations with the approved runbook, or reconcile drift, then the gate re-checks; never deploy ahead of migrations",
  ledger_view_missing: "apply migrations through 051_product_schema_status before deploying this release",
  ledger_permission_denied: "the runtime role cannot read vie_app.v_schema_migrations; re-run 051 grants (vie_product_app)",
  database_unreachable: "check database availability and the runtime connection settings",
  validation_query_failed: "inspect the database log for the ledger query; the gate keeps retrying",
  validation_timeout: "database too slow to answer the ledger query; check load and locks",
  migration_files_unreadable: "the image is missing db/migrations; rebuild the image"
};

/** db/migrations as shipped in the image (/app/db/migrations), or VIE_MIGRATIONS_DIR. */
export function productMigrationsDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.VIE_MIGRATIONS_DIR;
  if (dir !== undefined && dir !== "") return dir;
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../db/migrations");
}

/** The product validator: the image's migration files against the ledger view, with the shared rules. */
export function productSchemaValidator(db: Database, directory: string, statementTimeoutMs?: number): () => Promise<SchemaValidation> {
  let files: readonly MigrationFile[] | null = null;
  return async () => {
    if (files === null) {
      try { files = await loadMigrationFiles(directory); } catch { files = null; }
    }
    if (files === null || files.length === 0) return { status: "invalid", problems: ["migration_files_unreadable"] };
    return validateSchema(db, files, { ledger: PRODUCT_LEDGER_VIEW, ...(statementTimeoutMs === undefined ? {} : { statementTimeoutMs }) });
  };
}
