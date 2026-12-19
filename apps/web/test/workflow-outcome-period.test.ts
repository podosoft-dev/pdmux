import { afterEach, describe, expect, it, vi } from "vitest";
import { fmt } from "../src/lib/i18n/index";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { judgeCostText, outcomesFor, parsePeriod, PERIOD_STORAGE_KEY, readPeriod, typicalText, writePeriod } from "../src/lib/workflows/outcome-period";
import type { WorkflowOutcomes } from "../src/lib/workflows/types";

const none = (days: 1 | 7 | 30): WorkflowOutcomes => ({ days, succeeded: 0, failed: 0, cancelled: 0, handedOver: 0, medianDurationMs: null });

/** This device's storage, as the browser keeps it: strings only. */
const stored = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, String(value)) });

describe("[TC-PDWEB-352] the workflow list's period and typical time, without a browser", () => {
  afterEach(() => stored.clear());

  it("takes 1, 7 or 30 and falls back to 7 for anything else, remembered or not", () => {
    expect([parsePeriod("1"), parsePeriod("30"), parsePeriod(7)]).toEqual([1, 30, 7]);
    for (const bad of [null, "", "14", "1e1", "30.0", " 1", 0, -1, "week"]) expect(parsePeriod(bad)).toBe(7);
    writePeriod(30);
    expect(stored.get(PERIOD_STORAGE_KEY)).toBe("30");
    expect(readPeriod()).toBe(30);
    stored.set(PERIOD_STORAGE_KEY, "365");
    expect(readPeriod()).toBe(7);
  });

  it("never draws another period's numbers under the chosen one", () => {
    const week = { ...none(7), succeeded: 4 };
    const month = { ...none(30), succeeded: 9 };
    expect(outcomesFor(7, week, undefined)).toBe(week);
    expect(outcomesFor(30, week, month)).toBe(month);
    // Switched to 1 day while the 30-day numbers are still held, and the list was read over 7: nothing yet.
    expect(outcomesFor(1, week, month)).toBeUndefined();
  });

  it("says typically and the time, no run ended when none did, and nothing when only cancelled runs ended", () => {
    const koCopy = ko.workflows.outcomes;
    const enCopy = en.workflows.outcomes;
    const timed = { ...none(7), succeeded: 2, medianDurationMs: 125_400 };
    expect(typicalText(timed, koCopy, ko.workflows.elapsed)).toBe(fmt(koCopy.typical, { time: fmt(ko.workflows.elapsed.minutes, { m: 2, s: "05" }) }));
    expect(typicalText(timed, enCopy, en.workflows.elapsed)).toMatch(/^typically 2/);
    expect(typicalText(none(7), koCopy, ko.workflows.elapsed)).toBe(koCopy.noEnded);
    expect(typicalText({ ...none(7), cancelled: 1 }, koCopy, ko.workflows.elapsed)).toBeNull();
    // Not the statistics word on the row, in either language (the Korean one written as code points).
    expect(`${koCopy.typical} ${enCopy.typical}`).not.toMatch(/\uC911\uC559\uAC12|median/i);
  });
});

describe("[TC-PDWEB-353] a run's AI decision cost, without a browser", () => {
  it("is a dollar amount when a step reported one, and nothing when none did", () => {
    expect(judgeCostText(0.0423, "en")).toBe("$0.0423");
    expect(judgeCostText(1.5, "en")).toBe("$1.50");
    expect(judgeCostText(0, "en")).toBe("$0.00");
    expect(judgeCostText(0.31, "ko")).toBe("$0.31");
    for (const absent of [null, undefined, Number.NaN, -1]) expect(judgeCostText(absent, "en")).toBeNull();
  });
});
