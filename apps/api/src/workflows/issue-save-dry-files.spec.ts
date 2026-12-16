import { afterEach, describe, expect, it, spyOn } from "bun:test";

import { ProductLogger } from "../logging/product-logger";
import { cleanEngineRuns, HOST, ORG, OWNER, type Json } from "./engine-run.fixture";
import { dryRunFolder, temporaryWriter } from "./dry-run-files";
import { BUILD, saveFlow, saving, type FakeHost, type SaveFlow } from "./issue-save.fixture";
import type { EngineDependencies } from "./workflow-engine";
import { WorkflowRun, WorkflowStep } from "./workflow.entity";

afterEach(cleanEngineRuns);

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NAMED = { folder: "work/one", attachments: true };
const FILES = { dryRun: true, dryRunFiles: true };
const command = (id: string): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id } });
const folderOf = (runId: string): string => `pdmux-issues/dry-run-${runId}`;

async function attached(extra: Partial<EngineDependencies> = {}): Promise<SaveFlow> {
  const e = await saveFlow(extra);
  e.attach("log.txt", "a log");
  return e;
}
/** What is on the host while a command runs, at each command. */
function watching(e: SaveFlow, look: (host: FakeHost) => void = () => undefined): string[][] {
  const seen: string[][] = [];
  const answer = e.answers.get.bind(e.answers);
  e.answers.get = (name) => {
    seen.push(e.host.files());
    look(e.host);
    return answer(name);
  };
  return seen;
}
const state = async (e: SaveFlow, runId: string): Promise<unknown> => (await e.run(runId)).dryRunFiles;

describe("[TC-PDFLOW-834] a dry run that was not asked to keep files", () => {
  it("[TC-PDFLOW-834] writes nothing to the host, as before", async () => {
    const e = await attached();
    const seen = watching(e);
    const run = await e.start(saving(NAMED, [command("look")]), {}, { dryRun: true });
    expect([run.status, seen, e.host.files(), e.host.removed, run.dryRunFiles]).toEqual(["succeeded", [[]], [], [], null]);
    expect(await e.saved(run.id)).not.toHaveProperty("temporary");
  });
});

