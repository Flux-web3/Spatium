// Measures what the product runtime sends to its database: the real startRuntime(), configured as on Render
// (production environment, verify-full TLS, the least-privilege login role), talking to PostgreSQL 17 through a
// proxy that counts bytes. Used by alert-lifecycle and idle-traffic integration tests and by
// scripts/ops/measure-idle-traffic.mjs. Disposable databases only. Nothing contacts Telegram: nothing is queued,
// and the token is a syntactically valid fake.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TOKEN = "123456789:AAFixtureTokenForTestsOnly_notReal0123";
/** IPv4 + TCP headers with timestamps, plus Ethernet framing: the most a provider could count per packet. */
export const PACKET_OVERHEAD_BYTES = 66;

/** Give the disposable server a certificate for 127.0.0.1 and switch TLS on. Returns the root certificate's path. */
export function enableTls(container, user, database) {
  const dir = mkdtempSync(path.join(tmpdir(), "spatium-tls-"));
  const run = (cmd, args) => execFileSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
  const f = n => path.join(dir, n);
  writeFileSync(f("ext"), "subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\n");
  run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=spatium-test-root", "-keyout", f("ca.key"), "-out", f("ca.crt")]);
  run("openssl", ["req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=127.0.0.1", "-keyout", f("server.key"), "-out", f("server.csr")]);
  run("openssl", ["x509", "-req", "-in", f("server.csr"), "-CA", f("ca.crt"), "-CAkey", f("ca.key"), "-CAcreateserial", "-days", "2", "-extfile", f("ext"), "-out", f("server.crt")]);
  const data = run("docker", ["exec", container, "psql", "-U", user, "-d", database, "-tAc", "SHOW data_directory"]).trim();
  for (const n of ["server.key", "server.crt"]) { chmodSync(f(n), 0o600); run("docker", ["cp", f(n), `${container}:${data}/${n}`]); }
  run("docker", ["exec", container, "chown", "postgres:postgres", `${data}/server.key`, `${data}/server.crt`]);
  run("docker", ["exec", container, "psql", "-U", user, "-d", database, "-qc", "ALTER SYSTEM SET ssl = on", "-c", "SELECT pg_reload_conf()"]);
  return { rootCertificate: f("ca.crt"), remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** TCP proxy to 127.0.0.1:targetPort that counts both directions. "out" is what the application sends. */
export async function countingProxy(targetPort) {
  const c = { out: 0, in: 0, outPackets: 0, inPackets: 0, connections: 0 };
  const sockets = new Set();
  const server = net.createServer(client => {
    c.connections++;
    const db = net.connect(targetPort, "127.0.0.1");
    for (const s of [client, db]) { sockets.add(s); s.setNoDelay(true); s.on("close", () => sockets.delete(s)); s.on("error", () => { client.destroy(); db.destroy(); }); }
    client.on("data", b => { c.out += b.length; c.outPackets += Math.ceil(b.length / 1448); db.write(b); });
    db.on("data", b => { c.in += b.length; c.inPackets += Math.ceil(b.length / 1448); client.write(b); });
    client.on("end", () => db.end());
    db.on("end", () => client.end());
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  return {
    port: server.address().port,
    snapshot: () => ({ ...c }),
    close: () => new Promise(r => { for (const s of sockets) s.destroy(); server.close(() => r()); })
  };
}

/**
 * Bytes per hour between two snapshots. Outbound wire bytes = TLS bytes sent + headers for every packet sent +
 * one acknowledgement packet for every packet received (an upper bound: stacks acknowledge every second one),
 * + 3 packets to open and 4 to close each connection.
 */
export function perHour(from, to, elapsedMs) {
  const d = k => to[k] - from[k];
  const wireOut = d("out") + PACKET_OVERHEAD_BYTES * (d("outPackets") + d("inPackets") + 7 * d("connections"));
  const h = 3_600_000 / elapsedMs;
  return { payloadOutBytes: Math.round(d("out") * h), wireOutBytes: Math.round(wireOut * h), payloadInBytes: Math.round(d("in") * h), newConnections: Math.round(d("connections") * h) };
}

/** Load the built packages of a checkout, so an older build can be measured with the same harness. */
export async function loadBuild(root) {
  const mod = p => import(pathToFileURL(path.join(root, p)).href);
  return { root, persistence: await mod("packages/persistence/dist/index.js"), product: await mod("packages/product/dist/index.js"), app: await mod("apps/product/dist/index.js") };
}

/** A migrated database in the shape of production: flags on, an owner and two members with consent, nothing queued. */
export async function seed(build, adminUrl, { users = 3 } = {}) {
  const { Database, applyMigrations, loadMigrationFiles, ensureProductLoginRole } = build.persistence;
  const { PostgresProductData, PostgresProductStore, ProductService, FakePaymentProvider, loadProductContract, signInitDataForTest } = build.product;
  const db = new Database({ connectionString: adminUrl, sslMode: "disable", maxConnections: 4 });
  try {
    await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
    await applyMigrations(db, await loadMigrationFiles(path.join(build.root, "db/migrations")));
    const role = "spatium_idle_" + randomBytes(4).toString("hex"), password = randomBytes(18).toString("base64url");
    await ensureProductLoginRole(db, role, password);
    const store = new PostgresProductStore(db);
    for (const f of ["product.enabled", "registration.open", "market.publication.enabled", "signals.publication.enabled", "telegram.delivery.enabled"]) await store.setFlag(f, true, "idle traffic", "test", Date.now());
    const service = new ProductService(loadProductContract(), store, new PostgresProductData(db), new FakePaymentProvider("test"),
      { environment: "test", botToken: TOKEN, botUsername: "spatium_fixture_bot", miniAppUrl: "https://miniapp.example.invalid/", freeActiveDelaySeconds: 0, publicationRights: true, termsUrl: null, supportContact: null, paySupportContact: null });
    for (let i = 0; i < users; i++) {
      const s = await service.createSession(signInitDataForTest({ auth_date: String(Math.floor(Date.now() / 1000)), query_id: "AAfixture" + i, user: JSON.stringify({ id: 7000 + i, first_name: "Fixture" + i, username: "fixture_" + i, language_code: "en" }) }, TOKEN));
      const a = await service.authenticate(s.token);
      await service.acceptConsent(a.user);
      await db.query("UPDATE vie_app.telegram_identities SET chat_id = $2 WHERE user_id = $1 AND chat_id IS NULL", [a.user.userId, 7000 + i]);
      if (i === 0) await store.setRole(a.user.userId, "owner", true, "fixture", Date.now());
    }
    // Sign-in and consent may queue a welcome message: an idle service has nothing to send.
    await db.query("DELETE FROM vie_app.bot_messages");
    return { role, password, remove: async () => {
      const admin = new Database({ connectionString: adminUrl, sslMode: "disable", maxConnections: 1 });
      try { await admin.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`); } finally { await admin.close(); }
    } };
  } finally { await db.close(); }
}

/** The runtime's environment as in render.yaml, with the database reached through the proxy. */
export function renderEnv(adminUrl, proxyPort, login, rootCertificate, extra = {}) {
  return {
    SPATIUM_PRODUCT_ENABLED: "true", SPATIUM_PRODUCT_ENVIRONMENT: "production", SPATIUM_PRODUCT_HOST: "127.0.0.1", SPATIUM_PRODUCT_PORT: "0",
    SPATIUM_PRODUCT_DB_HOST: "127.0.0.1", SPATIUM_PRODUCT_DB_PORT: String(proxyPort), SPATIUM_PRODUCT_DB_NAME: new URL(adminUrl).pathname.slice(1),
    SPATIUM_PRODUCT_DB_USER: login.role, SPATIUM_PRODUCT_DB_PASSWORD: login.password, VIE_DATABASE_SSL_MODE: "verify-full", VIE_DATABASE_SSL_ROOT_CERT_PATH: rootCertificate,
    SPATIUM_BOT_TOKEN: TOKEN, SPATIUM_WEBHOOK_INTAKE: "edge", SPATIUM_MINIAPP_URL: "https://miniapp.example.invalid/", SPATIUM_PUBLICATION_RIGHTS_APPROVED: "true", ...extra
  };
}

/** loadRuntimeConfig refuses port 0; the tests want any free one. */
export async function freePort() {
  const s = net.createServer();
  await new Promise(r => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise(r => s.close(r));
  return port;
}

export const readText = p => readFileSync(p, "utf8");
