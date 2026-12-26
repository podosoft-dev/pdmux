import { compareVersionStrings } from "@pdmux/protocol";
import type { UpdateStatus } from "@pdmux/protocol";
import { ProductLogger } from "../logging/product-logger";
import type { FleetSettingsService } from "../fleet/fleet-settings.service";
import type { HostsService } from "../hosts/hosts.service";
import type { AgentRegistryService } from "./agent-registry.service";
import type { AgentReleaseService } from "./agent-release.service";
import { MAX_FAILURES, MAX_IN_FLIGHT, type AgentUpdateService } from "./agent-update.service";

/** An update that reported nothing for this long no longer holds a slot. */
export const AUTO_UPDATE_TIMEOUT_MS = 15 * 60_000;

/** How often connected hosts are checked again, for notices a bus may have lost. */
export const AUTO_UPDATE_SWEEP_MS = 5 * 60_000;

const RUNNING: ReadonlySet<UpdateStatus["phase"]> = new Set(["accepted", "downloading", "verifying", "swapping", "restarting"]);
const FAILED: ReadonlySet<UpdateStatus["phase"]> = new Set(["failed", "rolledBack"]);

/**
 * The new build passed its trial and then gave the update up, because the restart would have ended
 * the sessions open on that host (agent, internal/cli/update_guard.go: the line ends this way). Its
 * agent goes on as it was. That is the host's service and says nothing about the build.
 */
const SESSIONS_KEPT = /\(service\.[a-z_]+\)\. .* needs (?:OOMPolicy=continue and )?KillMode=process\.$/;

function keptSessions(status: UpdateStatus | null): boolean {
  return status?.phase === "failed" && status.code === "VERIFY_FAILED" && SESSIONS_KEPT.test(status.message ?? "");
}

/**
 * The agent could not replace its own file or write its state, or nothing would start it again. A
 * person corrects that on the host, and it says nothing about the build. `SWAP_FAILED` is one of
 * them: it comes after the new build passed its trial, when only the files are left to change.
 */
const HOST_FAULTS: ReadonlySet<string> = new Set(["EXE_NOT_WRITABLE", "NO_RESTART_SOURCE", "STATE_UNWRITABLE", "SWAP_FAILED"]);

function hostFault(status: UpdateStatus | null): boolean {
  return status?.phase === "failed" && HOST_FAULTS.has(status.code ?? "");
}

/**
 * How long a host whose download failed waits for the next try; after the last there is none. The
 * sweep makes the try, so each wait is up to `AUTO_UPDATE_SWEEP_MS` longer. An agent starts a
 * version at most three times in 30 minutes (its internal/update/attempts.go), and these keep
 * within that.
 */
export const DOWNLOAD_RETRY_MS = [2, 10, 30, 60].map((minutes) => minutes * 60_000);

/**
 * The agent did not get the build: no connection, one that broke off, or an answer other than 200,
 * which is what a proxy gives while the web server behind it starts. Bytes that arrived and are the
 * wrong ones have codes of their own (`SHA_MISMATCH`, `SIZE_MISMATCH`). Nothing was replaced and no
 * terminal ended, and it says nothing about the build.
 */
const NOT_DOWNLOADED = "DOWNLOAD_FAILED";
/** The agent's own limit. Tries by hand, or before this process started, count there too. */
const TRIED_TOO_OFTEN = "RATE_LIMITED";

interface InFlight {
  organizationId: string;
  version: string;
  startedAt: number;
  /** The update whose status the row held when this one was sent. It stays there until the agent answers. */
  before: string | null;
}

/** The failed downloads of one version on one host. */
interface Undelivered {
  /** The update that failed last, so that its status is counted once. */
  commandId: string;
  tries: number;
  /** When the host may be sent the version again; Infinity after the last try. */
  next: number;
}

