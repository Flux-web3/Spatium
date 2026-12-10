import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";

/**
 * PostgreSQL client tools (pg_dump / pg_restore / psql). Connection details
 * go through PG* environment variables, never argv (no password in process
 * listings). Mode "docker" runs the tools inside a named container — for
 * local development and CI only (refused in production).
 */
export interface PgToolsConfig {
  readonly mode: "local" | "docker";
  readonly container: string | null;
  readonly binDir: string | null;
}

export interface PgConnection {
  readonly host: string;
  readonly port: string;
  readonly user: string;
  readonly password: string;
  readonly database: string;
  readonly sslmode: string | null;
}

export function connectionFromUrl(url: string): PgConnection {
  const u = new URL(url);
  return { host: u.hostname, port: u.port === "" ? "5432" : u.port, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.replace(/^\//u, "")), sslmode: u.searchParams.get("sslmode") };
}

function pgEnv(c: PgConnection): Record<string, string> {
  const env: Record<string, string> = { PGHOST: c.host, PGPORT: c.port, PGUSER: c.user, PGPASSWORD: c.password, PGDATABASE: c.database };
  if (c.sslmode !== null) env["PGSSLMODE"] = c.sslmode;
  return env;
}

export class PgToolError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "PgToolError";
  }
}

function command(cfg: PgToolsConfig, tool: string, args: readonly string[], env: Record<string, string>): { cmd: string; argv: string[] } {
  if (cfg.mode === "docker") {
    if (cfg.container === null) throw new PgToolError("Docker mode needs a container name.");
    const passEnv = Object.keys(env).flatMap(k => ["-e", k]);
    return { cmd: "docker", argv: ["exec", "-i", ...passEnv, cfg.container, tool, ...args] };
  }
  return { cmd: cfg.binDir === null ? tool : cfg.binDir.replace(/\/$/u, "") + "/" + tool, argv: [...args] };
}

/** Run a tool; optional file for stdout or stdin. Errors carry stderr with the password removed. */
export async function runTool(cfg: PgToolsConfig, tool: "pg_dump" | "pg_restore" | "psql", args: readonly string[], conn: PgConnection,
  io: { stdoutFile?: string; stdinFile?: string } = {}): Promise<string> {
  const env = pgEnv(conn);
  const { cmd, argv } = command(cfg, tool, args, env);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let stdinError: Error | null = null;
    let stdoutError: Error | null = null;
    const redact = (value: string): string => conn.password === "" ? value : value.split(conn.password).join("[REDACTED]");
    const asError = (value: unknown): Error => value instanceof Error ? value : new Error(String(value));

    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });

    // Await the destination file's finish event; child close alone does not prove
    // that the pg_dump output stream has flushed to disk.
    const stdoutTask: Promise<void> = io.stdoutFile !== undefined
      ? pipeline(child.stdout, createWriteStream(io.stdoutFile, { mode: 0o600 })).catch(error => {
          stdoutError = asError(error);
          if (!child.killed) child.kill();
        })
      : new Promise<void>(done => {
          child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
          child.stdout.once("end", done);
          child.stdout.once("error", error => { stdoutError = asError(error); done(); });
        });

    // A PostgreSQL client can close stdin early (for example, when rejecting a
    // truncated archive). Catch EPIPE and report the tool's stderr instead of
    // allowing an unhandled stream error to crash the worker and strand its lease.
    const stdinTask: Promise<void> = io.stdinFile !== undefined
      ? pipeline(createReadStream(io.stdinFile), child.stdin).catch(error => {
          stdinError = asError(error);
          const streamCode = (stdinError as Error & { code?: string }).code;
          // pg_restore may finish reading the archive TOC and close stdin before
          // the producer finishes writing the remaining archive bytes. Do not
          // kill it on EPIPE; its exit status below determines whether the
          // requested restore/list operation itself succeeded.
          const expectedPgRestoreClose = tool === "pg_restore" && streamCode === "EPIPE";
          if (!child.killed && !expectedPgRestoreClose) child.kill();
        })
      : Promise.resolve();
    if (io.stdinFile === undefined) child.stdin.end();

    const closed = new Promise<number>((resolveClose, rejectClose) => {
      child.once("error", rejectClose);
      child.once("close", code => resolveClose(code ?? -1));
    });

    void closed.then(async code => {
      await Promise.all([stdoutTask, stdinTask]);
      const safeStderr = redact(stderr).slice(0, 2000);
      const streamDetails = [stdinError, stdoutError].filter((value): value is Error => value !== null)
        .map(value => redact(value.message)).join("; ");
      if (code !== 0) {
        const details = [safeStderr, streamDetails].filter(Boolean).join("; ");
        reject(new PgToolError(tool + " exited " + String(code) + (details === "" ? "" : ": " + details)));
        return;
      }
      if (stdoutError !== null) {
        reject(new PgToolError(tool + " stdout stream failed: " + redact(stdoutError.message)));
        return;
      }
      if (stdinError !== null) {
        const streamCode = (stdinError as Error & { code?: string }).code;
        const expectedPgRestoreClose = tool === "pg_restore" && streamCode === "EPIPE";
        if (!expectedPgRestoreClose) {
          reject(new PgToolError(tool + " stdin stream failed: " + redact(stdinError.message)));
          return;
        }
      }
      resolve(stdout);
    }).catch(error => {
      const message = error instanceof Error ? error.message : String(error);
      reject(new PgToolError(tool + " could not start: " + redact(message)));
    });
  });
}

export async function toolMajorVersion(cfg: PgToolsConfig, tool: "pg_dump" | "pg_restore", conn: PgConnection): Promise<number> {
  const out = await runTool(cfg, tool, ["--version"], conn);
  const m = /\(PostgreSQL\) (\d+)/u.exec(out);
  if (m === null) throw new PgToolError("Cannot read " + tool + " version.");
  return Number(m[1]);
}
