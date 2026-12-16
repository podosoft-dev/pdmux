/** Whose files a removal leaves: those another run reads or saved, those behind a link, and those it is done with. */
import { afterEach, describe, expect, it } from "bun:test";

import type { IssueSaved } from "@pdmux/core";

import { removeSavedFiles } from "../issue-trackers/issue-save-remove";
import { cleanEngineRuns, flow, HOST, ORG, OWNER, type Json } from "./engine-run.fixture";
import { attached, BUILD, command, KEEP, saveFlow, saving, told, type SaveFlow } from "./issue-save.fixture";
import { WorkflowRun, WorkflowStep } from "./workflow.entity";

afterEach(cleanEngineRuns);

const MIN = 60_000;
const HOUR = 60 * MIN;

describe("[TC-PDAUTO-252] a run that another run was continued from", () => {
  /** A run that failed at `work` after its save, and one continued from there. */
  async function continued(e: SaveFlow) {
    e.answers.set("work", { exitCode: 1 });
    const first = await e.start(saving(KEEP, [command("work")]));
    expect(first.status).toBe("failed");
    const next = await e.service.continueRun(ORG, first.id, OWNER, { nodeId: "work" });
    await e.settle();
    return { first, next };
  }
  async function tryAgain(e: SaveFlow, runId: string): Promise<void> {
    e.answers.set("work", { exitCode: 0 });
    const step = (await e.steps(runId)).get("work");
    await e.service.retryStep(ORG, runId, step!.id, OWNER, (await e.run(runId)).revision);
    await e.settle();
    expect((await e.run(runId)).status).toBe("succeeded");
  }

  it("[TC-PDAUTO-252] leaves its files when it is tried again and succeeds, and says why", async () => {
    const e = await attached();
    const { first, next } = await continued(e);
    await tryAgain(e, first.id);
    await e.pass(48 * HOUR);
    expect([e.host.files().length, e.host.removed]).toEqual([3, []]);
    const saved = await e.saved(first.id);
    expect(saved).toMatchObject({ left: true, inUse: true });
    expect(saved).not.toHaveProperty("removed");
    expect(told(e).map(([action, metadata]) => [action, (metadata as Json).inUse])).toEqual([["workflow.saved.left", true]]);
    // The continued one failed too: going on from it is still offered, and its step still names the files.
    expect((await e.service.continuePreview(ORG, next.id, OWNER, "work")).carried).toContain("read");
  });

  it("[TC-PDAUTO-252] leaves them while the continued run is still going", async () => {
    const e = await saveFlow();
    e.answers.set("work", { exitCode: 1 });
    const later: Json = { id: "later", type: "delay", config: { ms: 600_000 } };
    const first = await e.start(saving(KEEP, [command("work"), later]));
    e.answers.set("work", { exitCode: 0 });
    const next = await e.service.continueRun(ORG, first.id, OWNER, { nodeId: "work" });
    await e.settle();
    await e.service.pauseRun(ORG, next.id, OWNER, (await e.run(next.id)).revision);
    await tryAgain(e, first.id).catch(() => undefined);
    await e.pass(600_000);
    expect([(await e.run(first.id)).status, (await e.run(next.id)).status, e.host.files()]).toEqual(["succeeded", "paused", ["work/one/issue.md"]]);
  });

  it("[TC-PDAUTO-252] asks at each try, not only when the removal was queued", async () => {
    const e = await saveFlow();
    e.answers.get = () => {
      e.host.online = false;
      return undefined;
    };
    const first = await e.start(saving(KEEP, [command("look")]));
    expect([first.status, await e.saved(first.id)]).toEqual(["succeeded", expect.not.objectContaining({ left: true })]);
    e.answers.get = () => undefined;
    e.host.online = true;
    // A continue that was let through just before the run succeeded: its row is there only now.
    const next = await e.start(flow([command("other")], [["start", "other"]]));
    await e.db.getRepository(WorkflowRun).update({ id: next.id }, { workflowId: first.workflowId, continuedFromRunId: first.id });
    await e.pass(1 * MIN);
    expect([e.host.files(), await e.saved(first.id)]).toEqual([["work/one/issue.md"], expect.objectContaining({ left: true, inUse: true })]);
  });
});

