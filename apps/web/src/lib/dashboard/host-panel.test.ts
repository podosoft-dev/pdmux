import { describe, expect, it } from "vitest";
import { defaultLayout, type TerminalLayout } from "@pdmux/core";
import { focusedHostId, panelHostId, panelSummary } from "./host-panel";

const grid = (focusId: string | null): TerminalLayout => ({
  ...defaultLayout(),
  slots: [
    { id: "s0", hostId: "build", session: "a" },
    null,
    { id: "s2", hostId: "web", session: "b" },
  ] as TerminalLayout["slots"],
  focusId,
});

describe("[TC-PDWEB-067] host panel selection", () => {
  it("follows the focused pane's host", () => {
    expect(focusedHostId(grid("s2"))).toBe("web");
    expect(panelHostId(null, grid("s0"))).toBe("build");
    expect(panelHostId(null, grid(null))).toBeNull();
  });

  it("lets a host clicked in the column win until a pane takes the focus", () => {
    const pick = { hostId: "db", focusId: "s0" };
    expect(panelHostId(pick, grid("s0"))).toBe("db");
    expect(panelHostId(pick, grid("s2"))).toBe("web");
  });

  it("keeps the pick when the focus moves to a cell with no host", () => {
    expect(panelHostId({ hostId: "db", focusId: "s0" }, grid("missing"))).toBe("db");
  });
});

describe("[TC-PDWEB-067] host panel summary", () => {
  it("rounds CPU and MEM and leaves out what is unknown", () => {
    expect(panelSummary({ cpuPct: 17.4, memPct: 32.6 })).toBe("CPU 17% · MEM 33%");
    expect(panelSummary({ cpuPct: null, memPct: 5 })).toBe("MEM 5%");
    expect(panelSummary({})).toBeNull();
  });
});
