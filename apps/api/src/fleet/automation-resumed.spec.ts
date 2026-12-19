import { describe, expect, it } from "bun:test";

import { FakeRepository } from "../testing/fake-repository";
import type { FleetSetting } from "./fleet-setting.entity";
import { FleetSettingsService } from "./fleet-settings.service";

describe("turning an organization's automation on again", () => {
  it("[TC-PDAUTO-431] is told once, after it is written, and only where it was off", async () => {
    const settings = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
    const told: string[] = [];
    settings.onAutomationResumed(async (organizationId) => {
      told.push(`${organizationId}:${(await settings.resolve(organizationId)).automationPaused}`);
    });
    for (const automationPaused of [false, true, true, false, false]) await settings.update("a", { automationPaused });
    await settings.update("a", { metricRetentionDays: 7 });
    await settings.update("b", { automationPaused: true });
    await settings.update("b", { metricRetentionDays: 7 });
    expect(told).toEqual(["a:false"]);
  });

  it("[TC-PDAUTO-431] a listener that fails does not undo the change, and the agents still hear of it", async () => {
    const settings = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
    let pushed = 0;
    settings.setChangeListener(() => { pushed++; });
    settings.onAutomationResumed(() => { throw new Error("The queue is away"); });
    await settings.update("a", { automationPaused: true });
    expect((await settings.update("a", { automationPaused: false })).automationPaused).toBe(false);
    expect(pushed).toBe(2);
  });
});

describe("pausing an organization's automation", () => {
  it("[TC-PDAUTO-457] is told once, after it is written, and only where it was on", async () => {
    const settings = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
    const told: string[] = [];
    settings.onAutomationPaused(async (organizationId) => {
      told.push(`${organizationId}:${(await settings.resolve(organizationId)).automationPaused}`);
    });
    for (const automationPaused of [false, true, true, false, false]) await settings.update("a", { automationPaused });
    await settings.update("a", { metricRetentionDays: 7 });
    expect(told).toEqual(["a:true"]);
  });
});
