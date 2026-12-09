import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import type { Queryable } from "./database.js";

/**
 * PostgreSQL SCRAM-SHA-256 password verifier (RFC 5802 / RFC 7677, the format PostgreSQL stores in pg_authid),
 * computed client-side so the plaintext password never appears in a SQL statement or a server log.
 * This is the second sanctioned HMAC use in the repository (with Telegram initData verification); it signs nothing.
 */
export function scramSha256Verifier(password: string, salt: Buffer = randomBytes(16), iterations = 4096): string {
  if (password.length < 16) throw new Error("the login-role password must be at least 16 characters");
  const salted = pbkdf2Sync(password.normalize("NFKC"), salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return "SCRAM-SHA-256$" + iterations + ":" + salt.toString("base64") + "$" + storedKey.toString("base64") + ":" + serverKey.toString("base64");
}

const ROLE_NAME = /^[a-z_][a-z0-9_]{2,62}$/u;

/**
 * Create (or re-key) the product runtime's login role as a member of vie_product_app. Run by the migration role
 * (which created vie_product_app in migration 013). Refuses names of existing roles that are superusers or that
 * can use schema vie, so this can never re-key a privileged role.
 */
export async function ensureProductLoginRole(q: Queryable, roleName: string, password: string): Promise<{ readonly role: string; readonly created: boolean }> {
  if (!ROLE_NAME.test(roleName) || roleName.startsWith("pg_") || roleName === "vie_product_app") throw new Error("invalid login role name");
  const verifier = scramSha256Verifier(password);
  const existing = (await q.query<{ su: boolean; member: boolean; vie: boolean }>(
    `SELECT r.rolsuper AS su, pg_has_role(r.oid, 'vie_product_app', 'MEMBER') AS member,
            CASE WHEN EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'vie') THEN has_schema_privilege(r.oid, 'vie', 'USAGE') ELSE false END AS vie
       FROM pg_roles r WHERE r.rolname = $1`, [roleName])).rows[0];
  if (existing !== undefined && (existing.su || existing.vie || !existing.member)) throw new Error("role " + roleName + " exists and is not a vie_product_app-only login role; choose another name");
  const ident = (await q.query<{ i: string; l: string }>("SELECT quote_ident($1) AS i, quote_literal($2) AS l", [roleName, verifier])).rows[0]!;
  if (existing === undefined) {
    await q.query("CREATE ROLE " + ident.i + " LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT PASSWORD " + ident.l + " IN ROLE vie_product_app");
    return { role: roleName, created: true };
  }
  await q.query("ALTER ROLE " + ident.i + " LOGIN PASSWORD " + ident.l);
  return { role: roleName, created: false };
}

/**
 * Create (or re-key) the forward-shadow engine's login role as a member of vie_engine (migration 016): reads the
 * research schema, writes signal, evaluation and publication records, never vie_app. Refuses names of existing
 * roles that are superusers, product roles or able to use schema vie_app, so it cannot re-key a privileged role
 * or merge the engine with the web service's identity.
 */
export async function ensureEngineLoginRole(q: Queryable, roleName: string, password: string): Promise<{ readonly role: string; readonly created: boolean }> {
  if (!ROLE_NAME.test(roleName) || roleName.startsWith("pg_") || roleName === "vie_engine" || roleName === "vie_product_app") throw new Error("invalid login role name");
  const group = (await q.query<{ ok: boolean }>("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') AS ok")).rows[0]!.ok;
  if (!group) throw new Error("role vie_engine does not exist; apply migration 016 first");
  const verifier = scramSha256Verifier(password);
  const existing = (await q.query<{ su: boolean; member: boolean; product: boolean; app: boolean }>(
    `SELECT r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls AS su, pg_has_role(r.oid, 'vie_engine', 'MEMBER') AS member,
            CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN pg_has_role(r.oid, 'vie_product_app', 'MEMBER') ELSE false END AS product,
            CASE WHEN EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'vie_app') THEN has_schema_privilege(r.oid, 'vie_app', 'USAGE') ELSE false END AS app
       FROM pg_roles r WHERE r.rolname = $1`, [roleName])).rows[0];
  if (existing !== undefined && (existing.su || existing.product || existing.app || !existing.member)) throw new Error("role " + roleName + " exists and is not a vie_engine-only login role; choose another name");
  const ident = (await q.query<{ i: string; l: string }>("SELECT quote_ident($1) AS i, quote_literal($2) AS l", [roleName, verifier])).rows[0]!;
  if (existing === undefined) {
    await q.query("CREATE ROLE " + ident.i + " LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT PASSWORD " + ident.l + " IN ROLE vie_engine");
    return { role: roleName, created: true };
  }
  await q.query("ALTER ROLE " + ident.i + " LOGIN PASSWORD " + ident.l);
  return { role: roleName, created: false };
}
