import { describe, expect, it } from "bun:test";
import { agentDownstreamSchema } from "@pdmux/protocol";

import { dispatchFrame } from "../automation/session-dispatch.service";
import type { SessionDispatch } from "../automation/session-dispatch.entity";
import { AGENT_FLOOR, dispatchFloor, sentPermissionMode } from "./agent-floor";

/** A start in `mode`, as the dispatch table holds it. */
function startRow(mode: "cli" | "default" | "auto"): SessionDispatch {
  return {
    id: "6a1f1a1e-0f3c-4b0e-9f6e-3d2a1b0c9d8e",
    backend: "tmux",
    sessionKey: "$1",
    action: "start",
    request: { program: "claude", permissionMode: mode },
  } as SessionDispatch;
}

function sentMode(mode: "cli" | "default" | "auto", agentVersion: string | null): string {
  const frame = agentDownstreamSchema.parse(dispatchFrame(startRow(mode), 1000, false, agentVersion));
  if (frame.type !== "dispatch") throw new Error("not a dispatch");
  return frame.dispatch.permissionMode;
}

describe("[TC-PDAUTO-292] a start that follows the CLI's settings", () => {
  it("[TC-PDAUTO-292] goes as cli to an agent that knows it, and as default, which it starts bare, to an older one", () => {
    expect(AGENT_FLOOR.cliMode).toBe("0.1.52-0");
    expect(sentMode("cli", "0.1.52")).toBe("cli");
    expect(sentMode("cli", "0.1.52-dev.3+gabc")).toBe("cli");
    for (const older of ["0.1.51", "0.1.47", null]) expect(sentMode("cli", older)).toBe("default");
    // The other modes go as they are, whatever the version.
    expect(sentMode("default", null)).toBe("default");
    expect(sentMode("auto", "0.1.51")).toBe("auto");
    expect(sentPermissionMode(undefined, "0.1.52")).toBe("default");
  });

  it("[TC-PDAUTO-292] is never refused as too old: the older agent gets the mode it starts with no flag", () => {
    expect(dispatchFloor("start", { permissionMode: "cli" })).toBeNull();
  });
});
