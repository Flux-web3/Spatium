import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import type { Database } from "@vie-mavi/persistence";
import type { RuntimeConfig } from "./config.js";
import type { Log } from "./workers.js";

/** A run longer than this is stopped; the next due check starts it again (the engine is idempotent). */
export const ENGINE_TIMEOUT_MS = 20 * 60_000;
/** After a failed run, wait this long before retrying the same daily candles. */
export const ENGINE_RETRY_AFTER_MS = 60 * 60_000;
/** A run still marked running after this long was cut off (restart or sleep); the engine closes it at its next start. */
export const ENGINE_STALE_RUN_MS = 30 * 60_000;

/** Parse the final structured result from an S05 or VIE-001 child process. */
export function parseEngineChildResult(tail: string): unknown {
  const accepted = new Set(["engine_result", "engine_crashed", "baseline_engine_result", "baseline_engine_crashed"]);
  for (const line of tail.split("\\n").reverse()) {
    try {
      const parsed = JSON.parse(line) as { event?: unknown };
      if (typeof parsed.event === "string" && accepted.has(parsed.event)) return parsed;
    } catch { /* ignore non-JSON diagnostic lines */ }
  }
  return null;
}

export interface EngineStatus {
  readonly due: boolean;
  readonly lastRunStatus: string | null;
  readonly lastRunStartedAtMs: number | null;
  readonly lastRunFinishedAtMs: number | null;
}

/** Pure decision: start a run now? */
export function shouldStartEngine(s: EngineStatus, nowMs: number, childRunning: boolean): { readonly start: boolean; readonly reason: string } {
  if (childRunning) return { start: false, reason: "running_here" };
  if (!s.due) return { start: false, reason: "not_due" };
  if (s.lastRunStatus === "running" && s.lastRunStartedAtMs !== null && nowMs - s.lastRunStartedAtMs < ENGINE_STALE_RUN_MS) return { start: false, reason: "running_elsewhere" };
  if (s.lastRunStatus === "failed" && s.lastRunFinishedAtMs !== null && nowMs - s.lastRunFinishedAtMs < ENGINE_RETRY_AFTER_MS) return { start: false, reason: "retry_backoff" };
  return { start: true, reason: "due" };
}

/**
 * The child's environment: only what the engine needs. The product role's credentials, the bot token and every
 * other secret of the web service stay out of it.
 */
export function engineEnv(config: RuntimeConfig, parent: NodeJS.ProcessEnv): Record<string, string> {
  if (config.engine === null) throw new Error("engine not configured");
  const env: Record<string, string> = {
    DATABASE_URL: config.engine.databaseUrl,
    VIE_DATABASE_SSL_MODE: config.sslMode,
    VIE_MODE: "safe",
    VIE_ENVIRONMENT: config.product.environment,
    VIE_DB_MAX_CONNECTIONS: "3",
    NODE_ENV: "production"
  };
  for (const k of ["PATH", "VIE_DATABASE_SSL_ROOT_CERT_PATH", "VIE_LOG_LEVEL", "VIE_S05_CONFIG_PATH", "VIE_COST_FEE_BPS", "VIE_COST_HALF_SPREAD_BPS", "VIE_COST_SLIPPAGE_BPS", "VIE_COST_LABEL", "VIE_FILL_LATENCY_MS", "VIE_BENCHMARK_POLICY_ID", "TZ"]) {
    const v = parent[k];
    if (v !== undefined && v !== "") env[k] = v;
  }
  return env;
}

/** Checks vie_app.v_engine_status and starts one engine child process when work is due. */
export class EngineRunner {
  private child: ChildProcess | null = null;
  private exited: Promise<void> | null = null;
  private baselineChild: ChildProcess | null = null;
  private baselineExited: Promise<void> | null = null;

  public constructor(private readonly config: RuntimeConfig, private readonly db: Database, private readonly log: Log, private readonly now: () => number = Date.now) {}

  public get running(): boolean { return this.child !== null; }

