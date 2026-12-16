import { afterEach, describe, expect, it } from "bun:test";

import type { IssueSaved } from "@pdmux/core";

import { removeSavedFiles } from "../issue-trackers/issue-save-remove";
import { cleanEngineRuns, flow, HOST, ORG, OWNER, type Json } from "./engine-run.fixture";
import { BUILD, reads, saveFlow, saving, type SaveFlow } from "./issue-save.fixture";
import { SavedFilesLook } from "./saved-files";
import { FLOW_SAVED_JOB } from "./workflow-engine";
import { WorkflowRun, WorkflowStep } from "./workflow.entity";

afterEach(cleanEngineRuns);

const MIN = 60_000;
const HOUR = 60 * MIN;
const KEEP = { folder: "work/one", attachments: true, keep: "untilSucceeded" };
const command = (id: string): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id } });

async function attached(): Promise<SaveFlow> {
  const e = await saveFlow();
  e.attach("log.txt", "a log");
  e.attach("shot.txt", "a longer shot");
  return e;
}
/** What the audit says of removals: ids and counts, never a folder or a name. */
const told = (e: SaveFlow): Array<[string, unknown]> => e.audits.filter((entry) => entry.action.startsWith("workflow.saved.")).map((entry) => [entry.action, entry.metadata]);

describe("[TC-PDFLOW-826] a run that succeeded removes what it saved", () => {
  it("[TC-PDFLOW-826] each file by its name, then the folders that are empty, and says so", async () => {
    const e = await attached();
    e.host.put("work/notes.md", "mine");
    const run = await e.start(saving(KEEP));
    expect(run.status).toBe("succeeded");
    expect([e.host.files(), e.host.folders()]).toEqual([["work/notes.md"], ["work"]]);
    // ⚠ NEVER A WHOLE FOLDER: every request names one file, or a folder that must be empty.
    expect(e.host.removed.every((each) => !each.recursive)).toBe(true);
    const saved = await e.saved(run.id);
    expect(saved).toMatchObject({ folder: "work/one", keep: "untilSucceeded", removed: true });
    expect(saved).not.toHaveProperty("folderKept");
    const step = (await e.steps(run.id)).get("read");
    expect(told(e)).toEqual([["workflow.saved.removed", { workflowId: run.workflowId, stepId: step?.id, hostId: BUILD, files: 3 }]]);
  });

  it("[TC-PDFLOW-826] waits for the run: a later step still reads the files", async () => {
    const e = await attached();
    e.answers.set("look", { exitCode: 0 });
    const seen: string[][] = [];
    const reading = e.answers.get.bind(e.answers);
    e.answers.get = (name) => {
      seen.push(e.host.files());
      return reading(name);
    };
    await e.start(saving(KEEP, [command("look")]));
    expect(seen).toEqual([["work/one/attachments/1-log.txt", "work/one/attachments/2-shot.txt", "work/one/issue.md"]]);
    expect(e.host.files()).toEqual([]);
  });
});

describe("[TC-PDFLOW-827] [TC-PDFLOW-828] whose files stay", () => {
  it("[TC-PDFLOW-827] a save without keep, and one that says always, remove nothing", async () => {
    for (const keep of [{}, { keep: "always" }]) {
      const e = await saveFlow();
      const run = await e.start(saving({ folder: "work/one", ...keep }));
      await e.pass(25 * HOUR);
      expect([run.status, e.host.files(), e.host.removed]).toEqual(["succeeded", ["work/one/issue.md"], []]);
      expect(await e.saved(run.id)).not.toHaveProperty("keep");
    }
  });

  it("[TC-PDFLOW-828] a run that failed, was handed over or was cancelled keeps them", async () => {
    const failing = await saveFlow();
    failing.answers.set("stop", { exitCode: 1 });
    const failed = await failing.start(saving(KEEP, [command("stop")]));
    const handing = await saveFlow();
    const handed = await handing.start(saving(KEEP, [{ id: "over", type: "handoff", config: { message: "Yours" } }]));
    const cancelling = await saveFlow();
    const waiting = await cancelling.start(saving(KEEP, [{ id: "later", type: "delay", config: { ms: 600_000 } }]));
    await cancelling.service.cancelRun(ORG, waiting.id, OWNER);
    for (const [e, id, status] of [[failing, failed.id, "failed"], [handing, handed.id, "handed-over"], [cancelling, waiting.id, "cancelled"]] as const) {
      await e.pass(25 * HOUR);
      expect([(await e.run(id)).status, e.host.files(), e.host.removed]).toEqual([status, ["work/one/issue.md"], []]);
      // Also when a try is asked for: what a run is at decides, not who asked.
      await e.engine.removeSaved({ runId: id, attempt: 0 });
      expect(e.host.removed).toEqual([]);
    }
  });

  it("[TC-PDFLOW-828] a run continued from a failed one leaves that run's files, which another continue may read", async () => {
    const e = await saveFlow();
    e.answers.set("work", { exitCode: 1 });
    const failed = await e.start(saving(KEEP, [command("work")]));
    e.answers.set("work", { exitCode: 0 });
    const next = await e.service.continueRun(ORG, failed.id, OWNER, { nodeId: "work" });
    await e.settle();
    expect((await e.run(next.id)).status).toBe("succeeded");
    expect([e.host.files(), e.host.removed]).toEqual([["work/one/issue.md"], []]);
  });
});

