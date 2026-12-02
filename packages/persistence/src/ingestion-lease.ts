import type pg from "pg";
import type { Database } from "./database.js";

/** Advisory lock key reserved for the single active ingestion worker. */
export const INGESTION_LEASE_KEY = 4_216_001_100;

/**
 * Exclusive ingestion lease backed by a PostgreSQL session advisory lock on a
 * dedicated connection. Only one worker process can hold it, so overlapping
 * deployments cannot run two consumers of the same feeds. If the lease
 * connection is lost the lock is released by PostgreSQL and onLost fires; the
 * holder must stop ingesting immediately.
 */
export class IngestionLease {
  private readonly db: Database;
  private client: pg.PoolClient | null = null;
  private lost = false;

  public constructor(db: Database) {
    this.db = db;
  }

  public get held(): boolean {
    return this.client !== null && !this.lost;
  }

  public async tryAcquire(onLost: (reason: string) => void): Promise<boolean> {
    if (this.client !== null) return !this.lost;
    const client = await this.db.pool.connect();
    let acquired = false;
    try {
      const result = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock($1) AS locked", [INGESTION_LEASE_KEY]);
      acquired = result.rows[0]?.locked === true;
    } finally {
      if (!acquired) client.release();
    }
    if (!acquired) return false;
    this.client = client;
    this.lost = false;
    const lose = (reason: string): void => {
      if (this.lost) return;
      this.lost = true;
      onLost(reason);
    };
    client.on("error", error => lose("lease_connection_error:" + error.message));
    client.on("end", () => lose("lease_connection_ended"));
    return true;
  }

  /** Confirm the lease connection is alive (call periodically). */
  public async verify(): Promise<boolean> {
    if (this.client === null || this.lost) return false;
    try {
      await this.client.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  public async release(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (client === null) return;
    try {
      if (!this.lost) await client.query("SELECT pg_advisory_unlock($1)", [INGESTION_LEASE_KEY]);
    } finally {
      client.release(this.lost);
    }
  }
}
