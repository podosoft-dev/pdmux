import { ProductLogger } from "../logging/product-logger";
import { Repository } from "typeorm";
import { FleetSetting } from "./fleet-setting.entity";
import {
  encodeSetting,
  FLEET_SETTING_KEYS,
  resolveFleetSettings,
  type FleetSettings,
} from "./fleet-settings";

/**
 * Notified after a write, so the agents already connected in that scope can be
 * retuned now instead of on their next reconnect.
 *
 * Set once at startup by the agents side — the same late binding
 * `HostsService.setConnectedProbe` uses, and for the same reason: the pusher
 * depends on this service, so importing it here would be a circular provider.
 */
export type FleetSettingsChangeListener = (organizationId: string) => Promise<void> | void;

export class FleetSettingsService {
  private readonly logger = new ProductLogger(FleetSettingsService.name);
  private changeListener: FleetSettingsChangeListener = () => {};
  private pausedListener: FleetSettingsChangeListener = () => {};
  private resumedListener: FleetSettingsChangeListener = () => {};
  private runLimitListener: FleetSettingsChangeListener = () => {};

  constructor(
    private readonly repo: Repository<FleetSetting>,
    private readonly now: () => number = Date.now,
  ) {}

  /** Called once by the agent config pusher at startup (avoids a circular provider). */
  setChangeListener(listener: FleetSettingsChangeListener): void {
    this.changeListener = listener;
  }

  /** Called once by the workflows: the time limits of what waits stand still from here on. */
  onAutomationPaused(listener: FleetSettingsChangeListener): void {
    this.pausedListener = listener;
  }

  /** Called once by the workflows: what stood still while the organization's automation was paused may go on. */
  onAutomationResumed(listener: FleetSettingsChangeListener): void {
    this.resumedListener = listener;
  }

  /** Called once by the workflows: runs that waited at the organization's old limit may start. */
  onRunLimitRaised(listener: FleetSettingsChangeListener): void {
    this.runLimitListener = listener;
  }

  async resolve(organizationId: string): Promise<FleetSettings> {
    const rows = await this.repo.find({ where: { organizationId } });
    return resolveFleetSettings(rows);
  }

  /** When each setting last became another value, in ms; one that never did since that is kept has no entry. */
  async changedAt(organizationId: string): Promise<ReadonlyMap<string, number>> {
    const rows = await this.repo.find({ where: { organizationId } });
    return new Map(rows.flatMap((row) => (row.changedAt ? [[row.key, row.changedAt.getTime()] as const] : [])));
  }

  /** Upsert only the keys present in `update`; unknown keys are dropped. */
  async update(organizationId: string, update: Partial<FleetSettings>): Promise<FleetSettings> {
    const before = await this.resolve(organizationId);
    const switched = update.automationPaused !== undefined && before.automationPaused !== update.automationPaused;
    for (const key of FLEET_SETTING_KEYS) {
      const next = update[key];
      if (next === undefined) continue;
      const value = encodeSetting(key, next);
      await this.repo.upsert(
        { organizationId, key, value, ...(value === encodeSetting(key, before[key]) ? {} : { changedAt: new Date(this.now()) }) },
        ["organizationId", "key"],
      );
    }
    const settings = await this.resolve(organizationId);
    // First, as the push takes a moment for every connected host.
    if (switched) await this.notify("Wake workflow steps", settings.automationPaused ? this.pausedListener : this.resumedListener, organizationId);
    if (settings.workflowRunsPerOwner > before.workflowRunsPerOwner) await this.notify("Wake workflow runs", this.runLimitListener, organizationId);
    await this.notify("Config push", this.changeListener, organizationId);
    return settings;
  }

  /**
   * ⚠ THE SAVE IS THE THING THAT SUCCEEDED. The rows are already written when this
   * runs, so a socket that closed mid-push must not turn a completed settings edit
   * into a 5xx the operator reads as "it did not save". Every failure is logged and
   * swallowed here; an agent that missed the frame still gets the new config in its
   * `welcome`.
   */
  private async notify(what: string, listener: FleetSettingsChangeListener, organizationId: string): Promise<void> {
    try {
      await listener(organizationId);
    } catch (error) {
      this.logger.warn(`${what} after a settings change failed scope=${organizationId}: ${String(error)}`);
    }
  }
}
