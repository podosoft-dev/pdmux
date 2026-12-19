import { afterEach, describe, expect, it } from "bun:test";

import { cleanTeamFixtures, OWNER_SCOPE, plainFlow, teamFixture } from "./team-workflow.fixture";
import { WorkflowRun, WorkflowStep } from "./workflow.entity";

/** What a shared reader of a workflow gets of its definition, and the owner's own personal workflows while an organization is active. */
afterEach(cleanTeamFixtures);

const BOX = "00000000-0000-4000-8000-0000000000a1";
const FOLDER = "/home/owner/src/app";
const HOST_LABEL = "owner-build-box";
const SESSION_KEY = "owner-session-key-7";
const at = { x: 0, y: 0 };

function onHost(): Record<string, unknown> {
  return plainFlow({
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "build", type: "host.exec", config: { hostId: BOX, command: "make", cwd: FOLDER }, position: at },
    ],
    edges: [{ id: "e1", from: "start", to: "build", when: "success" }],
  });
}

describe("a shared reader of a workflow", () => {
  it("[TC-PDTEAM-171] at view the workflow and a version name no folder and no host; the owner reads both", async () => {
    const f = await teamFixture();
    const id = await f.save(onHost());
    await f.share(id, "view");
    f.as("member");
    for (const path of [`/workflows/${id}`, `/workflows/${id}/versions/1`]) {
      const response = await f.request("GET", path);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect([path, text.includes(FOLDER), text.includes(BOX)]).toEqual([path, false, false]);
      // The steps are still there to draw.
      expect([path, text.includes('"command":"make"')]).toEqual([path, true]);
    }
    // The owner-only export stays the owner's.
    expect((await f.request("GET", `/workflows/${id}/export`)).status).toBe(403);
    f.as("owner");
    for (const path of [`/workflows/${id}`, `/workflows/${id}/versions/1`, `/workflows/${id}/export`]) {
      const text = await (await f.request("GET", path)).text();
      expect([path, text.includes(FOLDER), text.includes(BOX)]).toEqual([path, true, true]);
    }
  });
});

describe("a shared reader of a run", () => {
  it("[TC-PDTEAM-174] the run's definition, steps and the sessions typed into name no folder, host or session; the owner reads them", async () => {
    const f = await teamFixture();
    const id = await f.save(onHost());
    await f.share(id, "view");
    const runId = ((await (await f.start(id)).json()) as { run: { id: string } }).run.id;
    // A person changed the run, so it carries its own definition.
    await f.db.getRepository(WorkflowRun).update({ id: runId }, { definition: JSON.stringify(onHost()) });
    await f.db.getRepository(WorkflowStep).insert({
      id: crypto.randomUUID(), runId, organizationId: OWNER_SCOPE, nodeId: "build", nodeType: "session.pick", status: "succeeded", attempt: 1, wakes: 0, branch: null,
      output: { leaseId: "lease-1", hostId: BOX, sessionKey: SESSION_KEY, cwd: FOLDER, sessionName: "main" },
      code: null, message: null, hostId: BOX, wakeKind: null, wakeKey: null, deadlineAt: null, wakeAt: null, dispatchId: null, decision: null,
      carriedFromRunId: null, cleanup: false, pass: 0, startedAt: new Date(), finishedAt: new Date(),
    });
    const picked = { nodeId: "build", hostId: BOX, hostLabel: HOST_LABEL, backend: "tmux" as const, sessionKey: SESSION_KEY, sessionName: "main" };
    f.leases.stopped = [{ ...picked, leaseId: "lease-1", intervenedAt: "2026-12-17T00:00:00.000Z", intervenedBy: null }];
    f.leases.typed = [{ ...picked, typedAt: "2026-12-17T00:00:00.000Z", typedBy: null }];

    f.as("member");
    const response = await f.request("GET", `/workflows/runs/${runId}`);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect({ folder: text.includes(FOLDER), host: text.includes(BOX), label: text.includes(HOST_LABEL), session: text.includes(SESSION_KEY) }).toEqual({ folder: false, host: false, label: false, session: false });
    const run = (JSON.parse(text) as { run: { definition: unknown; steps: unknown[]; stopped: unknown[]; typedSinceEnd: unknown[] } }).run;
    // What is left still draws the run and says where somebody typed.
    expect([run.definition !== null, run.steps.length, run.stopped.length, run.typedSinceEnd.length]).toEqual([true, 1, 1, 1]);
    expect(run.stopped[0]).toMatchObject({ nodeId: "build", sessionName: "main" });

    f.as("owner");
    const own = await (await f.request("GET", `/workflows/runs/${runId}`)).text();
    expect({ folder: own.includes(FOLDER), host: own.includes(BOX), label: own.includes(HOST_LABEL), session: own.includes(SESSION_KEY) }).toEqual({ folder: true, host: true, label: true, session: true });
  });
});