describe("[TC-PDFLOW-835] [TC-PDFLOW-836] a dry run that was asked to", () => {
  it("[TC-PDFLOW-835] [TC-PDFLOW-836] saves to a folder of its own, gives later steps that path, and never the workflow's folder", async () => {
    const e = await attached();
    e.answers.set("claude", { stdout: JSON.stringify({ type: "result", is_error: false, result: "", structured_output: { choice: "go", reason: "clear" }, total_cost_usd: 0.01, duration_ms: 10 }) });
    const seen = watching(e);
    const judge = { id: "judge", type: "agent.judge", config: { hostId: BUILD, prompt: "Open {{ nodes.read.output.saved.issuePath }}", choices: [{ id: "go", description: "Ready" }, { id: "hold", description: "In doubt" }], cwd: "{{ nodes.read.output.saved.path }}" } };
    const run = await e.start(saving(NAMED, [judge]), {}, FILES);
    const output = await e.output(run.id);
    const saved = output.saved as { folder: string; issuePath: string; path: string };
    expect(run.status).toBe("succeeded");
    expect(saved.folder).toMatch(new RegExp(`^${folderOf(run.id)}/[0-9a-f-]{36}$`));
    expect(saved).toMatchObject({ issuePath: `${saved.folder}/issue.md`, path: `/home/work/${saved.folder}`, temporary: true });
    expect(seen).toEqual([[`${saved.folder}/attachments/1-log.txt`, `${saved.folder}/issue.md`]]);
    expect(e.commands.map((sent) => [sent.cwd, [...sent.args, sent.stdin].join(" ").includes(saved.issuePath)])).toEqual([[saved.path, true]]);
    // It still says what a run would have saved, and where: the folder the workflow names.
    expect(output).toMatchObject({ sent: false, wouldSend: { kind: "save", host: "build-2", folder: "work/one", files: [{ path: "issue.md" }, { path: "attachments/1-log.txt", size: 5 }], skipped: [] } });
  });

  it("[TC-PDFLOW-836] the writer itself refuses any other folder", async () => {
    const written: string[] = [];
    const id = "4f0c2a1e-9b7d-4c3a-8e21-5d6f7a8b9c0d";
    const write = temporaryWriter(async ({ folder }) => void written.push(folder), id);
    const to = (folder: string) => write({ folder } as Parameters<typeof write>[0]).then(() => null, (error: { code: string }) => error.code);
    for (const folder of ["work/one", folderOf(id), `${folderOf(id)}x/a`, `${folderOf(id)}/../a`, `pdmux-issues/dry-run-${id.replace("4", "5")}/a`]) expect(await to(folder), folder).toBe("SAVE_FOLDER_INVALID");
    expect(await to(`${folderOf(id)}/a`)).toBeNull();
    expect(written).toEqual([`${folderOf(id)}/a`]);
  });

  it("[TC-PDFLOW-846] a folder the workflow may not name fails the dry run as it would the run", async () => {
    const e = await attached();
    const raw = saving({ folder: "{{ inputs.where }}" }, [], { inputs: [{ key: "where", label: "Where", type: "string", default: "" }] });
    const run = await e.start(raw, { where: ".ssh" }, FILES);
    expect([run.status, (await e.steps(run.id)).get("read")?.code, e.host.files()]).toEqual(["failed", "SAVE_FOLDER_INVALID", []]);
  });

  it("[TC-PDFLOW-845] a host whose files cannot be removed again gets none", async () => {
    const e = await attached();
    e.host.capabilities = ["files-transfer-v1"];
    const run = await e.start(saving(NAMED), {}, FILES);
    expect([run.status, (await e.steps(run.id)).get("read")?.code, e.host.files(), e.asked]).toEqual(["failed", "AGENT_TOO_OLD", [], []]);
  });

  it("[TC-PDFLOW-850] is audited with ids and a count, and not as a write that was held back", async () => {
    const e = await attached();
    const run = await e.start(saving(NAMED), {}, FILES);
    const step = (await e.steps(run.id)).get("read");
    expect(e.audits.filter((entry) => entry.action === "workflow.dry-run.files").map((entry) => [entry.targetId, entry.metadata])).toEqual([[run.id, { workflowId: run.workflowId, stepId: step?.id, hostId: BUILD, files: 2 }]]);
    expect(e.audits.map((entry) => entry.action)).not.toContain("workflow.not-sent");
    for (const text of ["log.txt", "issue.md", "pdmux-issues", "work/one", "Title of"]) expect(JSON.stringify(e.audits), text).not.toContain(text);
  });
});