describe("[TC-PDAUTO-253] a folder another run saved to since", () => {
  const later: Json = { id: "later", type: "delay", config: { ms: 48 * HOUR } };
  /** A run that succeeded while its host was away, whose folder a person cleared meanwhile. */
  async function waiting(e: SaveFlow) {
    e.answers.get = () => {
      e.host.online = false;
      return undefined;
    };
    const first = await e.start(saving(KEEP, [command("look")]));
    expect([first.status, e.host.files().length]).toEqual(["succeeded", 3]);
    for (const name of [...e.host.tree.keys()]) if (name === "work/one" || name.startsWith("work/one/")) e.host.tree.delete(name);
    e.host.online = true;
    e.answers.get = () => undefined;
    // Two saves to one folder are never at the same moment.
    e.clock.now += 1;
    return first;
  }

  it("[TC-PDAUTO-253] keeps the files of that run, the same names and sizes as its own", async () => {
    for (const keep of ["always", "untilSucceeded"]) {
      const e = await attached();
      const first = await waiting(e);
      const next = await e.start(saving({ ...KEEP, keep }, [later]));
      const files = e.host.files();
      await e.pass(1 * MIN);
      await e.pass(31 * HOUR);
      expect([(await e.run(next.id)).status, files.length, e.host.files(), e.host.removed]).toEqual(["running", 3, files, []]);
      expect(await e.saved(first.id)).toMatchObject({ left: true, inUse: true });
    }
  });

  it("[TC-PDAUTO-253] is not kept for a save to another folder or another host, one from before, or one that is gone", async () => {
    const e = await attached();
    // Before the run: the same folder, cleared since.
    await e.start(saving({ ...KEEP, keep: "always" }));
    for (const name of [...e.host.tree.keys()]) if (name.startsWith("work/one")) e.host.tree.delete(name);
    e.clock.now += 1;
    const first = await e.start(saving({ ...KEEP }, [{ id: "wait", type: "delay", config: { ms: HOUR } }]));
    await e.start(saving({ ...KEEP, folder: "work/two", keep: "always" }));
    await e.pass(HOUR);
    expect([(await e.run(first.id)).status, e.host.files().filter((path) => path.startsWith("work/one"))]).toEqual(["succeeded", []]);
    expect(await e.saved(first.id)).toMatchObject({ removed: true });

    const gone = await attached();
    const old = await waiting(gone);
    const next = await gone.start(saving(KEEP));
    expect(await gone.saved(next.id)).toMatchObject({ removed: true });
    await gone.pass(1 * MIN);
    expect(await gone.saved(old.id)).toMatchObject({ removed: true });

    const elsewhere = await attached();
    const here = await waiting(elsewhere);
    const there = await elsewhere.start(saving({ ...KEEP, keep: "always" }));
    await elsewhere.db.getRepository(WorkflowStep).update({ runId: there.id, nodeId: "read" }, { hostId: HOST });
    await elsewhere.pass(1 * MIN);
    expect(await elsewhere.saved(here.id)).toMatchObject({ removed: true });
  });

  it("[TC-PDAUTO-253] waits while another run saves to that host: its folder is not known yet", async () => {
    const e = await attached();
    const first = await waiting(e);
    const next = await e.start(saving({ ...KEEP, keep: "always" }, [later]));
    // As it is while the save still writes: the step waits, and has said nothing.
    const steps = e.db.getRepository(WorkflowStep);
    const save = (await e.steps(next.id)).get("read")!;
    await steps.update({ id: save.id }, { status: "waiting", finishedAt: null, output: null });
    await e.pass(1 * MIN);
    expect([e.host.files().length, await e.saved(first.id)]).toEqual([3, expect.not.objectContaining({ left: true })]);
    await steps.update({ id: save.id }, { status: "succeeded", finishedAt: save.finishedAt, output: save.output } as never);
    await e.pass(10 * MIN);
    expect([e.host.files().length, await e.saved(first.id)]).toEqual([3, expect.objectContaining({ left: true, inUse: true })]);
  });
});

