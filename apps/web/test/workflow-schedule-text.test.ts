import type { ProgramCaps } from "@pdmux/core";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("$app/state", () => ({ page: { data: { locale: "en" } } }));
import { site } from "../src/lib/site.svelte";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { nodeFields, nodeSummary } from "../src/lib/workflows/node-form";
import { catalogOf, modelChoices } from "../src/lib/workflows/programs";
import { describeShape, scheduleSummary } from "../src/lib/workflows/schedule-text";
import { formatFlowDateTime, storedScheduleConfig } from "../src/lib/workflows/time";

/** Make this runtime report `zone` as the browser's, as a person in that zone has it. */
function browserIn(zone: string): void {
  const real = Intl.DateTimeFormat.prototype.resolvedOptions;
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...real.call(this), timeZone: zone };
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const en = english.workflows.schedule;
const ko = korean.workflows.schedule;

describe("[TC-PDFLOW-025] a schedule reads as a sentence, not a cron", () => {
  it("every shape the builder draws has a sentence in both languages", () => {
    expect(describeShape({ kind: "minutes", every: 15, start: 0 }, en, "en")).toBe("Every 15 minutes");
    expect(describeShape({ kind: "hours", every: 1, start: 0, minute: 5 }, en, "en")).toBe("Every hour at :05");
    expect(describeShape({ kind: "daily", hour: 9, minute: 0 }, en, "en")).toBe("Every day at 9:00 AM");
    expect(describeShape({ kind: "weekdays", hour: 18, minute: 30 }, ko, "ko")).toBe("평일 오후 6:30");
    expect(describeShape({ kind: "weekly", days: [1, 3], hour: 9, minute: 0 }, ko, "ko")).toBe("매주 월, 수 오전 9:00");
    expect(describeShape({ kind: "monthly", day: 1, hour: 9, minute: 0 }, ko, "ko")).toBe("매월 1일 오전 9:00");
  });

  it("the node card says the sentence, with no cron and no zone", () => {
    browserIn("Asia/Seoul");
    const node = { id: "start", type: "trigger.schedule", config: { cron: "0 0 * * 1-5", timezone: "UTC" }, position: { x: 0, y: 0 } };
    const summary = nodeSummary(node, korean.workflows, "ko");
    expect(summary).toBe("평일 오전 9:00");
    expect(summary).not.toMatch(/UTC|\*/);
    // The editor writes the timezone with the cron, so the form has no field for it.
    expect(nodeFields("trigger.schedule").map((spec) => [spec.name, spec.widget])).toEqual([["cron", "schedule"], ["fill", "switch"]]);
  });

  it("a cron the builder cannot draw still reads as words", () => {
    browserIn("UTC");
    expect(scheduleSummary({ cron: "0,30 9 * * 1,3", timezone: "UTC" }, en, "en")).toBe("Mon, Wed, 9:00 AM, 9:30 AM");
    expect(scheduleSummary({ cron: "not a cron" }, en, "en")).toBe("Cron: not a cron");
  });
});

describe("[TC-PDFLOW-026] schedules and times are in the browser's zone, stored in UTC", () => {
  it("a weekday morning made in Seoul is stored in UTC, on the day before", () => {
    browserIn("Asia/Seoul");
    expect(storedScheduleConfig({ kind: "weekly", days: [1], hour: 8, minute: 0 })).toEqual({ cron: "0 23 * * 0", timezone: "UTC" });
    expect(scheduleSummary({ cron: "0 23 * * 0", timezone: "UTC" }, en, "en")).toBe("Every Mon at 8:00 AM");
  });

  it("a schedule that cannot move to UTC exactly keeps its zone and says which", () => {
    browserIn("Asia/Seoul");
    // New York's offset is read at "now"; pin it to winter (UTC-5).
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:00:00Z") });
    // 11:00 on the 28th in New York is past midnight on the 29th in Seoul, a day not every month has.
    const kept = { cron: "0 11 28 * *", timezone: "America/New_York" };
    expect(scheduleSummary(kept, en, "en")).toBe("Monthly on day 28 at 11:00 AM (America/New_York time)");
    // The same time on the 1st crosses to the 2nd, which every month has, so it is shown in Seoul.
    expect(scheduleSummary({ cron: "0 11 1 * *", timezone: "America/New_York" }, en, "en")).toMatch(/^Monthly on day 2 at 1:00 AM$/);
  });

  it("run times print in the site's zone with no zone label", () => {
    site.init({ timezone: "Asia/Seoul" });
    const text = formatFlowDateTime("2026-12-10T00:00:00Z", "en");
    expect(text).toContain("9:00:00 AM");
    expect(text).not.toMatch(/UTC|GMT/);
  });
});

describe("[TC-PDFLOW-028] model suggestions and the catalog's fallback", () => {
  const claude = catalogOf(null).find((program) => program.id === "claude") as ProgramCaps;

  it("without a loaded catalog the built-in programs are offered with what they take", () => {
    expect(catalogOf(null).map((program) => program.id)).toEqual(["claude", "codex", "opencode", "gemini"]);
    expect(claude).toMatchObject({ source: "builtin", model: true, effort: true });
  });

  it("suggests the program's models, then the ones its hosts listed, once each", () => {
    const hosts = [
      { id: "a", label: "a", tags: [], aiPrograms: { programs: [{ id: "claude", models: ["opus", "claude-opus-4-1"] }, { id: "codex", models: ["gpt-5"] }] } },
      { id: "b", label: "b", tags: [], aiPrograms: null },
    ];
    expect(modelChoices(claude, hosts)).toEqual(["sonnet", "opus", "haiku", "claude-opus-4-1"]);
    expect(modelChoices(undefined, hosts)).toEqual([]);
  });
});
