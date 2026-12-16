/**
 * The API as `main.ts` serves it, over a SQLite file `desktop-migrate.ts` has prepared: started by
 * `live-api.ts` in a process of its own. Before it listens it adds what that schema step leaves out
 * (the notifier's tables and the membership migrations), and it prints its port and its routes.
 */
import { createApp } from "../app";
import { validateEnv } from "../config/env.validation";
import { serveApi } from "../core/serve";
import { createCoreServices } from "../core/services";
import { createAppDataSource } from "../database/app-data-source";
import { InitNotifyTargets1792200000000 } from "../migrations/1792200000000-InitNotifyTargets";
import { NotifyTelegramButtons1792300000000 } from "../migrations/1792300000000-NotifyTelegramButtons";
import { NotifyActionLocales1792400000000 } from "../migrations/1792400000000-NotifyActionLocales";
import { ClearStaleActiveOrganizations1797400000000 } from "../migrations/1797400000000-ClearStaleActiveOrganizations";
import { CreateTeamManager1797400100000 } from "../migrations/1797400100000-CreateTeamManager";
import { UniqueOrganizationMembers1797400200000 } from "../migrations/1797400200000-UniqueOrganizationMembers";
import { PDMUX_GATEWAY } from "../pdmux/pdmux.ws";

async function main(): Promise<void> {
  const source = createAppDataSource();
  await source.initialize();
  const runner = source.createQueryRunner();
  for (const Migration of [
    InitNotifyTargets1792200000000, NotifyTelegramButtons1792300000000, NotifyActionLocales1792400000000,
    ClearStaleActiveOrganizations1797400000000, CreateTeamManager1797400100000, UniqueOrganizationMembers1797400200000,
  ]) await new Migration().up(runner);
  await runner.release();
  await source.destroy();

  const env = validateEnv(process.env);
  const services = createCoreServices(env);
  const app = createApp({ env, services });
  await serveApi(app, env, services);
  // The gateway asks about its open terminals every half minute; a test asks for it (`LiveApi.sweep`).
  process.on("SIGUSR2", () => void services.resolve(PDMUX_GATEWAY).recheckTerminals());
  const routes = app.routes.map(({ method, path }) => ({ method, path }));
  process.stdout.write(`${JSON.stringify({ port: app.server?.port, routes })}\n`);
}

void main();
