import { CONVERSATION_SWEEP, sweepJob } from "./conversations/retention";
import { Queue } from "bullmq";
import { DataSource } from "typeorm";
import { PROVIDERS } from "./config/providers";
import { RedisEventBus } from "./events-provider-redis/redis-event.bus";
import { HostEvents } from "./pdmux/host-events";
import { auditEnabled } from "./audit/audit-enabled";
import { AuditService } from "./audit/audit.service";
import { configureAuthQueryDatabase, postgresPool } from "./auth/db";
import { validateEnv } from "./config/env.validation";
import { createDataSourceOptions } from "./database/app-data-source";
import { connectionFailureText, surviveConnectionLoss, withoutConnectionDetails } from "./database/connection-loss";
import { Database } from "./database/database";
import { initializeApplicationDataSource } from "./database/schema-readiness";
import { FleetSetting } from "./fleet/fleet-setting.entity";
import { FleetSettingsService } from "./fleet/fleet-settings.service";
import { credentialsLeftOn } from "./host-credentials/held-credentials";
import { Host } from "./hosts/host.entity";
import { StaleHostsProcessor } from "./hosts/stale-hosts.processor";
import { StaleHostsService } from "./hosts/stale-hosts.service";
import { STALE_HOSTS_QUEUE } from "./hosts/stale-hosts.queue";
import type { WorkerDefinition, WorkerSetup } from "./jobs/worker.module";
import { HostMetricSample } from "./metrics/host-metric-sample.entity";
import { MetricsRetentionProcessor } from "./metrics/metrics-retention.processor";
import { MetricsRetentionService } from "./metrics/metrics-retention.service";
import { METRICS_QUEUE } from "./metrics/metrics.queue";
import { MetricsService } from "./metrics/metrics.service";
import { removeLegacyMaintenanceRepeats } from "./pdmux/legacy-maintenance-repeats";
import { redisConnection } from "./jobs/queue";

/** Runs `work`; its errors reach the log of the worker, whole when they end the process. */
async function withSafeErrors<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error: unknown) {
    throw withoutConnectionDetails(error);
  }
}

// This owned file is never overwritten by `podo update`. The BullMQ worker
// process (`main-worker.ts`) consumes pdmux's maintenance queues next to
// PodoKit's; what the processors open is released after the workers stop.
export async function configureWorkers(setup: WorkerSetup): Promise<WorkerDefinition[]> {
  // The worker imports Better Auth's pool with auth/db: each of its connections that PostgreSQL ends gets one line.
  if (postgresPool) {
    surviveConnectionLoss(postgresPool, (failure) => {
      process.stderr.write(`Database connection lost: ${connectionFailureText(failure)}\n`);
    });
  }
  const dataSource = new DataSource(createDataSourceOptions());
  await withSafeErrors(() => initializeApplicationDataSource(dataSource));
  setup.onClose(() => dataSource.destroy());
  const settings = new FleetSettingsService(dataSource.getRepository(FleetSetting));
  const metrics = new MetricsService(dataSource.getRepository(HostMetricSample));
  const stale = new StaleHostsProcessor(new StaleHostsService(dataSource.getRepository(Host), settings, (hostId) => credentialsLeftOn(dataSource.manager, hostId)));
  const retention = new MetricsRetentionProcessor(
    new MetricsRetentionService(dataSource.getRepository(Host), settings, metrics),
  );

  // Screens hear that chats were removed only where the API's replicas are reached through Redis.
  let events: HostEvents | null = null;
  if (PROVIDERS.events === "redis") {
    const bus = new RedisEventBus();
    setup.onClose(() => bus.close());
    events = new HostEvents(bus);
  }

  const database = new Database(validateEnv(process.env));
  setup.onClose(() => database.close());
  // The audit toggle is read through the auth settings store, as in the API.
  configureAuthQueryDatabase(database.sql);
  // Retention pruning stays with the API; the worker only records.
  const audit = new AuditService(database.sql, { dialect: database.provider, enabled: auditEnabled });
  audit.connect();
  setup.onClose(() => audit.close());

  // The API schedules these on PodoKit's job queue now; drop what the old provider left.
  void removeLegacyMaintenanceRepeats((name) => {
    const queue = new Queue(name, { connection: redisConnection() });
    queue.on("error", () => undefined);
    return queue;
  }).then(
    (removed) => { if (removed > 0) process.stdout.write(`Removed legacy maintenance repeats count=${removed}\n`); },
    (error: unknown) => { process.stderr.write(`Remove legacy maintenance repeats failed: ${error instanceof Error ? error.message : String(error)}\n`); },
  );

  const sweep = sweepJob(dataSource, events);
  return [
    { queue: STALE_HOSTS_QUEUE, processor: () => withSafeErrors(() => stale.process()) },
    { queue: METRICS_QUEUE, processor: () => withSafeErrors(() => retention.process()) },
    { queue: CONVERSATION_SWEEP, processor: () => withSafeErrors(sweep) },
  ];
}