describe("[TC-PDFLOW-829] what somebody else put there", () => {
  it("[TC-PDFLOW-829] leaves a file added to the folder, and the folder, and says the folder stayed", async () => {
    const e = await attached();
    e.answers.get = () => {
      e.host.put("work/one/attachments/mine.txt", "added while the run went on");
      return undefined;
    };
    const run = await e.start(saving(KEEP, [command("look")]));
    expect(e.host.files()).toEqual(["work/one/attachments/mine.txt"]);
    expect(await e.saved(run.id)).toMatchObject({ removed: true, folderKept: true });
  });

  it("[TC-PDFLOW-829] leaves a file of the save that somebody changed since", async () => {
    const e = await attached();
    e.answers.get = () => {
      e.host.put("work/one/issue.md", "another text");
      return undefined;
    };
    const run = await e.start(saving(KEEP, [command("look")]));
    expect(e.host.files()).toEqual(["work/one/issue.md"]);
    expect(e.host.text("work/one/issue.md")).toBe("another text");
    expect(await e.saved(run.id)).toMatchObject({ removed: true, folderKept: true });
  });
});

describe("[TC-PDFLOW-830] [TC-PDFLOW-831] a host that is away when the run ends", () => {
  /** The host goes away in the run's last step, after the save. */
  const leaving = (e: SaveFlow): void => {
    e.answers.get = () => {
      e.host.online = false;
      return undefined;
    };
  };

  it("[TC-PDFLOW-830] is asked again later, also by a server that started meanwhile", async () => {
    const e = await attached();
    leaving(e);
    const run = await e.start(saving(KEEP, [command("look")]));
    expect(run.status).toBe("succeeded");
    expect(e.host.files()).toHaveLength(3);
    expect(await e.saved(run.id)).not.toHaveProperty("removed");
    await e.pass(1 * MIN);
    expect(e.host.files()).toHaveLength(3);
    e.restart();
    e.host.online = true;
    await e.pass(9 * MIN);
    expect(e.host.files()).toHaveLength(3);
    await e.pass(1 * MIN);
    expect([e.host.files(), e.host.folders()]).toEqual([[], ["work"]]);
    expect(await e.saved(run.id)).toMatchObject({ removed: true });
    expect(told(e).map(([action]) => action)).toEqual(["workflow.saved.removed"]);
  });

  it("[TC-PDAUTO-237] a server that went down before it wrote the removal down leaves it to the next one, as often as it takes", async () => {
    const e = await attached();
    e.answers.set("fail", { exitCode: 1 });
    e.lost.job = FLOW_SAVED_JOB;
    const run = await e.start(saving(KEEP, [command("look")]));
    const others = [await e.start(saving({ ...KEEP, folder: "work/two", keep: "always" })), await e.start(saving({ ...KEEP, folder: "work/three" }, [command("fail")]))];
    await e.pass(40 * MIN);
    expect([run.status, e.host.files().length]).toEqual(["succeeded", 9]);
    e.restart();
    e.lost.job = null;
    e.host.online = false;
    await e.sweep();
    await e.settle();
    expect(e.host.files()).toHaveLength(9);
    e.host.online = true;
    await e.pass(HOUR);
    expect([e.host.files().filter((path) => path.startsWith("work/one/")), e.host.files().length]).toEqual([[], 6]);
    expect(await e.saved(run.id)).toMatchObject({ removed: true });
    expect(others.map((other) => other.status)).toEqual(["succeeded", "failed"]);
    expect(told(e).map(([action]) => action)).toEqual(["workflow.saved.removed"]);
  });

  it("[TC-PDAUTO-237] a server that finds the files of a host that is away asks that host no more often than before", async () => {
    const e = await attached();
    leaving(e);
    const run = await e.start(saving(KEEP, [command("look")]));
    await e.pass(1 * MIN);
    e.restart();
    for (let minute = 2; minute < 11; minute++) {
      await e.pass(1 * MIN);
      await e.sweep();
      await e.settle();
      if (minute === 5) e.host.online = true;
    }
    expect(e.host.files()).toHaveLength(3);
    await e.pass(1 * MIN);
    expect([e.host.files(), await e.saved(run.id)]).toEqual([[], expect.objectContaining({ removed: true })]);
  });

  it("[TC-PDAUTO-237] looks at every run that succeeded once, page by page, and asks only for files that are still there", async () => {
    const e = await attached();
    const removed = await e.start(saving({ ...KEEP, folder: "work/gone" }));
    expect(await e.saved(removed.id)).toMatchObject({ removed: true });
    e.lost.job = FLOW_SAVED_JOB;
    await e.start(saving({ ...KEEP, folder: "work/stays", keep: "always" }));
    const left: string[] = [];
    for (const folder of ["work/one", "work/two", "work/three"]) left.push((await e.start(saving({ ...KEEP, folder }))).id);
    const look = new SavedFilesLook(e.db.getRepository(WorkflowRun), e.db.getRepository(WorkflowStep), 2);
    const now = e.clock.now + 2 * MIN;
    // A queue that is down loses no run: the page is read again.
    let refused = 0;
    for (let page = 0; page < 5 && refused === 0; page++) await look.next(now, () => Promise.reject(new Error("The queue is down"))).catch(() => (refused += 1));
    expect(refused).toBe(1);
    const asked: string[] = [];
    for (let page = 0; page < 5; page++) await look.next(now, async (runId) => asked.push(runId));
    expect(asked.sort()).toEqual(left.sort());
  });

  it("[TC-PDFLOW-830] goes on after a removal that stopped half way", async () => {
    const e = await attached();
    e.host.dropsAfter = 1;
    const run = await e.start(saving(KEEP));
    expect(e.host.files()).toEqual(["work/one/attachments/2-shot.txt", "work/one/issue.md"]);
    e.host.dropsAfter = null;
    e.host.online = true;
    await e.pass(1 * MIN);
    expect([e.host.files(), e.host.folders()]).toEqual([[], ["work"]]);
    expect(await e.saved(run.id)).toMatchObject({ removed: true });
  });

  it("[TC-PDFLOW-830] touches no host while workflows are switched off on the server", async () => {
    let on = true;
    const e = await saveFlow({ flags: { workflows: async () => on, automation: async () => true } });
    leaving(e);
    const run = await e.start(saving(KEEP, [command("look")]));
    e.host.online = true;
    on = false;
    await e.pass(1 * MIN);
    expect([e.host.files(), e.host.removed]).toEqual([["work/one/issue.md"], []]);
    on = true;
    await e.pass(10 * MIN);
    expect(e.host.files()).toEqual([]);
    expect(await e.saved(run.id)).toMatchObject({ removed: true });
  });

  it("[TC-PDFLOW-831] is given up after the last try, which the step and the audit say", async () => {
    const e = await attached();
    leaving(e);
    const run = await e.start(saving(KEEP, [command("look")]));
    for (const wait of [1 * MIN, 10 * MIN, 1 * HOUR, 6 * HOUR]) {
      await e.pass(wait);
      expect(await e.saved(run.id)).not.toHaveProperty("left");
    }
    await e.pass(24 * HOUR);
    expect(await e.saved(run.id)).toMatchObject({ left: true });
    expect(await e.saved(run.id)).not.toHaveProperty("removed");
    const step = (await e.steps(run.id)).get("read");
    expect(told(e)).toEqual([["workflow.saved.left", { workflowId: run.workflowId, stepId: step?.id, hostId: BUILD, files: 3 }]]);
    // Nothing is tried after that, also when the host is back.
    e.host.online = true;
    await e.pass(48 * HOUR);
    expect(e.host.files()).toHaveLength(3);
  });
});