/**
 * Sending an outdated agent the newest build without anybody pressing a button.
 *
 * The trigger is the agent's `hello`. A deploy restarts the server, so every connected
 * agent says hello again moments later; a machine that was offline says it when it comes
 * back. One trigger therefore covers both, and the sweep only recovers notices a bus lost.
 *
 * The safety rules are the fleet update's (`AgentUpdateService`), applied over time:
 *
 * - CANARY FIRST. While no host of the organization runs the new version, one host at a
 *   time; after one has, `MAX_IN_FLIGHT`. A build that cannot start therefore reaches one
 *   machine, which rolls itself back.
 * - TWO FAILURES STOP THE VERSION. After `MAX_FAILURES` hosts report `failed` or
 *   `rolledBack` for a version, it is no longer sent automatically. A fixed release has a
 *   new version and starts again. A host that kept its sessions instead (`keptSessions`), or
 *   whose own files or service stood in the way (`hostFault`), is not one of them: two such
 *   hosts would hold the version back from all the others.
 * - A HOST THAT FAILED A VERSION IS NOT SENT IT AGAIN, and neither is one whose update never
 *   reported back within `AUTO_UPDATE_TIMEOUT_MS`. Retrying on every reconnect would restart
 *   its terminals over and over for the same result. Updating it by hand still works.
 * - A DOWNLOAD THAT FAILED IS NEITHER. It is not counted against the version, and the host is
 *   sent it again after `DOWNLOAD_RETRY_MS`. Two hosts that asked while the web server was still
 *   starting held the version back from every host before.
 *
 * The slots live in this process, which is the one holding the host's socket: a replica
 * acts only for hosts connected to it (`registry.isConnected`).
 */
