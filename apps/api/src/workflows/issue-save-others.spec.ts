/** Whose files a removal leaves: those another run reads or saved, those behind a link, and those it is done with. */
import { afterEach, describe, expect, it } from "bun:test";

import type { IssueSaved } from "@pdmux/core";

import { removeSavedFiles } from "../issue-trackers/issue-save-remove";
import { cleanEngineRuns, flow, HOST, ORG, OWNER, type Json } from "./engine-run.fixture";
import { attached, BUILD, command, KEEP, saveFlow, saving, told, type SaveFlow } from "./issue-save.fixture";
import { FLOW_SAVED_JOB } from "./workflow-engine";
import { WorkflowRun, WorkflowStep } from "./workflow.entity";

afterEach(cleanEngineRuns);

const MIN = 60_000;
const HOUR = 60 * MIN;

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

describe("[TC-PDAUTO-252] a run that another run was continued from", () => {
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

const later: Json = { id: "later", type: "delay", config: { ms: 48 * HOUR } };

/** A person clears the folder: a save replaces no file that is there. */
function clear(e: SaveFlow): void {
  for (const name of [...e.host.tree.keys()]) if (name === "work/one" || name.startsWith("work/one/")) e.host.tree.delete(name);
  // Two saves to one folder are never at the same moment.
  e.clock.now += 1;
}

/** A run that succeeded while its host was away, whose folder a person cleared meanwhile. */
async function waiting(e: SaveFlow, step = "look") {
  e.answers.get = () => {
    e.host.online = false;
    return undefined;
  };
  const first = await e.start(saving(KEEP, [command(step)]));
  expect([first.status, e.host.files().length]).toEqual(["succeeded", 3]);
  e.host.online = true;
  e.answers.get = () => undefined;
  clear(e);
  return first;
}

describe("[TC-PDAUTO-253] a folder another run saved to since", () => {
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

describe("[TC-PDAUTO-257] continuing a run that succeeded and left its files for another run", () => {
  const refusal = (e: SaveFlow, runId: string): Promise<unknown> =>
    e.service.continuePreview(ORG, runId, OWNER, "work").then(({ carried }) => carried, (error: { code: string; details: unknown }) => [error.code, error.details]);
  const gone = ["CONTINUE_SAVED_GONE", { nodeId: "read" }];

  it("[TC-PDAUTO-257] goes on with the files that are there, which stay after it too", async () => {
    const e = await attached();
    const { first } = await continued(e);
    await tryAgain(e, first.id);
    expect(await e.saved(first.id)).toMatchObject({ left: true, inUse: true });
    const files = e.host.files();
    const seen: string[][] = [];
    e.answers.get = () => {
      seen.push(e.host.files());
      return undefined;
    };
    expect(await refusal(e, first.id)).toContain("read");
    const again = await e.service.continueRun(ORG, first.id, OWNER, { nodeId: "work" });
    await e.settle();
    await e.pass(48 * HOUR);
    expect([(await e.run(again.id)).status, files.length, seen, e.host.files(), e.host.removed]).toEqual(["succeeded", 3, [files], files, []]);
    expect((await e.steps(again.id)).get("read")).toMatchObject({ carriedFromRunId: first.id, output: { saved: { folder: "work/one" } } });
  });

  it("[TC-PDAUTO-257] also before the run has said that it leaves them", async () => {
    const e = await saveFlow();
    const { first } = await continued(e);
    e.lost.job = FLOW_SAVED_JOB;
    await tryAgain(e, first.id);
    expect(await e.saved(first.id)).not.toHaveProperty("left");
    expect(await refusal(e, first.id)).toContain("read");
  });

  it("[TC-PDAUTO-257] is refused when another run has saved to that folder since: those files are its own", async () => {
    const e = await attached();
    const first = await waiting(e, "work");
    const next = await e.start(saving({ ...KEEP, keep: "always" }, [later]));
    await e.pass(1 * MIN);
    expect([await e.saved(first.id), (await e.saved(next.id)).folder]).toEqual([expect.objectContaining({ left: true, inUse: true }), "work/one"]);
    expect(await refusal(e, first.id)).toEqual(gone);

    // As much so once that run has removed them again, also for a run that another was continued from.
    const both = await attached();
    const { first: old } = await continued(both);
    await tryAgain(both, old.id);
    clear(both);
    const last = await both.start(saving(KEEP));
    expect([await both.saved(old.id), await both.saved(last.id)]).toEqual([expect.objectContaining({ left: true, inUse: true }), expect.objectContaining({ removed: true })]);
    expect(await refusal(both, old.id)).toEqual(gone);
  });

  it("[TC-PDAUTO-257] is refused still for files that were removed, after a continue that saved them again elsewhere", async () => {
    const e = await attached();
    const run = await e.start(saving({ keep: "untilSucceeded" }, [command("work")]));
    expect(await e.saved(run.id)).toMatchObject({ removed: true });
    const again = await e.service.continueRun(ORG, run.id, OWNER, { nodeId: "read" });
    await e.settle();
    expect((await e.saved(again.id)).folder).not.toBe((await e.saved(run.id)).folder);
    expect(await refusal(e, run.id)).toEqual(gone);
  });

  it("[TC-PDAUTO-257] is not refused for what another run saved elsewhere, or before", async () => {
    const e = await attached();
    await e.start(saving({ ...KEEP, keep: "always" }));
    clear(e);
    const { first } = await continued(e);
    await tryAgain(e, first.id);
    const other = await e.start(saving({ ...KEEP, folder: "work/two", keep: "always" }));
    expect((await e.saved(other.id)).folder).toBe("work/two");
    expect(await refusal(e, first.id)).toContain("read");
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