describe("a shared reader of a run's steps", () => {
  const HOME = "/home/owner/";
  const REPLY = "The build passed; the log is at /var/log/build.log.";
  const stepRow = (runId: string, nodeId: string, nodeType: string, output: Record<string, unknown>, hookNote: WorkflowStep["hookNote"] = null): Partial<WorkflowStep> => ({
    id: crypto.randomUUID(), runId, organizationId: OWNER_SCOPE, nodeId, nodeType, status: "succeeded", attempt: 1, wakes: 0, branch: null,
    output, hookNote, code: null, message: null, hostId: BOX, wakeKind: null, wakeKey: null, deadlineAt: null, wakeAt: null, dispatchId: null, decision: null,
    carriedFromRunId: null, cleanup: false, pass: 0, startedAt: new Date(), finishedAt: new Date(),
  });
  const ownerSide = (runId: string): Array<Partial<WorkflowStep>> => [
    // The hook note names the host its hooks were read from.
    stepRow(runId, "build", "agent.task", { text: REPLY, path: "pdmux-tasks/run/build-p0-a1.txt", trustedFolder: FOLDER, transcriptPath: `${HOME}.claude/t.jsonl`, noteFolder: true },
      { program: "claude", state: "absent", found: null, expected: null, missing: [], fallbacks: [], hostId: BOX }),
    // An issue saved to the host: the folder, its absolute path and each file's path are the owner's.
    stepRow(runId, "save", "issue.get", {
      key: "ABC-1",
      saved: { folder: "pdmux-issues/ABC-1", issuePath: "pdmux-issues/ABC-1/issue.md", issueCut: false, bytes: 10, path: `${HOME}pdmux-issues/ABC-1`,
        files: [{ name: "01-log.txt", path: "pdmux-issues/ABC-1/01-log.txt", size: 10, mediaType: "text/plain" }] },
      skipped: [],
    }),
    // A command that reported where its AI's conversation is kept (docs/WORKFLOWS.md 3.16.2), and printed it doing so.
    stepRow(runId, "work", "host.exec", { exitCode: 0, stdout: `done\npdmux-report: {"costUsd": 0.42, "transcriptPath": "${HOME}.claude/t.jsonl"}\n`, stderr: "", truncated: false, timedOut: false, costUsd: 0.42, transcriptPath: `${HOME}.claude/t.jsonl` }),
  ];
  const leaks = (text: string) => ({ host: text.includes(BOX), home: text.includes(HOME.slice(0, -1) + "/pdmux") || text.includes(`${HOME}.claude`), folder: text.includes(FOLDER), saved: text.includes("pdmux-issues/"), task: text.includes("pdmux-tasks/") });
  const none = { host: false, home: false, folder: false, saved: false, task: false };

  it("[TC-PDTEAM-183] no hook note host, saved folder or path, or task file reaches a shared reader; the reply and the names stay; the owner reads all", async () => {
    const f = await teamFixture();
    const id = await f.save(onHost());
    await f.share(id, "view");
    const runId = ((await (await f.start(id)).json()) as { run: { id: string } }).run.id;
    await f.db.getRepository(WorkflowStep).save(ownerSide(runId));

    f.as("member");
    const text = await (await f.request("GET", `/workflows/runs/${runId}`)).text();
    expect(leaks(text)).toEqual(none);
    const steps = (JSON.parse(text) as { run: { steps: Array<{ nodeId: string; output: Record<string, unknown> | null; hookNote: Record<string, unknown> | null }> } }).run.steps;
    const byNode = new Map(steps.map((step) => [step.nodeId, step]));
    // What the agent said is the shared content, path and all; the note still says what the hooks lacked.
    expect(byNode.get("build")?.output).toMatchObject({ text: REPLY, noteFolder: true });
    expect(byNode.get("build")?.hookNote).toMatchObject({ program: "claude", state: "absent" });
    expect(byNode.get("save")?.output).toMatchObject({ key: "ABC-1", saved: { bytes: 10, files: [{ name: "01-log.txt", size: 10 }] } });

    expect(byNode.get("work")?.output).toMatchObject({ costUsd: 0.42, stdout: 'done\npdmux-report: {"costUsd": 0.42} [the rest is withheld]\n' });

    f.as("owner");
    expect(leaks(await (await f.request("GET", `/workflows/runs/${runId}`)).text())).toEqual({ host: true, home: true, folder: true, saved: true, task: true });
  });
});

