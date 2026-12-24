// Child process of m1-corrections.integration.mjs: the real migration runner, held right after the SQL of one migration,
// with its transaction open. The parent then freezes (SIGSTOP) or kills (SIGKILL) it.
//   node held-migration.mjs <database url> <migrations directory> <version to stop in> <idle timeout ms, or "default">
import { Database, applyMigrations, loadMigrationFiles, migrationsThrough } from "../../../packages/persistence/dist/index.js";

const [url, directory, version, idle] = process.argv.slice(2);
const shipped = await loadMigrationFiles(directory);
const held = shipped.find(f => f.version === version);
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 1 });
const connect = db.pool.connect.bind(db.pool);
db.pool.connect = async () => {
  const client = await connect(), query = client.query.bind(client);
  client.query = async (...args) => {
    const result = await query(...args);
    if (args[0] === held.sql) { process.stdout.write("holding\n"); await new Promise(resolve => setTimeout(resolve, 600_000)); }
    return result;
  };
  return client;
};
await applyMigrations(db, migrationsThrough(shipped, version), { shipped, lockTimeoutMs: 5000, ...(idle === "default" ? {} : { idleTimeoutMs: Number(idle) }) });