describe("[TC-PDFLOW-837] [TC-PDFLOW-838] [TC-PDFLOW-839] [TC-PDFLOW-840] the folder goes however the run ends", () => {
  const gone = async (e: SaveFlow, runId: string): Promise<void> => {
    expect([e.host.files(), e.host.folders()]).toEqual([[], ["pdmux-issues"]]);
    expect(e.host.removed).toEqual([{ path: folderOf(runId), recursive: true }]);
    expect(await state(e, runId)).toBe("removed");
  };

  it("[TC-PDFLOW-837] succeeded, and what else is beside it stays", async () => {
    const e = await attached();
    e.host.put("pdmux-issues/another/issue.md", "another run's");
    const run = await e.start(saving(NAMED), {}, FILES);
    expect(run.status).toBe("succeeded");
    expect([e.host.files(), await state(e, run.id)]).toEqual([["pdmux-issues/another/issue.md"], "removed"]);
  });

  it("[TC-PDFLOW-838] failed", async () => {
    const e = await attached();
    e.answers.set("stop", { exitCode: 1 });
    const run = await e.start(saving(NAMED, [command("stop")]), {}, FILES);
    expect(run.status).toBe("failed");
    await gone(e, run.id);
  });

  it("[TC-PDFLOW-839] cancelled, and not before", async () => {
    const e = await attached();
    const run = await e.start(saving(NAMED, [{ id: "later", type: "delay", config: { ms: 600_000 } }]), {}, FILES);
    expect([e.host.files().length, await state(e, run.id)]).toEqual([2, "kept"]);
    await e.service.cancelRun(ORG, run.id, OWNER);
    await e.settle();
    await gone(e, run.id);
  });

  it("[TC-PDFLOW-840] handed over to a person", async () => {
    const e = await attached();
    const run = await e.start(saving(NAMED, [{ id: "over", type: "handoff", config: { message: "Yours" } }]), {}, FILES);
    expect(run.status).toBe("handed-over");
    await gone(e, run.id);
  });

  it("[TC-PDFLOW-841] after the clean-up, which can still read them", async () => {
    const e = await attached();
    e.answers.set("stop", { exitCode: 1 });
    const seen = watching(e);
    const raw = saving(NAMED, [command("stop")]);
    (raw.nodes as Json[]).push({ id: "clean", type: "cleanup.start", config: {}, position: { x: 0, y: 0 } }, { ...command("tidy"), position: { x: 0, y: 0 } });
    (raw.edges as Json[]).push({ id: "c1", from: "clean", to: "tidy", when: "success" });
    const run = await e.start(raw, {}, FILES);
    expect((await e.run(run.id)).cleanupStatus).toBe("succeeded");
    expect(seen.map((files) => files.length)).toEqual([2, 2]);
    await gone(e, run.id);
  });

  it("[TC-PDFLOW-839] a save the cancel cut short is removed once it has stopped writing", async () => {
    let finish: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const e = await attached();
    const { transfers } = (e.engine as unknown as { deps: { transfers: { commit: (...args: unknown[]) => Promise<unknown> } } }).deps;
    const commit = transfers.commit;
    transfers.commit = async (...args) => {
      if (e.host.files().length === 1) await held;
      return commit(...args);
    };
    const run = await e.service.runManual(ORG, (await e.service.create(ORG, OWNER, saving(NAMED))).id, OWNER, {}, { allowDisabled: true, ...FILES });
    const writing = (async () => { while (e.host.files().length < 1) await new Promise((resolve) => setTimeout(resolve, 1)); })();
    await Promise.race([e.settle(), writing]);
    await writing;
    await e.service.cancelRun(ORG, run.id, OWNER);
    // Not while it writes: what came after would stay, under a run that says its files are gone.
    await e.settle();
    await e.engine.sweep();
    expect([(await e.run(run.id)).status, e.host.removed, await state(e, run.id)]).toEqual(["cancelled", [], "kept"]);
    finish();
    await e.settle();
    for (let turns = 0; turns < 50 && (await state(e, run.id)) !== "removed"; turns++) await e.settle();
    expect([(await e.run(run.id)).status, e.host.files(), await state(e, run.id)]).toEqual(["cancelled", [], "removed"]);
  });
});