describe("the owner's own personal workflow while an organization is active", () => {
  it("[TC-PDTEAM-172] with the switch on it is edited, turned off, exported and deleted in its own scope; with it off it is not there", async () => {
    const f = await teamFixture();
    const id = await f.save();
    f.as("owner", { session: { activeOrganizationId: "org-1" } });
    f.state.sharing = false;
    expect((await f.request("GET", `/workflows/${id}/export`)).status).toBe(404);
    f.state.sharing = true;
    expect((await f.request("PUT", `/workflows/${id}`, { definition: plainFlow({ name: "Deploy 2" }) })).status).toBe(200);
    expect((await f.request("PATCH", `/workflows/${id}`, { enabled: false })).status).toBe(200);
    const exported = await f.request("GET", `/workflows/${id}/export`);
    expect(exported.status).toBe(200);
    expect(((await exported.json()) as { name: string }).name).toBe("Deploy 2");
    // Another person in the same organization does not reach it this way.
    f.as("member", { session: { activeOrganizationId: "org-1" } });
    expect((await f.request("DELETE", `/workflows/${id}`)).status).toBe(404);
    f.as("owner", { session: { activeOrganizationId: "org-1" } });
    expect((await f.request("DELETE", `/workflows/${id}`)).status).toBe(200);
  });
});

describe("what a shared reader is told of their own reach", () => {
  it("[TC-PDTEAM-187] the workflow names the team it came through and the level; the owner's has no such field", async () => {
    const f = await teamFixture();
    const id = await f.save();
    await f.share(id, "view");
    f.as("member");
    const read = async (): Promise<Record<string, unknown>> => ((await (await f.request("GET", `/workflows/${id}`)).json()) as { workflow: Record<string, unknown> }).workflow;
    expect((await read()).sharing).toEqual({ origin: "team", share: { teamId: "t1", teamName: "t1", level: "view" } });
    await f.unshare(id);
    await f.share(id, "run");
    expect((await read()).sharing).toEqual({ origin: "team", share: { teamId: "t1", teamName: "t1", level: "run" } });
    f.as("owner");
    expect("sharing" in (await read())).toBe(false);
  });

  it("[TC-PDTEAM-188] a run names the team, the level and whether the reader started it; the owner's has neither", async () => {
    const f = await teamFixture();
    const id = await f.save();
    await f.share(id, "run");
    const startAs = async (who: string): Promise<string> => {
      f.as(who);
      return ((await (await f.start(id)).json()) as { run: { id: string } }).run.id;
    };
    const mine = await startAs("member");
    const owners = await startAs("owner");
    const read = async (runId: string): Promise<Record<string, unknown>> => ((await (await f.request("GET", `/workflows/runs/${runId}`)).json()) as { run: Record<string, unknown> }).run;
    f.as("member");
    const share = { origin: "team", share: { teamId: "t1", teamName: "t1", level: "run" } };
    expect([(await read(mine)).sharing, (await read(mine)).startedByYou]).toEqual([share, true]);
    expect([(await read(owners)).sharing, (await read(owners)).startedByYou]).toEqual([share, false]);
    // Another member of the team did not start the member's run.
    f.as("other");
    expect((await read(mine)).startedByYou).toBe(false);
    f.as("owner");
    for (const runId of [mine, owners]) {
      const run = await read(runId);
      expect(["sharing" in run, "startedByYou" in run]).toEqual([false, false]);
    }
  });
});

