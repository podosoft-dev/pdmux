import { DataSource, type DataSourceOptions } from "typeorm";
import { validateEnv } from "../config/env.validation";
import { PROVIDERS } from "../config/providers";
import { providersFromEnvironment } from "../config/provider-selection";
import { databaseUrl, sqliteDatabasePath } from "./database";
import { APP_ENTITIES } from "./entities";
import { migrationPaths, migrationSet, type MigrationSet } from "./migration-files";
import { BunSqliteDatabaseAdapter, installPdmuxSqliteDriver } from "./sqlite-driver";

/**
 * Every connection of the pool reads what is committed when a statement begins, whatever the server, the database or the role has as its
 * default. ⚠ THE PRODUCT IS WRITTEN FOR THAT, its single statements as well as its transactions: who waited for a row or a lock goes on from
 * what the other wrote. Under a stricter default PostgreSQL refuses the later of two such writes (40001), and who waited for an advisory lock
 * reads what was there before. ⚠ ASKED FOR ON THE CONNECTION, and not as a start-up option, which a pooler in front of PostgreSQL refuses.
 */
const readCommitted = (client: { query(sql: string): Promise<unknown> }): Promise<unknown> => client.query("SET default_transaction_isolation TO 'read committed'");

/**
 * The data source pdmux's services read and write through. The managed
 * data-source.ts serves the migration runner and the TypeORM CLI; this one adds
 * the desktop SQLite provider, which TypeORM reaches through Bun's SQLite
 * (sqlite-driver.ts) and whose product tables come from entity synchronization:
 * pdmux migrations are PostgreSQL-only.
 */
export function createDataSourceOptions(
  env: NodeJS.ProcessEnv = process.env,
  migrations: MigrationSet = migrationSet(),
): DataSourceOptions {
  const appEnv = validateEnv(env);
  if (providersFromEnvironment(PROVIDERS, env).database === "sqlite") {
    return {
      type: "better-sqlite3",
      database: sqliteDatabasePath(databaseUrl(appEnv, "sqlite")),
      driver: BunSqliteDatabaseAdapter,
      enableWAL: true,
      entities: APP_ENTITIES,
      migrations: [],
      synchronize: true,
    };
  }
  return {
    type: "postgres",
    ...(env.DATABASE_URL ? { url: env.DATABASE_URL } : {}),
    host: appEnv.POSTGRES_HOST,
    port: appEnv.POSTGRES_PORT,
    username: appEnv.POSTGRES_USER,
    password: appEnv.POSTGRES_PASSWORD,
    database: appEnv.POSTGRES_DB,
    // TypeORM hands this to pg as the pool's `max`; an `extra.max` would override it.
    poolSize: appEnv.PDMUX_DB_POOL_MAX,
    // Waited for by the pool before a connection is handed out.
    extra: { onConnect: readCommitted },
    entities: APP_ENTITIES,
    migrations: migrationPaths(migrations),
    // One transaction per migration, so a migration can set `transaction = false`
    // for statements such as CREATE INDEX CONCURRENTLY.
    migrationsTransactionMode: "each",
    synchronize: false,
  };
}

export function createAppDataSource(options: DataSourceOptions = createDataSourceOptions()): DataSource {
  const source = new DataSource(options);
  return options.type === "better-sqlite3" ? installPdmuxSqliteDriver(source) : source;
}