  public async status(): Promise<EngineStatus | null> {
    const r = (await this.db.query<{ due: boolean; last_run_status: string | null; last_run_started_at: Date | null; last_run_finished_at: Date | null }>(
      "SELECT due, last_run_status, last_run_started_at, last_run_finished_at FROM vie_app.v_engine_status")).rows[0];
    if (r === undefined) return null;
    return { due: r.due, lastRunStatus: r.last_run_status, lastRunStartedAtMs: r.last_run_started_at?.getTime() ?? null, lastRunFinishedAtMs: r.last_run_finished_at?.getTime() ?? null };
  }

  public async tick(): Promise<{ readonly started: boolean; readonly reason: string }> {
    if (this.config.engine === null) return { started: false, reason: "not_configured" };
    const s = await this.status();
    if (s === null) return { started: false, reason: "no_status" };
    const d = shouldStartEngine(s, this.now(), this.running);
    if (!d.start) return { started: false, reason: d.reason };
    if (!existsSync(this.config.engine.script)) { this.log("engine_missing", { script: this.config.engine.script }); return { started: false, reason: "script_missing" }; }
    this.start();
    return { started: true, reason: d.reason };
  }

  /** Run the independent VIE-001 V2 baseline pass; unlike S05, it is due every 5m candle. */
  public async baselineTick(): Promise<{ readonly started: boolean; readonly reason: string }> {
    if (this.config.engine === null) return { started: false, reason: "not_configured" };
    if (this.baselineChild !== null) return { started: false, reason: "running_here" };
    const configured = this.config.engine.script.replace(/engine\.js$/u, "baseline-engine.js");
    const script = configured.endsWith("baseline-engine.js") ? configured : "apps/worker/dist/baseline-engine.js";
    if (!existsSync(script)) {
      this.log("baseline_engine_missing", { script });
      return { started: false, reason: "script_missing" };
    }
    this.startBaseline(script);
    return { started: true, reason: "scheduled" };
  }

  private startBaseline(script: string): void {
    const startedAt = this.now();
    const child = spawn(process.execPath, ["--max-old-space-size=256", script], { env: engineEnv(this.config, process.env), stdio: ["ignore", "pipe", "pipe"] });
    this.baselineChild = child;
    this.log("baseline_engine_started", { pid: child.pid ?? null, script });
    let tail = "";
    const keep = (b: Buffer): void => { tail = (tail + b.toString("utf8")).slice(-4000); };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    const timer = setTimeout(() => { this.log("baseline_engine_timeout", { afterMs: 4 * 60_000 }); child.kill("SIGTERM"); }, 4 * 60_000);
    this.baselineExited = new Promise<void>(resolve => {
      child.on("exit", (code, signal) => {
        clearTimeout(timer);
        this.baselineChild = null;
        const result = parseEngineChildResult(tail);
        this.log("baseline_engine_exited", { code, signal, durationMs: this.now() - startedAt, result });
        resolve();
      });
      child.on("error", e => { clearTimeout(timer); this.baselineChild = null; this.log("baseline_engine_spawn_error", { error: e.message.slice(0, 200) }); resolve(); });
    });
  }

  private start(): void {
    const startedAt = this.now();
    const child = spawn(process.execPath, ["--max-old-space-size=256", this.config.engine!.script], { env: engineEnv(this.config, process.env), stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    this.log("engine_started", { pid: child.pid ?? null });
    let tail = "";
    const keep = (b: Buffer): void => { tail = (tail + b.toString("utf8")).slice(-4000); };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    const timer = setTimeout(() => { this.log("engine_timeout", { afterMs: ENGINE_TIMEOUT_MS }); child.kill("SIGTERM"); }, ENGINE_TIMEOUT_MS);
    this.exited = new Promise<void>(resolve => {
      child.on("exit", (code, signal) => {
        clearTimeout(timer);
        this.child = null;
        const result = parseEngineChildResult(tail);
        this.log("engine_exited", { code, signal, durationMs: this.now() - startedAt, result });
        resolve();
      });
      child.on("error", e => { clearTimeout(timer); this.child = null; this.log("engine_spawn_error", { error: e.message.slice(0, 200) }); resolve(); });
    });
  }

  public async stop(): Promise<void> {
    if (this.child !== null) this.child.kill("SIGTERM");
    if (this.baselineChild !== null) this.baselineChild.kill("SIGTERM");
    await Promise.all([this.exited, this.baselineExited]);
  }
}
