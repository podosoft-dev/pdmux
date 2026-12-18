import { describe, expect, it } from "bun:test";

import { AGENT_FLOOR, agentAtLeast, agentTooOldMessage, dispatchFloor, type AgentFloor } from "./agent-floor";

describe("[TC-PDFLOW-063] a host below a step's agent floor fails at once", () => {
  const floors = Object.keys(AGENT_FLOOR) as AgentFloor[];

  it("refuses an older, an unknown or an unreadable version for every floor", () => {
    for (const floor of floors) {
      for (const version of ["0.1.46", "0.1.46-dev.9+gabc1234", null, "", "not a version"]) {
        expect({ floor, version, ok: agentAtLeast(version, floor) }).toEqual({ floor, version, ok: false });
      }
    }
  });

  it("takes the release, a development build or a release candidate of it, and anything newer", () => {
    for (const floor of floors) {
      const release = AGENT_FLOOR[floor].replace(/-0$/, "");
      for (const version of [release, `${release}-dev.3+g1a2b3c`, `${release}-rc.1`, "0.1.52", "0.2.0"]) {
        expect({ floor, version, ok: agentAtLeast(version, floor) }).toEqual({ floor, version, ok: true });
      }
    }
  });

  it("names a release in its message, and maps each dispatch to its floor", () => {
    for (const floor of floors) expect(agentTooOldMessage(floor)).toContain(`needs agent ${AGENT_FLOOR[floor].replace(/-0$/, "")} or newer`);
    expect(dispatchFloor("keys", {})).toBe("dispatchKeys");
    expect(dispatchFloor("interrupt", {})).toBe("dispatchKeys");
    expect(dispatchFloor("start", { permissionMode: "plan" })).toBe("planMode");
    expect(dispatchFloor("start", { permissionMode: "bypass" })).toBeNull();
    // [TC-PDFLOW-071] plan first with bypass on offer is newer than plan mode.
    expect(dispatchFloor("start", { permissionMode: "planBypass" })).toBe("planBypassMode");
    expect([agentAtLeast("0.1.47", "planBypassMode"), agentAtLeast("0.1.48-dev.1+gabc", "planBypassMode")]).toEqual([false, true]);
    expect(dispatchFloor("send", {})).toBeNull();
  });
});
