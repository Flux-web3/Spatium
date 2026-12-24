/**
 * Which database a release tool is pointed at, and whether it may write there.
 *
 * A production connection string on a laptop must not be enough to change production: release writes (migrate, C1)
 * run only in a workflow dispatched from main, where the owner's approval, the backup guard and the stage checks
 * apply. This is a safety catch against accidents, not an access control: the credentials are the access control.
 */
export const PRODUCTION_PROJECT_REF = "xvlahjereqrwamjhnqhc";
/** The only workflow that may write releases to production (scripts/release/lib/workflow-policy.mjs). */
export const PRODUCTION_DATABASE_WORKFLOW = ".github/workflows/spatium-production-database.yml";

export type ReleaseTarget =
  | { readonly kind: "local" }
  | { readonly kind: "supabase"; readonly projectRef: string | null; readonly port: string }
  | { readonly kind: "other" };

export function describeReleaseTarget(connectionString: string): ReleaseTarget {
  const url = new URL(connectionString);
  // libpq-style overrides in the query would connect somewhere else, or as someone else, than the part this looks at.
  if (["host", "hostaddr", "port", "user"].some(k => url.searchParams.has(k))) return { kind: "other" };
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return { kind: "local" };
  if (/(^|\.)supabase\.(co|com|net)$/u.test(host)) {
    const direct = /^db\.([a-z0-9]{20})\.supabase\.co$/u.exec(host)?.[1];
    const pooled = host.endsWith(".pooler.supabase.com") ? /^[a-z0-9_]+\.([a-z0-9]{20})$/u.exec(decodeURIComponent(url.username))?.[1] : undefined;
    return { kind: "supabase", projectRef: direct ?? pooled ?? null, port: url.port === "" ? "5432" : url.port };
  }
  return { kind: "other" };
}

/** Why a release write must not run against this target from here, or []. A local database is always allowed. */
export function releaseWriteProblems(connectionString: string, env: Readonly<Record<string, string | undefined>>): readonly string[] {
  const target = describeReleaseTarget(connectionString);
  if (target.kind === "local" && env.SPATIUM_ENVIRONMENT !== "production") return [];
  const out: string[] = [];
  if (target.kind !== "supabase") {
    if (env.SPATIUM_ENVIRONMENT === "production") out.push("SPATIUM_ENVIRONMENT is production but the target is not the production Supabase project");
    else if (target.kind === "other" && /\.supabase\.(co|com|net)\b/iu.test(connectionString)) out.push("the connection string names a Supabase host in a form that cannot be checked");
    // Another remote database (a staging server, a container network) keeps working unless it claims to be production.
    return out;
  }
  if (target.projectRef !== PRODUCTION_PROJECT_REF) out.push("the target is not Supabase project " + PRODUCTION_PROJECT_REF);
  if (target.port !== "5432") out.push("port " + target.port + " is a transaction pooler; the advisory lock needs a session (port 5432)");
  if (env.SPATIUM_ENVIRONMENT !== "production") out.push("the target is hosted by Supabase but SPATIUM_ENVIRONMENT is not production");
  if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_EVENT_NAME !== "workflow_dispatch" || env.GITHUB_REF !== "refs/heads/main"
    || !(env.GITHUB_WORKFLOW_REF ?? "").endsWith("/" + PRODUCTION_DATABASE_WORKFLOW + "@refs/heads/main")) {
    out.push("production changes run only from the database workflow, dispatched from main");
  }
  return out;
}
