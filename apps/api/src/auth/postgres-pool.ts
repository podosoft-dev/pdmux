import { Pool, type PoolClient, type PoolConfig } from "pg";

type ConnectCallback = Parameters<Pool["connect"]>[0];

/** Receives one line when a connection is lost. */
export type ConnectionLossReport = (line: string) => void;

const ERROR_CODE = /^[A-Z0-9_]{2,40}$/;

/**
 * The line logged for a lost connection: the SQLSTATE or socket code and nothing
 * else of the error. The driver's message can name the server, and the error
 * carries the client with its connection settings, password included.
 */
export function connectionLossLine(error: unknown): string {
  const code = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
  const shown = typeof code === "string" && ERROR_CODE.test(code) ? code : "no code";
  return `[auth] PostgreSQL closed a database connection (${shown}); the next query opens a new one`;
}

/** Whether `client` still waits for the reply to a query; pg sets `readyForQuery` once the server is ready for the next one. */
function awaitingReply(client: PoolClient): boolean {
  return Reflect.get(client, "readyForQuery") === false;
}


/**
 * pg fails a query after `query_timeout` but leaves the connection waiting for
 * the reply. `Pool.query` discards that client, but Kysely, which Better Auth
 * runs on, releases it as healthy, so the pool would hand it out again and
 * every later query on it would queue behind the missing reply. This pool
 * discards a client released while it still waits for a reply: pg closes its
 * socket, and the next query gets a new connection.
 *
 * pg reports a connection that PostgreSQL ends, as when it stops (57P01), with
 * an `error` event: on the pool while the connection is idle, and on the client
 * while it is held, as Kysely holds one for a query or a transaction. An `error`
 * event nobody listens to ends the process, and the crash output prints the
 * client with its password. This pool listens to both and logs one line per lost
 * connection; pg has dropped the connection, so the next query opens a new one.
 */
export class AuthPostgresPool extends Pool {
  private readonly report: ConnectionLossReport;
  private readonly held = new WeakSet<PoolClient>();
  private readonly watched = new WeakSet<PoolClient>();
  private readonly lost = new WeakSet<PoolClient>();

  constructor(config?: PoolConfig, report: ConnectionLossReport = (line) => console.warn(line)) {
    super(config);
    this.report = report;
    this.on("error", (error, client) => this.lose(error, client));
  }

  override connect(): Promise<PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<PoolClient> | void {
    if (!callback) return super.connect().then((client) => this.guard(client));
    super.connect((error, client, done) => {
      if (!client) return callback(error, client, done);
      const guarded = this.guard(client);
      callback(error, guarded, guarded.release);
    });
  }

  private guard(client: PoolClient): PoolClient {
    this.held.add(client);
    if (!this.watched.has(client)) {
      this.watched.add(client);
      // While the client is idle the pool hears its errors, and `held` no longer has it.
      client.on("error", (error) => {
        if (this.held.has(client)) this.lose(error, client);
      });
    }
    const release = client.release;
    client.release = (error?: Error | boolean): void => {
      this.held.delete(client);
      release.call(
        client,
        error || (awaitingReply(client) ? new Error("Released while waiting for a query reply") : undefined),
      );
    };
    return client;
  }

  /** A lost connection can report twice, the server's reason and then the closed socket: say it once. */
  private lose(error: unknown, client: PoolClient): void {
    if (this.lost.has(client)) return;
    this.lost.add(client);
    this.report(connectionLossLine(error));
  }
}
