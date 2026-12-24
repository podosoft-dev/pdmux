import { Not, type DataSource } from "typeorm";
import { AppException } from "../common/app-exception";
import { KeyedMutex } from "../desktop/keyed-mutex";
import { VmProvider } from "../vm/vm-provider.entity";
import { ServiceExposure } from "./service-exposure.entity";

/** The host name of an address, or null. An entry may be written without a scheme. */
export function hostnameOf(address: string | null | undefined): string | null {
  const text = address?.trim();
  if (!text) return null;
  try {
    return new URL(text.includes("://") ? text : `https://${text}`).hostname.replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

/**
 * Which host names an exposure may take.
 *
 * ⚠ THE PROVIDER DOES NOT ANSWER THIS. It refuses a second record of the same name, but a name that only a
 * wildcard record covers has none: a new exact record then takes every request for it away from who had it.
 */
export class ExposureNames {
  private readonly turns = new KeyedMutex();

  constructor(
    private readonly db: DataSource,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  /**
   * Runs `work`, which checks a name, asks the provider and saves the row, while nobody else takes that name:
   * in this process one exposure at a time, and between API replicas by an advisory lock on the name.
   *
   * ⚠ ONE AT A TIME, NOT ONE PER NAME. The lock keeps a connection of the pool while `work` needs another, so
   * as many of them at once as the pool has connections would wait for each other for ever.
   */
  hold<T>(hostname: string, work: () => Promise<T>): Promise<T> {
    return this.turns.run(["exposure"], async () => {
      if (this.db.options.type !== "postgres") return work();
      return this.db.transaction(async (manager) => {
        // The provider may answer slowly, and a server's idle limit would end the lock in the middle.
        await manager.query("SET LOCAL idle_in_transaction_session_timeout = 0");
        await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`exposure:${hostname}`]);
        return work();
      });
    });
  }

  /**
   * Refuses a name pdmux itself is used at, and one another exposure holds in any scope. `exposureId` is the
   * exposure being changed. ⚠ ONE ANSWER FOR ALL OF THEM: it must not tell who has the name.
   */
  async assertFree(hostname: string, exposureId?: string): Promise<void> {
    const taken = (await this.ownNames()).has(hostname) || await this.db.getRepository(ServiceExposure).findOne({
      where: { hostname, ...(exposureId ? { id: Not(exposureId) } : {}) },
    }) !== null;
    if (taken) throw new AppException("EXPOSURE_HOSTNAME_TAKEN", "This hostname is already in use", 409);
  }

  private async ownNames(): Promise<Set<string>> {
    const providers = await this.db.getRepository(VmProvider).find();
    const addresses = [
      this.env.BETTER_AUTH_URL,
      ...(this.env.CORS_ORIGIN ?? "").split(","),
      this.env.NOTIFY_LINK_ORIGIN,
      ...providers.map((provider) => provider.config.enrollUrl),
    ];
    return new Set(addresses.flatMap((address) => hostnameOf(address) ?? []));
  }
}
