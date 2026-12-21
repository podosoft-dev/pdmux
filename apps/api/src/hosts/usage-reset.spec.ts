import { describe, expect, it } from "bun:test";
import { heartbeatSchema } from "@pdmux/protocol";

import { usageReport } from "../mcp/host-reports";
import { SessionNotices } from "../notifications/session-notices";
import type { PdmuxNotice } from "../notifications/pdmux-notices";
import { HostAiFacts } from "./host-ai-facts";

/**
 * What the server makes of an account whose windows have all reset: a row with `resetAt`, no
 * windows and usually no process. An agent from before that field sent no such row.
 */
const NOW = Date.parse("2026-12-20T06:00:00Z");
const nowSec = NOW / 1000;
const DAY = 86_400;

const usage = heartbeatSchema.parse({
  ts: nowSec,
  usage: [{ provider: "claude", account: "work", processes: 0, ts: nowSec - 4 * DAY, windows: [], resetAt: nowSec - DAY }],
}).usage;

describe("[TC-PDAGENT-547] a usage row whose windows have all reset", () => {
  it("[TC-PDAGENT-547] is a budget without windows in host_usage, dated by its measurement, that says when they reset", () => {
    const report = usageReport({ online: true, lastSeenAt: null, sessions: [], usage }, NOW);
    expect(report.agents).toEqual([{ provider: "claude", processes: 0, reportedAt: "2026-12-16T06:00:00.000Z", windows: [], allResetAt: "2026-12-19T06:00:00.000Z" }]);
  });

  it("[TC-PDAGENT-547] announces nothing, whatever the threshold", async () => {
    const sent: PdmuxNotice[] = [];
    const notices = new SessionNotices({ emit: async (notice) => { sent.push(notice); } }, { usagePct: 1, now: () => NOW });
    await notices.noteHeartbeat({ id: "h1", label: "build-1" }, [], usage);
    expect(sent).toEqual([]);
  });

  it("[TC-PDAGENT-547] still names the account its source named", () => {
    const facts = new HostAiFacts();
    facts.noteUsage("h1", usage);
    expect(facts.accountOf("h1", "claude")).toBe("work");
  });
});
