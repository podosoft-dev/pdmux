import { Client } from "pg";
import type { AppEnv } from "../config/env.validation";
import { databaseUrl } from "./database";

// "podk", and 2 for a whole migration run. The auth module takes 1 for one step of it.
const LOCK = "1886350955, 2";
const RETRY_MS = 250;

// The transaction that holds the lock is idle while the migrations run, so no
// timeout may end it, and a machine that disappeared without closing its
// connection gives the lock up after a minute rather than two hours. Reading
// pg_settings leaves out a name this server does not have.
const SETTINGS = `
  SELECT set_config(setting.name, wanted.value, true)
  FROM pg_settings AS setting JOIN (VALUES
    ('idle_in_transaction_session_timeout', '0'),
    ('transaction_timeout', '0'),
    ('tcp_keepalives_idle', '30'),
    ('tcp_keepalives_interval', '10'),
    ('tcp_keepalives_count', '3')
  ) AS wanted (name, value) ON wanted.name = setting.name
`;

/**
 * Begins the transaction that holds the lock, unless another command has it. The
 * transaction must not keep a snapshot while it is idle, because CREATE INDEX
 * CONCURRENTLY waits for every older one. READ COMMITTED drops it after each
 * statement, whatever the database's default level, but only for a statement sent
 * as plain text: one with parameters keeps it until the transaction ends.
 */
async function tryLock(client: Client): Promise<boolean> {
  await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  await client.query(SETTINGS);
  const { rows } = await client.query<{ locked: boolean }>(`SELECT pg_try_advisory_xact_lock(${LOCK}) AS locked`);
  if (rows[0]?.locked) return true;
  await client.query("ROLLBACK");
  return false;
}

/** What a migration run holds against the other migration commands on its database. */
export interface MigrationLock {
  /**
   * Call before each further step of the run. Takes the lock again when its
   * connection was lost since, and waits while another command has it.
   */
  keep(): Promise<void>;
}

/** Holds the lock on a connection of its own, which it opens again when it is lost. */
class HeldMigrationLock implements MigrationLock {
  private client?: Client;

  constructor(private readonly env: AppEnv) {}

  async keep(): Promise<void> {
    if (this.client) return;
    const client = new Client({
      connectionString: databaseUrl(this.env),
      connectionTimeoutMillis: this.env.DB_CONNECT_TIMEOUT_MS,
      keepAlive: true,
    });
    // Without a listener the error would stop this process halfway through a step.
    client.on("error", () => {
      if (this.client !== client) return;
      this.client = undefined;
      process.stderr.write(
        "Lost the connection that keeps other migration commands waiting; one that starts now can run beside this one\n",
      );
    });
    try {
      await client.connect();
      for (let attempt = 1; !(await tryLock(client)); attempt += 1) {
        if (attempt === 1) process.stderr.write("Waiting for another migration command on this database to end\n");
        await Bun.sleep(RETRY_MS);
      }
    } catch (error) {
      await client.end().catch(() => undefined);
      throw error;
    }
    this.client = client;
  }

  /** Closing the connection ends the transaction and frees the lock. */
  async release(): Promise<void> {
    const { client } = this;
    this.client = undefined;
    await client?.end().catch(() => undefined);
  }
}

/**
 * Runs `migrate` while no other migration command runs on the same PostgreSQL
 * database. A second command waits until the first has ended, however long that
 * takes, and then finds only what is still to do.
 *
 * The lock lives in a transaction on a connection of its own. PostgreSQL drops it
 * when that connection closes, so also when this process dies, and a pooler in
 * transaction mode keeps the one server connection for it, which it does not do
 * for a session's lock.
 *
 * Waiting asks again instead of blocking in pg_advisory_xact_lock(): a statement
 * that blocks keeps its snapshot, and a CREATE INDEX CONCURRENTLY of the command
 * that holds the lock would wait for that snapshot for ever.
 *
 * When the connection is lost in the middle of a step, the step goes on, because
 * stopping it would leave it half done. `lock.keep()` before the next one waits
 * for a command that has started meanwhile.
 */
export async function withMigrationLock<T>(env: AppEnv, migrate: (lock: MigrationLock) => Promise<T>): Promise<T> {
  const lock = new HeldMigrationLock(env);
  await lock.keep();
  try {
    return await migrate(lock);
  } finally {
    await lock.release();
  }
}