describe("[TC-PDFLOW-832] continuing a run whose files are gone", () => {
  it("[TC-PDFLOW-832] is refused after the save, names the step, and goes from the save itself", async () => {
    const e = await attached();
    const run = await e.start(saving(KEEP, [command("work")]));
    for (const attempt of [() => e.service.continuePreview(ORG, run.id, OWNER, "work"), () => e.service.continueRun(ORG, run.id, OWNER, { nodeId: "work" })]) {
      const refusal = await attempt().then(() => null, (error: { code: string; details: unknown }) => [error.code, error.details]);
      expect(refusal).toEqual(["CONTINUE_SAVED_GONE", { nodeId: "read" }]);
    }
    const again = await e.service.continueRun(ORG, run.id, OWNER, { nodeId: "read" });
    await e.settle();
    expect((await e.run(again.id)).status).toBe("succeeded");
  });

  it("[TC-PDFLOW-832] is refused too while the files wait to be removed, and not when they stay", async () => {
    const e = await saveFlow();
    e.answers.get = () => {
      e.host.online = false;
      return undefined;
    };
    const run = await e.start(saving(KEEP, [command("work")]));
    expect(await e.service.continuePreview(ORG, run.id, OWNER, "work").then(() => null, (error: { code: string }) => error.code)).toBe("CONTINUE_SAVED_GONE");
    const kept = await saveFlow();
    const stays = await kept.start(saving({ folder: "work/one" }, [command("work")]));
    expect((await kept.service.continuePreview(ORG, stays.id, OWNER, "work")).carried).toContain("read");
  });
});

