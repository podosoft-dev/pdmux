import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const page = vi.hoisted(() => ({ data: { locale: "en" } as { locale?: string } }));
vi.mock("$app/state", () => ({ page }));

import { formatDateTime } from "../src/lib/i18n/index";
import { site } from "../src/lib/site.svelte";
import { siteDateFormat } from "../src/lib/site-time";
import { formatFlowClock, formatFlowDateTime } from "../src/lib/workflows/time";

const AT = "2026-12-12T09:53:53Z"; // 18:53 in Seoul, 09:53 in UTC
const realZone = process.env.TZ;

describe("[TC-PDWEB-119] every date in the app follows the site's timezone", () => {
  beforeEach(() => {
    process.env.TZ = "UTC"; // the browser's zone is not the site's
    site.init({ timezone: "Asia/Seoul" });
    page.data = { locale: "en" };
  });
  afterEach(() => {
    if (realZone === undefined) delete process.env.TZ;
    else process.env.TZ = realZone;
  });

  it("a workflow time and the shared helper agree on the same instant", () => {
    expect(formatFlowDateTime(AT, "en")).toBe(formatDateTime(AT));
    expect(formatFlowDateTime(AT, "en")).toContain("6:53");
    expect(formatFlowDateTime(AT, "en")).not.toContain("9:53");
  });

  it("the run clock and the dock's compact formats use the same zone", () => {
    expect(formatFlowClock(AT, "en")).toContain("06:53");
    expect(siteDateFormat("en", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(AT))).toBe("18:53");
  });
});