describe("[TC-PDFLOW-842] [TC-PDFLOW-843] a host that is away when the dry run ends", () => {
  async function leftBehind(e: SaveFlow): Promise<WorkflowRun> {
    watching(e, (host) => (host.online = false));
    const run = await e.start(saving(NAMED, [command("look")]), {}, FILES);
    expect([run.status, e.host.files().length, await state(e, run.id)]).toEqual(["succeeded", 2, "kept"]);
    return run;
  }

  it("[TC-PDFLOW-842] is looked at again by every sweep, and the folder goes when it is back", async () => {
    const e = await attached();
    const run = await leftBehind(e);
    await e.engine.sweep();
    expect([e.host.files().length, await state(e, run.id)]).toEqual([2, "kept"]);
    e.host.online = true;
    await e.engine.sweep();
    expect([e.host.files(), await state(e, run.id)]).toEqual([[], "removed"]);
  });

  it("[TC-PDFLOW-842] a host that does not answer has not removed it, and one that has nothing there has", async () => {
    const e = await attached();
    const run = await leftBehind(e);
    e.host.online = true;
    e.host.silent = true;
    await e.engine.sweep();
    expect(await state(e, run.id)).toBe("kept");
    e.host.silent = false;
    e.host.tree.clear();
    await e.engine.sweep();
    expect(await state(e, run.id)).toBe("removed");
  });

  it("[TC-PDFLOW-843] also by a server that started after the first went down in the middle of the run", async () => {
    const e = await attached();
    const run = await leftBehind(e);
    e.restart();
    e.host.online = true;
    await e.sweep();
    expect([e.host.files(), await state(e, run.id)]).toEqual([[], "removed"]);
  });

  it("[TC-PDFLOW-842] touches no host while workflows are switched off on the server", async () => {
    let on = true;
    const e = await attached({ flags: { workflows: async () => on, automation: async () => true } });
    const run = await leftBehind(e);
    e.host.online = true;
    on = false;
    await e.engine.sweep();
    expect([e.host.files().length, await state(e, run.id)]).toEqual([2, "kept"]);
  });

  it("[TC-PDFLOW-844] removes the run's own folder, whatever the step's output says", async () => {
    const e = await attached();
    const run = await leftBehind(e);
    e.host.put("work/precious.md", "a person's");
    const steps = e.db.getRepository(WorkflowStep);
    const step = (await e.steps(run.id)).get("read")!;
    await steps.update({ id: step.id }, { output: { ...step.output, saved: { folder: "work", issuePath: "work/precious.md", path: "/home/work/work", files: [], temporary: true } } as never });
    e.host.online = true;
    await e.engine.sweep();
    expect(e.host.removed.map((each) => each.path)).toEqual([folderOf(run.id)]);
    expect(e.host.files()).toEqual(["work/precious.md"]);
    for (const id of ["", "..", "../../work", `${run.id}/../..`]) expect(() => dryRunFolder(id), id).toThrow();
  });

  it("[TC-PDFLOW-851] is given up when the run's record goes after thirty days, with one line that names the run and the host only", async () => {
    const warn = spyOn(ProductLogger.prototype, "warn").mockImplementation(() => undefined);
    try {
      const e = await attached();
      const run = await leftBehind(e);
      e.clock.now += 29 * DAY;
      await e.engine.sweep();
      const lines = () => warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("dry run"));
      expect(lines()).toEqual([]);
      e.clock.now += 2 * DAY;
      await e.engine.sweep();
      await e.engine.sweep();
      expect(lines()).toEqual([`A dry run's issue files were left on a host run=${run.id} host=${BUILD}`]);
      expect(await e.db.getRepository(WorkflowRun).findOne({ where: { id: run.id } })).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it("[TC-PDFLOW-851] [TC-PDAUTO-236] and so when its workflow is deleted, after one more try", async () => {
    const e = await attached();
    const run = await leftBehind(e);
    e.host.online = true;
    await e.service.remove(ORG, run.workflowId, OWNER);
    expect(e.host.files()).toEqual([]);
  });

  it("[TC-PDAUTO-236] a host that is still away when the workflow is deleted is asked once, and the log says what stayed there", async () => {
    const warn = spyOn(ProductLogger.prototype, "warn").mockImplementation(() => undefined);
    try {
      const e = await attached();
      const run = await leftBehind(e);
      const left = e.host.files();
      await e.service.remove(ORG, run.workflowId, OWNER);
      const lines = () => warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("dry run"));
      expect(lines()).toEqual([`A dry run's issue files were left on a host run=${run.id} host=${BUILD}`]);
      // The run went with its workflow: the host is not asked again when it is back.
      e.host.online = true;
      await e.engine.sweep();
      await e.settle();
      expect([left.length, e.host.files(), lines().length]).toEqual([2, left, 1]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("[TC-PDFLOW-847] [TC-PDFLOW-848] going on from a dry run whose files are gone", () => {
  const refusal = (attempt: Promise<unknown>): Promise<unknown> => attempt.then(() => null, (error: { code: string; details: unknown }) => [error.code, error.details]);

  it("[TC-PDFLOW-847] is refused after the save, names it, and goes from the save itself", async () => {
    const e = await attached();
    const run = await e.start(saving(NAMED, [command("work")]), {}, FILES);
    expect(await refusal(e.service.continuePreview(ORG, run.id, OWNER, "work"))).toEqual(["CONTINUE_FILES_GONE", { nodeId: "read" }]);
    expect(await refusal(e.service.continueRun(ORG, run.id, OWNER, { nodeId: "work" }))).toEqual(["CONTINUE_FILES_GONE", { nodeId: "read" }]);
    const seen = watching(e);
    const next = await e.service.continueRun(ORG, run.id, OWNER, { nodeId: "read" });
    await e.settle();
    const ended = await e.run(next.id);
    expect([ended.status, ended.dryRun, ended.dryRunFiles]).toEqual(["succeeded", true, "removed"]);
    expect(seen[0]?.every((path) => path.startsWith(`${folderOf(next.id)}/`))).toBe(true);
    expect([seen[0]?.length, e.host.files()]).toEqual([2, []]);
  });

  it("[TC-PDFLOW-847] [TC-PDAUTO-235] so is trying a later step again in the ended run, or passing over it, for what follows would read what is gone", async () => {
    const e = await attached();
    e.answers.set("work", { exitCode: 1 });
    const run = await e.start(saving(NAMED, [command("work")]), {}, FILES);
    const ended = await e.run(run.id);
    const step = (await e.steps(run.id)).get("work")!;
    for (const again of [() => e.service.retryStep(ORG, run.id, step.id, OWNER, ended.revision), () => e.service.skipStep(ORG, run.id, step.id, OWNER, ended.revision)]) {
      expect(await refusal(again())).toEqual(["CONTINUE_FILES_GONE", { nodeId: "read" }]);
    }
    expect(await e.run(run.id)).toEqual(ended);
  });

  it("[TC-PDFLOW-848] a save that is tried again writes to a new folder, and all of the run's go with it", async () => {
    const e = await attached();
    e.host.capabilities = ["files"];
    const run = await e.start(saving(NAMED, [command("look")]), {}, FILES);
    expect([run.status, await state(e, run.id)]).toEqual(["failed", "removed"]);
    e.host.capabilities = ["files", "files-transfer-v1"];
    const seen = watching(e);
    const before = (await e.steps(run.id)).get("read")!;
    await e.service.retryStep(ORG, run.id, before.id, OWNER, (await e.run(run.id)).revision);
    await e.settle();
    expect((await e.run(run.id)).status).toBe("succeeded");
    expect(seen[0]?.every((path) => path.startsWith(`${folderOf(run.id)}/`))).toBe(true);
    expect([seen[0]?.length, e.host.files(), await state(e, run.id)]).toEqual([2, [], "removed"]);
  });
});

describe("[TC-PDFLOW-849] the setting is a dry run's", () => {
  it("[TC-PDFLOW-849] is refused without dryRun, and nothing starts", async () => {
    const e = await attached();
    const { id } = await e.service.create(ORG, OWNER, saving(NAMED));
    const refused = await e.service.runManual(ORG, id, OWNER, {}, { allowDisabled: true, dryRunFiles: true }).then(() => null, (error: { code: string; statusCode: number }) => [error.code, error.statusCode]);
    expect(refused).toEqual(["VALIDATION_ERROR", 400]);
    expect(await e.db.getRepository(WorkflowRun).count()).toBe(0);
  });
});
