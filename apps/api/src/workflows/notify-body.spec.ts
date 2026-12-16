import { afterEach, describe, expect, it, spyOn } from "bun:test";

import { ProductLogger } from "../logging/product-logger";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import { NOTIFY_BODY_KEPT } from "./notify-body";
import { runForReadKey } from "./run-redaction";
import type { WorkflowNotice } from "./workflow-engine";

afterEach(cleanEngineRuns);

const EMOJI = "\u{1F600}";
const tell = (message: string): Json => flow([{ id: "tell", type: "notify", config: { title: "Done", message } }], [["start", "tell"]]);
/** A message is saved short; a long one comes from what a command printed, as it does in a real run. */
const tellWhatItPrinted = (): Json => flow(
  [
    { id: "check", type: "host.exec", config: { hostId: HOST, command: "check" } },
    { id: "more", type: "host.exec", config: { hostId: HOST, command: "more" } },
    { id: "tell", type: "notify", config: { title: "Done", message: "{{ nodes.check.output.stdout }}{{ nodes.more.output.stdout }}" } },
  ],
  [["start", "check"], ["check", "more"], ["more", "tell"]],
);
type Audit = (entry: Record<string, unknown>) => void;

/** An engine whose notifications are kept, and whose audit entries are too. */
async function heard(): Promise<EngineRun & { notices: WorkflowNotice[]; audits: unknown[] }> {
  const audits: unknown[] = [];
  const e = await engineRun({ audit: ((entry: Record<string, unknown>) => { audits.push(entry); }) as Audit as never });
  const notices: WorkflowNotice[] = [];
  e.engine.setPorts({ notifier: { notify: async (notice) => { notices.push(notice); } } });
  return Object.assign(e, { notices, audits });
}

const outputOf = async (e: EngineRun, runId: string): Promise<Record<string, unknown> | null> => (await e.steps(runId)).get("tell")?.output ?? null;

describe("[TC-PDNOTIFY-060] the body a notify step sent is kept in its output, cut at 16384 characters", () => {
  it("[TC-PDNOTIFY-060] keeps a short body whole and says nothing of a cut", async (): Promise<void> => {
    const e = await heard();
    const run = await e.start(tell("All\nfine"));
    expect(await outputOf(e, run.id)).toEqual({ title: "Done", message: "All\nfine" });
    // A step with no message is as it was: the title only.
    const bare = await e.start(flow([{ id: "tell", type: "notify", config: { title: "Done" } }], [["start", "tell"]]));
    expect(await outputOf(e, bare.id)).toEqual({ title: "Done" });
  });

  it("[TC-PDNOTIFY-060] cuts a longer body by code points, with an emoji at the cut, and marks it", async (): Promise<void> => {
    const e = await heard();
    // Each command's output is kept to less than the body is, so it takes two to pass the limit; the emoji is the last character that fits.
    const first = "b".repeat(10_000);
    const second = `${"c".repeat(NOTIFY_BODY_KEPT - 10_001)}${EMOJI}${EMOJI}rest`;
    const body = `${first}${second}`;
    e.answers.set("check", { stdout: first });
    e.answers.set("more", { stdout: second });
    const run = await e.start(tellWhatItPrinted());
    expect(run.status).toBe("succeeded");
    const output = await outputOf(e, run.id);
    expect(output?.truncated).toBe(true);
    const kept = String(output?.message);
    expect(Array.from(kept)).toHaveLength(NOTIFY_BODY_KEPT);
    expect(kept.endsWith(EMOJI)).toBe(true);
    // What the notifier was given is the whole body: only the record is cut.
    expect(e.notices[0]?.message).toBe(body);
  });
});

describe("[TC-PDNOTIFY-061] a read-tier key never sees the body a notify step sent", () => {
  it("[TC-PDNOTIFY-061] gets the run's steps without any output, and the body is in the run for those who may read it", async (): Promise<void> => {
    const e = await heard();
    const secret = "the body says SECRET-TOKEN-42";
    const run = await e.start(tell(secret));
    const full = await e.service.getRun(ORG, run.id, OWNER);
    expect(JSON.stringify(full.steps)).toContain(secret);
    const read = runForReadKey(full);
    expect(JSON.stringify(read)).not.toContain(secret);
    expect(read.steps.every((step) => step.output === null)).toBe(true);
  });
});

describe("[TC-PDNOTIFY-062] the body is in no audit entry and no log line", () => {
  it("[TC-PDNOTIFY-062] leaves it out of everything the engine audits and logs while the step runs", async (): Promise<void> => {
    const lines: string[] = [];
    const spies = (["log", "warn", "error", "debug"] as const).map((level) => spyOn(ProductLogger.prototype, level).mockImplementation((line: string) => { lines.push(line); }));
    try {
      const e = await heard();
      const body = "the body says SECRET-TOKEN-43";
      const run = await e.start(tell(body));
      expect(run.status).toBe("succeeded");
      expect(JSON.stringify(e.audits)).not.toContain("SECRET-TOKEN-43");
      expect(lines.join("\n")).not.toContain("SECRET-TOKEN-43");
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("[TC-PDNOTIFY-063] a dry run's notify step still sends nothing and says only what it would send", () => {
  it("[TC-PDNOTIFY-063] answers with `wouldSend` and no sent body, and the notifier is not reached", async (): Promise<void> => {
    const e = await heard();
    const run = await e.start(tell("dry body"), {}, { dryRun: true });
    const output = await outputOf(e, run.id);
    expect(e.notices).toEqual([]);
    expect(output).toMatchObject({ title: "Done", sent: false, wouldSend: { kind: "notify", message: "dry body" } });
    expect(output).not.toHaveProperty("message");
  });
});
