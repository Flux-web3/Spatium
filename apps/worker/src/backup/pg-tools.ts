import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";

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
    if (io.stdoutFile !== undefined) child.stdout.pipe(createWriteStream(io.stdoutFile, { mode: 0o600 }));
    else child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    if (io.stdinFile !== undefined) createReadStream(io.stdinFile).pipe(child.stdin);
    else child.stdin.end();
    child.on("error", error => reject(new PgToolError(tool + " could not start: " + error.message)));
    child.on("close", code => {
      const safe = (conn.password === "" ? stderr : stderr.split(conn.password).join("[REDACTED]")).slice(0, 2000);
      if (code === 0) resolve(stdout);
      else reject(new PgToolError(tool + " exited " + String(code) + ": " + safe));
    });
  });
}

export async function toolMajorVersion(cfg: PgToolsConfig, tool: "pg_dump" | "pg_restore", conn: PgConnection): Promise<number> {
  const out = await runTool(cfg, tool, ["--version"], conn);
  const m = /\(PostgreSQL\) (\d+)/u.exec(out);
  if (m === null) throw new PgToolError("Cannot read " + tool + " version.");
  return Number(m[1]);
}