describe("other people's ids, for a shared reader", () => {
  const gate = (approvers: string[]): Record<string, unknown> => plainFlow({
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "gate", type: "approval", config: { title: "Ship?", options: [{ id: "go", label: "Go" }], approvers }, position: at },
    ],
    edges: [{ id: "e1", from: "start", to: "gate", when: "success" }],
  });

  it("[TC-PDTEAM-193] no approver id, nobody's id who decided or changed a run, and no key id reach the reader; the names stay; the owner reads all", async () => {
    const f = await teamFixture();
    const id = await f.save(gate(["other"]));
    await f.share(id, "view");
    const runId = ((await (await f.start(id)).json()) as { run: { id: string } }).run.id;
    const stepId = await f.waitingApproval(runId, ["other"]);
    await f.db.getRepository(WorkflowStep).update({ id: stepId }, {
      status: "succeeded",
      decision: { option: "go", byId: "other", byName: "Name of other", at: "2026-12-18T00:00:00.000Z", via: { kind: "api", keyId: "key-of-other-77", keyName: "Laptop" } },
    });
    await f.db.getRepository(WorkflowRun).update({ id: runId }, {
      definition: JSON.stringify(gate(["other"])),
      changes: [{ at: "2026-12-18T00:00:00.000Z", byId: "other", byName: "Name of other", action: "pause", revision: 1 }],
    });

    const ids = (text: string) => ({ other: text.includes('"other"'), key: text.includes("key-of-other-77"), approvers: text.includes('"approvers"'), byId: text.includes('"byId"') });
    f.as("member");
    for (const path of [`/workflows/${id}`, `/workflows/${id}/versions/1`, `/workflows/runs/${runId}`]) {
      const text = await (await f.request("GET", path)).text();
      expect([path, ids(text)]).toEqual([path, { other: false, key: false, approvers: false, byId: false }]);
    }
    const run = ((await (await f.request("GET", `/workflows/runs/${runId}`)).json()) as { run: { steps: Array<{ decision: Record<string, unknown> | null }>; changes: Array<Record<string, unknown>> } }).run;
    // Who decided and who changed the run are still said, by name, and the key by its name.
    expect(run.steps[0]?.decision).toMatchObject({ option: "go", byName: "Name of other", via: { kind: "api", keyName: "Laptop" } });
    expect(run.changes[0]).toMatchObject({ byName: "Name of other", action: "pause" });

    f.as("owner");
    for (const path of [`/workflows/${id}`, `/workflows/${id}/versions/1`, `/workflows/runs/${runId}`]) {
      const text = await (await f.request("GET", path)).text();
      expect([path, ids(text).other, ids(text).approvers]).toEqual([path, true, true]);
    }
    expect(ids(await (await f.request("GET", `/workflows/runs/${runId}`)).text())).toEqual({ other: true, key: true, approvers: true, byId: true });
  });
});
