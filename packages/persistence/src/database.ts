import pg from "pg";

export type SslMode = "disable" | "require" | "verify-full";

export interface DatabaseOptions {
  readonly connectionString: string;
  readonly sslMode: SslMode;
  /** PEM CA bundle for verify-full against a managed provider certificate. */
  readonly sslRootCertificate?: string;
  readonly maxConnections?: number;
  readonly connectionTimeoutMs?: number;
  readonly statementTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly applicationName?: string;
  readonly onPoolError?: (error: Error) => void;
}

export interface Queryable {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

export class DatabaseUnavailableError extends Error {
  public constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DatabaseUnavailableError";
  }
}

/** Remove credentials from any text before it reaches logs or health output. */
export function redactConnectionSecrets(text: string): string {
  return text.replace(/(postgres(?:ql)?:\/\/)[^@\s]*@/giu, "$1***@");
}

/**
 * Thin PostgreSQL pool wrapper: bounded pool, statement timeout, explicit
 * transactions and an error handler so an idle-client failure cannot crash
 * the process unobserved.
 */
export class Database {
  public readonly pool: pg.Pool;

  public constructor(options: DatabaseOptions) {
    const ssl = options.sslMode === "disable"
      ? false
      : options.sslMode === "require"
        ? { rejectUnauthorized: false }
        : { rejectUnauthorized: true, ...(options.sslRootCertificate === undefined ? {} : { ca: options.sslRootCertificate }) };
    this.pool = new pg.Pool({
      connectionString: options.connectionString,
      ssl,
      max: options.maxConnections ?? 5,
      connectionTimeoutMillis: options.connectionTimeoutMs ?? 5_000,
      idleTimeoutMillis: options.idleTimeoutMs ?? 30_000,
      statement_timeout: options.statementTimeoutMs ?? 15_000,
      application_name: options.applicationName ?? "vie-worker"
    });
    this.pool.on("error", error => options.onPoolError?.(error));
  }

  public async query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values: unknown[] = []
  ): Promise<pg.QueryResult<R>> {
    return this.pool.query<R>(text, values);
  }

  public async ping(): Promise<void> {
    try {
      await this.pool.query("SELECT 1");
    } catch (error) {
      throw new DatabaseUnavailableError(
        "Database ping failed: " + redactConnectionSecrets(error instanceof Error ? error.message : String(error)),
        { cause: error }
      );
    }
  }

  /** Run fn in one transaction; any error rolls back and is rethrown. */
  public async withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    let client: pg.PoolClient;
    try {
      client = await this.pool.connect();
    } catch (error) {
      throw new DatabaseUnavailableError(
        "Could not acquire a database connection: " + redactConnectionSecrets(error instanceof Error ? error.message : String(error)),
        { cause: error }
      );
    }
    let broken = false;
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        broken = true;
      }
      throw error;
    } finally {
      client.release(broken);
    }
  }

  /** Run fn on one dedicated pooled connection (session-scoped state such as advisory locks), outside a transaction. */
  public async withSessionClient<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    let client: pg.PoolClient;
    try {
      client = await this.pool.connect();
    } catch (error) {
      throw new DatabaseUnavailableError(
        "Could not acquire a database connection: " + redactConnectionSecrets(error instanceof Error ? error.message : String(error)),
        { cause: error }
      );
    }
    let broken = false;
    try {
      return await fn(client);
    } catch (error) {
      broken = true; // never return a connection with unknown session state (e.g. a held lock) to the pool
      throw error;
    } finally {
      client.release(broken);
    }
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}

export function toMs(value: Date | null): number | null {
  return value === null ? null : value.getTime();
}

export function fromMs(value: number | null): Date | null {
  return value === null ? null : new Date(value);
}