export class AgentAutoUpdateService {
  private readonly logger = new ProductLogger(AgentAutoUpdateService.name);
  private readonly inFlight = new Map<string, InFlight>();
  private readonly waiting = new Set<string>();
  /** Failures per organization and version, keyed `${organizationId} ${version}`. */
  private readonly failures = new Map<string, number>();
  /** Hosts whose update of a version never reported back, keyed `${hostId} ${version}`. */
  private readonly silent = new Set<string>();
  /** Keyed `${hostId} ${version}`. */
  private readonly undelivered = new Map<string, Undelivered>();
  private chain: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly hosts: HostsService,
    private readonly registry: AgentRegistryService,
    private readonly releases: AgentReleaseService,
    private readonly updates: AgentUpdateService,
    private readonly settings: FleetSettingsService,
    private readonly now: () => number = Date.now,
  ) {}

  /** Reacts to `host.hello` and `host.update` notices. */
  handleEvent(event: unknown): void {
    if (typeof event !== "object" || event === null) return;
    const { type, hostId } = event as { type?: unknown; hostId?: unknown };
    if ((type === "host.hello" || type === "host.update") && typeof hostId === "string") this.schedule(hostId, type === "host.update");
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      for (const hostId of this.registry.connectedHostIds()) this.schedule(hostId);
    }, AUTO_UPDATE_SWEEP_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Resolves once no check is left, including the ones a finished check scheduled. */
  async idle(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.chain;
      await current;
    } while (current !== this.chain);
  }

  /** Checks run one at a time, so two hellos cannot both take the last slot. */
  private schedule(hostId: string, reported = false): void {
    this.chain = this.chain
      .then(() => this.check(hostId, reported))
      .catch((error: unknown) => {
        this.logger.warn(`Check automatic agent update failed host=${hostId}: ${String(error)}`);
      });
  }

  /** `reported`: the host sent an update's progress, rather than said hello. */
  private async check(hostId: string, reported: boolean): Promise<void> {
    const host = await this.hosts.getById(hostId);
    const running = this.inFlight.get(hostId);
    if (running) {
      const status = host?.lastUpdate && host.lastUpdate.commandId !== running.before ? host.lastUpdate : null;
      const finished = !host || host.agentVersion === running.version || (status !== null && FAILED.has(status.phase));
      const expired = this.now() - running.startedAt > AUTO_UPDATE_TIMEOUT_MS;
      if (!finished && !expired) return;
      this.inFlight.delete(hostId);
      const failed = Boolean(host) && host?.agentVersion !== running.version;
      if (failed) {
        if (expired && !(status !== null && FAILED.has(status.phase))) this.silent.add(`${hostId} ${running.version}`);
        const key = `${running.organizationId} ${running.version}`;
        const count = (this.failures.get(key) ?? 0) + (keptSessions(status) || hostFault(status) || this.notDownloaded(hostId, status) ? 0 : 1);
        this.failures.set(key, count);
        this.logger.warn(
          `Automatic agent update did not finish host=${hostId} version=${running.version} ` +
            `phase=${status?.phase ?? "none"} failures=${count}`,
        );
      }
      for (const waiting of [...this.waiting]) {
        this.waiting.delete(waiting);
        if (waiting !== hostId) this.schedule(waiting);
      }
      // The slot goes to the hosts that were waiting, not straight back to this one.
      if (failed) return;
    }
    if (!host || !host.enabled || !this.registry.isConnected(hostId)) return;
    // A desktop-shared row's agent is the desktop's server link: the desktop app updates it.
    if ((await this.hosts.desktopShared([hostId])).has(hostId)) return;

    const settings = await this.settings.resolve(host.organizationId);
    if (!settings.agentAutoUpdate) return;

    const latest = this.releases.latestFor(host.os, host.arch);
    if (!latest) return;
    const order = compareVersionStrings(host.agentVersion ?? "", latest);
    if (order === null || order >= 0) return;

    const status = host.lastUpdate ?? null;
    // ⚠ FRAMES ARE HANDLED AT ONCE (`AgentIngestService.handle`): an agent that just updated says hello and reports `done`
    // together, and the report can be stored first, beside the version from before. Its hello looks again.
    if (reported && status?.phase === "done" && status.targetVersion === latest) return;
    // Somebody's update is already on its way, by hand or from an earlier check.
    if (status !== null && RUNNING.has(status.phase) && !this.inFlight.has(hostId)) return;
    if (status !== null && FAILED.has(status.phase) && status.targetVersion === latest) {
      const failed = this.notDownloaded(hostId, status);
      if (!failed || this.now() < failed.next) return;
    }
    if (this.silent.has(`${hostId} ${latest}`)) return;
    if ((this.failures.get(`${host.organizationId} ${latest}`) ?? 0) >= MAX_FAILURES) return;

    const canaries = await this.hosts.countAtAgentVersion(host.organizationId, latest);
    const limit = canaries > 0 ? MAX_IN_FLIGHT : 1;
    let busy = 0;
    for (const entry of this.inFlight.values()) {
      if (entry.organizationId === host.organizationId && entry.version === latest) busy += 1;
    }
    if (busy >= limit) {
      this.waiting.add(hostId);
      return;
    }

    this.inFlight.set(hostId, { organizationId: host.organizationId, version: latest, startedAt: this.now(), before: status?.commandId ?? null });
    try {
      await this.updates.updateHost(host.organizationId, hostId, { version: latest });
      this.logger.log(`Started automatic agent update host=${hostId} from=${host.agentVersion} to=${latest}`);
    } catch (error) {
      this.inFlight.delete(hostId);
      this.logger.warn(`Start automatic agent update failed host=${hostId} version=${latest}: ${String(error)}`);
    }
  }

  /** What is known of a failed download, with a new one counted; null for any other outcome. */
  private notDownloaded(hostId: string, status: UpdateStatus | null): Undelivered | null {
    if (status?.phase !== "failed" || !status.targetVersion) return null;
    const key = `${hostId} ${status.targetVersion}`;
    const before = this.undelivered.get(key);
    if (status.code !== NOT_DOWNLOADED && !(status.code === TRIED_TOO_OFTEN && before)) return null;
    if (before?.commandId === status.commandId) return before;
    const tries = (before?.tries ?? 0) + 1;
    const pause = DOWNLOAD_RETRY_MS[tries - 1];
    const failed: Undelivered = { commandId: status.commandId, tries, next: pause === undefined ? Infinity : this.now() + pause };
    this.undelivered.set(key, failed);
    this.logger.warn(
      `Agent did not download its update host=${hostId} version=${status.targetVersion} tries=${tries} ` +
        `${pause === undefined ? "not sent again automatically" : `sent again in ${pause / 60_000} min`}: ${status.message}`,
    );
    return failed;
  }
}
