// The one database connection of the release scripts (C1, stage preflight). A local database, or the production
// project over the session pooler with verified TLS; anything else is refused before connecting.
import { readFileSync } from "node:fs";
import { Database, PRODUCTION_PROJECT_REF, describeReleaseTarget, redactConnectionSecrets } from "../../../packages/persistence/dist/index.js";

export function connectionProblems(url, env) {
  if (!url) return ["DATABASE_URL is not set"];
  let target;
  try { target = describeReleaseTarget(url); } catch { return ["DATABASE_URL is not a valid URL"]; }
  if (target.kind === "local") return [];
  if (target.kind !== "supabase" || target.projectRef !== PRODUCTION_PROJECT_REF) return ["DATABASE_URL is neither a local database nor Supabase project " + PRODUCTION_PROJECT_REF];
  const out = [];
  if (target.port !== "5432") out.push("port " + target.port + " is a transaction pooler; use the session pooler on port 5432");
  if (env.VIE_DATABASE_SSL_MODE !== "verify-full" || !env.VIE_DATABASE_SSL_ROOT_CERT_PATH) out.push("production needs VIE_DATABASE_SSL_MODE=verify-full and VIE_DATABASE_SSL_ROOT_CERT_PATH");
  return out;
}

export function openDatabase(env = process.env) {
  const local = describeReleaseTarget(env.DATABASE_URL).kind === "local";
  return new Database({
    connectionString: env.DATABASE_URL, maxConnections: 1, statementTimeoutMs: 60_000, applicationName: "spatium-release",
    ...(local ? { sslMode: "disable" } : { sslMode: "verify-full", sslRootCertificate: readFileSync(env.VIE_DATABASE_SSL_ROOT_CERT_PATH, "utf8") })
  });
}

/** Run `read` on one session inside a transaction that cannot write. */
export async function readOnly(db, read) {
  const c = await db.pool.connect();
  try {
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    return await read(c);
  } finally { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
}

export const message = e => redactConnectionSecrets(e instanceof Error ? e.message : String(e));