describe("[TC-PDFLOW-829] [TC-PDFLOW-831] removing without a clear answer", () => {
  const saved: IssueSaved = { folder: "work/one", issuePath: "work/one/issue.md", issueCut: false, files: [], bytes: 4 };
  async function host() {
    const e = await saveFlow();
    e.host.put("work/one/issue.md", "text");
    const files = (e.engine as unknown as { deps: { savedFiles: Parameters<typeof removeSavedFiles>[0] } }).deps.savedFiles;
    return { e, remove: () => removeSavedFiles(files, ORG, BUILD, saved) };
  }

  it("[TC-PDFLOW-831] a host that does not answer has not said the files are gone", async () => {
    const { e, remove } = await host();
    e.host.silent = true;
    expect(await remove()).toEqual({ done: false });
  });

  it("[TC-PDFLOW-831] a listing cut at its cap has not said so either", async () => {
    const { e, remove } = await host();
    e.host.tree.delete("work/one/issue.md");
    e.host.put("work/one/a", "1");
    e.host.put("work/one/b", "2");
    e.host.listMax = 1;
    expect(await remove()).toEqual({ done: false });
  });

  it("[TC-PDFLOW-829] a folder somebody removed, or its whole parent, is gone", async () => {
    for (const path of ["work/one", "work"]) {
      const { e, remove } = await host();
      for (const name of [...e.host.tree.keys()]) if (name === path || name.startsWith(`${path}/`)) e.host.tree.delete(name);
      expect(await remove()).toEqual({ done: true, folderKept: false });
      expect(e.host.removed).toEqual([]);
    }
  });
});

describe("[TC-PDFLOW-826] a save that a repeat group made more than once", () => {
  it("[TC-PDFLOW-826] every pass's files go", async () => {
    const e = await saveFlow();
    const run = await e.start(flow(
      [
        { id: "loop", type: "repeat", config: { max: 3 } }, { ...reads({ keep: "untilSucceeded" }), group: "loop" },
        { id: "more", type: "condition", group: "loop", config: { left: "{{ repeat.loop.pass }}", op: "lt", right: "2" } },
      ],
      [["start", "loop"], ["read", "more"], ["more", "loop", "true"]],
    ));
    expect(run.status).toBe("succeeded");
    expect(told(e)).toHaveLength(2);
    expect([e.host.files(), e.host.folders()]).toEqual([[], ["pdmux-issues"]]);
  });
});
