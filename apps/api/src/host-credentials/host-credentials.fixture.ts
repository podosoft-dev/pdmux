import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DataSource } from "typeorm";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import type { AgentReleaseService } from "../agents/agent-release.service";
import type { FleetSettingsService } from "../fleet/fleet-settings.service";
import { HostGitRoot } from "../hosts/host-git-root.entity";
import { HostService } from "../hosts/host-service.entity";
import { Host } from "../hosts/host.entity";
import { HostsService } from "../hosts/hosts.service";
import { HostCredentialStateRow } from "./host-credential.entity";
import { HostCredentialsService } from "./host-credentials.service";

export const ORG = "org-a";
export const OTHER_ORG = "org-b";
/** What must never be found anywhere, with a character outside the basic plane in the middle. */
export const SENTINEL = "sentinel-left-🔑-right-4f1c9a";

/** Every way `text` could hold the sentinel or a recognizable part of it. */
export function leaksOf(text: string | Buffer, secret = SENTINEL): string[] {
  const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text);
  const [left = "", right = ""] = secret.split("🔑");
  const forms = { whole: secret, left, right, escaped: "\\ud83d\\udd11", base64: Buffer.from(secret).toString("base64").slice(0, 24), hex: Buffer.from(secret).toString("hex"), url: encodeURIComponent(secret) };
  return Object.entries(forms).filter(([, form]) => bytes.includes(form)).map(([name]) => name);
}

/** Every file of a SQLite database, its write-ahead log included, as one buffer. */
export async function databaseBytes(folder: string): Promise<Buffer> {
  const names = (await readdir(folder)).filter((name) => name.includes(".sqlite"));
  return Buffer.concat(await Promise.all(names.map((name) => readFile(join(folder, name)))));
}

/** A database of its own on a PostgreSQL server, dropped again by `drop`. */
async function onPostgres(server: string): Promise<{ db: DataSource; drop(): Promise<void> }> {
  const name = `pdmux_credentials_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const admin = new DataSource({ type: "postgres", url: server });
  await admin.initialize();
  await admin.query(`CREATE DATABASE "${name}"`);
  const url = new URL(server);
  url.pathname = `/${name}`;
  const db = new DataSource({ type: "postgres", url: url.toString(), entities: APP_ENTITIES, synchronize: true });
  return { db, drop: async () => { await admin.query(`DROP DATABASE IF EXISTS "${name}"`); await admin.destroy(); } };
}

/** The service over a real SQLite file with every entity, or over a PostgreSQL server. `shared` holds the hosts a desktop app shares. */
export async function credentialsHarness(postgres?: string) {
  process.env.BETTER_AUTH_SECRET ??= "host-credentials-test-secret-of-32-characters";
  const root = await mkdtemp(join(tmpdir(), "pdmux-credentials-test-"));
  const server = postgres ? await onPostgres(postgres) : null;
  const db: DataSource = server?.db ?? createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "test.sqlite"), entities: APP_ENTITIES, synchronize: true });
  await db.initialize();
  const shared = new Set<string>();
  const service = new HostCredentialsService(db, { desktopShared: async (ids) => new Set(ids.filter((id) => shared.has(id))) });
  const told: string[][] = [];
  // The real one over the same file: what it does not use here is left out.
  const hosts = new HostsService(
    db.getRepository(Host), db.getRepository(HostService), db.getRepository(HostGitRoot),
    {} as FleetSettingsService, {} as AgentReleaseService, db,
  );
  hosts.setCredentialGate(service);
  service.setDelivery({ changed: (hostIds) => { told.push([...hostIds].sort()); }, again: () => {}, reaches: () => false });
  let made = 0;
  return {
    db, service, hosts, shared, told, root,
    async host(tags: string[] = [], organizationId = ORG): Promise<string> {
      made += 1;
      return (await db.getRepository(Host).save(db.getRepository(Host).create({ organizationId, label: `host-${made}`, tags, sortOrder: made }))).id;
    },
    states: (): Promise<HostCredentialStateRow[]> => db.getRepository(HostCredentialStateRow).find(),
    async close(): Promise<void> {
      await db.destroy();
      await server?.drop();
      await rm(root, { recursive: true, force: true });
    },
  };
}
export type CredentialsHarness = Awaited<ReturnType<typeof credentialsHarness>>;

/** The code and details an operation is refused with. */
export async function refusal(work: Promise<unknown>): Promise<{ code: string; status: number; text: string }> {
  try {
    await work;
  } catch (error) {
    const { code, statusCode, message, details } = error as { code: string; statusCode: number; message: string; details?: unknown };
    return { code, status: statusCode, text: `${message} ${JSON.stringify(details ?? {})}` };
  }
  throw new Error("It was not refused");
}