describe("[TC-PDAUTO-256] what is not removed, or not again", () => {
  it("[TC-PDAUTO-256] a link or a folder in the place of a saved file, of the same size", async () => {
    const e = await saveFlow();
    const files = (e.engine as unknown as { deps: { savedFiles: Parameters<typeof removeSavedFiles>[0] } }).deps.savedFiles;
    const remove = (bytes: number) => removeSavedFiles(files, ORG, BUILD, { folder: "work/one", issuePath: "work/one/issue.md", issueCut: false, files: [], bytes });
    e.host.put("work/mine.md", "text");
    e.host.tree.set("work/one", null);
    e.host.links.set("work/one/issue.md", "work/mine.md");
    expect(await remove("work/mine.md".length)).toEqual({ done: true, folderKept: true });
    expect([e.host.files(), [...e.host.links.keys()]]).toEqual([["work/mine.md"], ["work/one/issue.md"]]);
    e.host.links.clear();
    e.host.tree.set("work/one/issue.md", null);
    expect(await remove(4_096)).toEqual({ done: true, folderKept: true });
    expect([e.host.folders(), e.host.removed]).toEqual([["work", "work/one", "work/one/issue.md"], []]);
  });

  it("[TC-PDAUTO-256] what a person moved elsewhere and left a link to", async () => {
    for (const moved of ["work/one", "work/one/attachments", "work"]) {
      const e = await attached();
      e.answers.get = () => {
        for (const [name, data] of [...e.host.tree]) {
          if (name !== moved && !name.startsWith(`${moved}/`)) continue;
          e.host.tree.delete(name);
          e.host.tree.set(`mine${name.slice(moved.length)}`, data);
        }
        e.host.links.set(moved, "mine");
        return undefined;
      };
      const run = await e.start(saving(KEEP, [command("look")]));
      expect([run.status, e.host.files().length, e.host.removed], moved).toEqual(["succeeded", 3, []]);
      await e.pass(1 * MIN);
      for (const wait of [10 * MIN, 1 * HOUR, 6 * HOUR, 24 * HOUR]) await e.pass(wait);
      expect([e.host.files().length, [...e.host.links.keys()], e.host.removed], moved).toEqual([3, [moved], []]);
      expect(await e.saved(run.id)).toMatchObject({ left: true });
    }
  });

  it("[TC-PDAUTO-256] a save whose files are removed or left already, when the same try is asked for again", async () => {
    const e = await saveFlow();
    const removed = await e.start(saving(KEEP));
    const again = await saveFlow();
    again.answers.get = () => {
      again.host.online = false;
      return undefined;
    };
    const left = await again.start(saving(KEEP, [command("look")]));
    await again.engine.removeSaved({ runId: left.id, attempt: 5 });
    again.host.online = true;
    for (const [at, id, mark] of [[e, removed.id, "removed"], [again, left.id, "left"]] as const) {
      const saved = (await at.saved(id)) as unknown as IssueSaved;
      expect(saved).toMatchObject({ [mark]: true });
      // A file of the same name and size is there: put back by a person, or never removed.
      at.host.put("work/one/issue.md", "x".repeat(saved.bytes));
      at.host.removed.length = 0;
      await at.engine.removeSaved({ runId: id, attempt: 0 });
      await at.settle();
      expect([at.host.files(), at.host.removed, told(at).length], mark).toEqual([["work/one/issue.md"], [], 1]);
    }
  });
});
