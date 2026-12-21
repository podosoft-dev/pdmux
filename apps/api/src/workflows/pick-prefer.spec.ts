import { afterEach, describe, expect, it } from "bun:test";

import type { HostView } from "../hosts/host-view";
import { cleanEngineRuns, flow, HOST, ORG, OWNER, type Json } from "./engine-run.fixture";
import { fleet, MINUTE, reported, type Fleet } from "./pick-fleet.fixture";
import type { HostInReach } from "./pick-look";
import { PREFER_LISTED, readPrefer, type PreferOutput } from "./pick-prefer";
import { definitionForSharedReader, runForSharedReader } from "./run-redaction";
import { WorkflowStep } from "./workflow.entity";

/** Which hosts a `session.pick` tries first when its `prefer` names some, and what it says of the names. */

afterEach(cleanEngineRuns);

const MOST: Json = { order: "mostRemaining", program: "claude" };
const CHOSEN = "{{ nodes.choose.output.stdout }}";

/** Three hosts of which `order` takes h2 first and h1 last. */
async function three(): Promise<Fleet> {
  const at = await fleet({ h1: ["w1", "w2"], h2: ["w1"], h3: ["w1"] });
  for (const [id, weekly] of [["h1", 20], ["h2", 80], ["h3", 50]] as const) at.views[id] = { usage: [reported(at.f.clock.now + MINUTE, { weekly })] };
  return at;
}

/** Runs a pick with `prefer` written as it is, and says which session it took and what it says of the names. */
async function picked(at: Fleet, prefer: string, config: Json = MOST): Promise<[string, PreferOutput | undefined]> {
  const { output } = await at.pick(await at.start(await at.workflow({ ...config, prefer })));
  return [`${String(output?.hostId)}/${String(output?.sessionName)}`, output?.prefer as PreferOutput | undefined];
}

describe("[TC-PDAUTO-610] prefer moves hosts to the front, and does nothing else", () => {
  it("[TC-PDAUTO-610] the host it names is tried first, and the others follow in their order", async () => {
    const at = await three();
    expect(await picked(at, "h1")).toEqual(["h1/w1", { used: [{ hostId: "h1", hostLabel: "h1" }], ignored: [] }]);
    at.refused.add("h1/w1").add("h1/w2");
    expect((await picked(at, "h1"))[0]).toBe("h2/w1");
    at.refused.add("h2/w1");
    expect((await picked(at, "h1"))[0]).toBe("h3/w1");
  });

  it("[TC-PDAUTO-634] a host it names that refuses one session is tried for its others before any other host, in every order", async () => {
    for (const config of [MOST, {}, { order: "leastRecent" }]) {
      const at = await three();
      at.refused.add("h1/w1");
      expect([config, await picked(at, "h1", config)]).toEqual([config, ["h1/w2", { used: [{ hostId: "h1", hostLabel: "h1" }], ignored: [] }]]);
      // And then the others, as their order has them.
      at.refused.add("h1/w2");
      expect((await picked(at, "h1", config))[0]).toBe("h2/w1");
    }
  });

  it.each<[string, Json, string]>([["listed", {}, "h3/w1"], ["least recently taken", { order: "leastRecent" }, "h3/w1"], ["most left", MOST, "h3/w1"]])("[TC-PDAUTO-610] with every order: %s", async (_name, config, first) => {
    expect((await picked(await three(), "h3", config))[0]).toBe(first);
  });

  it("[TC-PDAUTO-610] it takes no host the step may not take, and says so", async () => {
    const at = await three();
    at.views.h1 = { ...at.views.h1, online: false };
    at.views.h3 = { ...at.views.h3, tags: ["other"] };
    at.views.h2 = { ...at.views.h2, tags: ["build"] };
    const tagged = { ...MOST, tags: ["build"] };
    expect(await picked(at, "h3\nh9", tagged)).toEqual(["h2/w1", { used: [], ignored: [{ name: "h3", reason: "unknown" }, { name: "h9", reason: "unknown" }] }]);
    expect(await picked(at, "h1")).toEqual(["h2/w1", { used: [], ignored: [{ name: "h1", reason: "not-candidate" }] }]);
  });

  it("[TC-PDAUTO-610] an empty one, and one whose step did not run, leave the order as it is", async () => {
    const at = await three();
    expect(await picked(at, "  \n , ")).toEqual(["h2/w1", undefined]);
    const { id } = await at.f.service.create(ORG, OWNER, flow([
      { id: "look", type: "session.look", config: { pick: "pick" } },
      { id: "choose", type: "host.exec", config: { hostId: HOST, command: "choose", args: [] } },
      { id: "pick", type: "session.pick", config: { want: "shell", ...MOST, prefer: CHOSEN } },
    ], [["start", "look"], ["look", "pick", "clear"], ["look", "choose", "unclear"], ["choose", "pick"]]));
    const { status, output } = await at.pick(await at.start(id));
    expect([status, output?.hostId, output && "prefer" in output]).toEqual(["succeeded", "h2", false]);
  });

  it("[TC-PDAUTO-610] a step that waits goes by it when a session comes free, and writes nothing new before that", async () => {
    const at = await three();
    for (const name of ["h1/w1", "h1/w2", "h2/w1", "h3/w1"]) at.sessions[name] = { activity: { state: "busy", source: "process" } as never };
    const run = await at.start(await at.workflow({ ...MOST, prefer: "h3, nobody" }));
    expect([(await at.pick(run)).status, (await at.pick(run)).output?.prefer]).toEqual(["waiting", { used: [], ignored: [{ name: "h3", reason: "not-candidate" }, { name: "nobody", reason: "unknown" }] }]);
    const steps = at.f.db.getRepository(WorkflowStep);
    const written: unknown[] = [];
    const update = steps.update.bind(steps);
    steps.update = async (criteria, patch) => {
      if ("output" in patch) written.push(patch.output);
      return update(criteria, patch);
    };
    await at.beat("h1");
    expect(written).toEqual([]);
    delete at.sessions["h2/w1"];
    delete at.sessions["h3/w1"];
    await at.beat("h3");
    expect((await at.pick(run)).output).toMatchObject({ hostId: "h3", prefer: { used: [{ hostId: "h3", hostLabel: "h3" }], ignored: [{ name: "nobody", reason: "unknown" }] } });
  });

  it("[TC-PDAUTO-610] in a repeat group it reads the answer of its own pass", async () => {
    const at = await fleet({ [HOST]: ["w1", "w2"], h2: ["w1", "w2"] });
    const left = (h1: number, h2: number): void => {
      at.views[HOST] = { usage: [reported(at.f.clock.now + MINUTE, { weekly: h1 })] };
      at.views.h2 = { usage: [reported(at.f.clock.now + MINUTE, { weekly: h2 })] };
    };
    left(51, 50);
    at.f.answers.set("choose", { stdout: "h2\n" });
    // Plain by the second pass, which asks nobody: the script's answer of the first one is about another moment.
    at.during.look = async () => left(90, 10);
    const inside = { group: "loop" };
    const { id } = await at.f.service.create(ORG, OWNER, flow([
      { id: "loop", type: "repeat", config: { max: 2 } },
      { id: "look", type: "session.look", config: { pick: "pick" }, ...inside },
      { id: "choose", type: "host.exec", config: { hostId: HOST, command: "choose", args: [] }, ...inside },
      { id: "pick", type: "session.pick", config: { want: "shell", ...MOST, prefer: CHOSEN }, ...inside },
    ], [["start", "loop"], ["look", "choose", "unclear"], ["look", "pick", "clear"], ["choose", "pick"], ["pick", "loop"]]));
    const { steps } = await at.f.service.getRun(ORG, await at.start(id), OWNER);
    const picks = steps.filter((step) => step.nodeId === "pick").sort((a, b) => a.pass - b.pass);
    expect(picks.map(({ pass, output }) => [pass, output?.hostId, output?.prefer !== undefined])).toEqual([[1, "h2", true], [2, HOST, false]]);
  });
});

const inReach = (...labels: string[]): HostInReach[] => labels.map((label, index) => ({ view: { id: `id-${index}`, label } as HostView, reason: null, free: 1, sessions: [] }));
const read = (text: string, reach: HostInReach[]): ReturnType<typeof readPrefer> => readPrefer(text, reach, reach.map(({ view }) => ({ hostId: view.id })));

describe("[TC-PDAUTO-611] how prefer names hosts", () => {
  const reach = inReach("build one", "build two", "rack 1, left", "id-0");

  it.each<[string, string, string[]]>([
    ["an id", "id-1", ["id-1"]],
    ["a name", "build two", ["id-1"]],
    ["what a command printed", "  build two \r\n", ["id-1"]],
    ["several lines", "build two\n\nbuild one\n", ["id-1", "id-0"]],
    ["commas", "build two, id-0", ["id-1", "id-0"]],
    ["both", "id-2,build two\nbuild one", ["id-2", "id-1", "id-0"]],
    ["a JSON array", `["build two", "id-2"]`, ["id-1", "id-2"]],
    ["a JSON array over several lines", `[\n  "build two",\n  "rack 1, left"\n]`, ["id-1", "id-2"]],
    ["a name with a comma, on a line of its own", "rack 1, left\nbuild two", ["id-2", "id-1"]],
    ["one host twice", "id-1\nbuild two", ["id-1"]],
    ["an id that is also another host's name: the id counts", "id-0", ["id-0"]],
  ])("[TC-PDAUTO-611] %s", (_name, text, hostIds) => {
    const found = read(text, reach);
    expect(found.hostIds).toEqual(hostIds);
    expect(found.said?.ignored).toEqual([]);
  });

  it.each<[string, string, PreferOutput["ignored"]]>([
    ["a name in other letters", "Build One", [{ name: "Build One", reason: "unknown" }]],
    ["a sentence", "I would take build two.", [{ name: "I would take build two.", reason: "unknown" }]],
    ["an array that is none", `["build two"`, [{ name: `["build two"`, reason: "unknown" }]],
    ["an array of something else", `[{"hostId":"id-1"},null]`, [{ name: `{"hostId":"id-1"}`, reason: "unknown" }, { name: "null", reason: "unknown" }]],
  ])("[TC-PDAUTO-611] does not guess at %s", (_name, text, ignored) => {
    expect(read(text, reach)).toEqual({ hostIds: [], said: { used: [], ignored } });
  });

  it("[TC-PDAUTO-611] leaves a name that two hosts have, and takes one of them by its id", () => {
    const twins = inReach("build", "build", "other");
    expect(read("build\nother", twins)).toMatchObject({ hostIds: ["id-2"], said: { ignored: [{ name: "build", reason: "ambiguous" }] } });
    expect(read("id-1", twins).hostIds).toEqual(["id-1"]);
  });

  it("[TC-PDAUTO-611] lists so many names, each cut by whole characters, and counts the rest", () => {
    const many = inReach(...Array.from({ length: PREFER_LISTED + 3 }, (_, index) => `host ${index}`));
    const found = read([...many.map(({ view }) => view.label), ...Array.from({ length: PREFER_LISTED + 1 }, (_, index) => `${index}${"🛠".repeat(100)}`)].join("\n"), many);
    expect(found.hostIds).toHaveLength(PREFER_LISTED + 3);
    expect([found.said?.used.length, found.said?.usedMore, found.said?.ignored.length, found.said?.ignoredMore]).toEqual([PREFER_LISTED, 3, PREFER_LISTED, 1]);
    expect(found.said?.ignored[0]?.name).toBe(`0${"🛠".repeat(63)}…`);
  });

  it("[TC-PDAUTO-611] an author may write several hosts in the setting", async () => {
    expect((await picked(await three(), "h9, h3\nh1"))[0]).toBe("h3/w1");
  });
});

describe("[TC-PDAUTO-635] a run that continues an earlier one", () => {
  const chosen = (prefer: string): Json => flow([
    { id: "look", type: "session.look", config: { pick: "pick" } },
    { id: "choose", type: "host.exec", config: { hostId: HOST, command: "choose", args: [] } },
    { id: "pick", type: "session.pick", config: { want: "shell", ...MOST, prefer } },
    { id: "last", type: "host.exec", config: { hostId: HOST, command: "last", args: [] } },
  ], [["start", "look"], ["look", "choose"], ["look", "choose", "unclear"], ["choose", "pick"], ["pick", "last"]]);

  /** A run that took h3, for what it asked said so, and failed after; then `h1` is what would be said. */
  async function earlier(prefer: string): Promise<{ at: Fleet; from(nodeId: string): Promise<[unknown, unknown, number]> }> {
    const at = await three();
    at.f.answers.set("choose", { stdout: "h3\n" }).set("last", { exitCode: 2 });
    const runId = await at.start((await at.f.service.create(ORG, OWNER, chosen(prefer))).id);
    expect((await at.pick(runId)).output).toMatchObject({ hostId: "h3", prefer: { used: [{ hostId: "h3" }] } });
    at.f.answers.set("choose", { stdout: "h1\n" });
    const asked = (): number => at.f.out.filter((one) => one.what.command === "choose").length;
    return {
      at,
      async from(nodeId) {
        const before = asked();
        const { id } = await at.f.service.continueRun(ORG, runId, OWNER, { nodeId, confirm: true });
        await at.f.settle();
        const { output } = await at.pick(id);
        return [output?.hostId, (output?.prefer as PreferOutput | undefined)?.used.map(({ hostId }) => hostId), asked() - before];
      },
    };
  }

  it("[TC-PDAUTO-635] from its pick goes by the order, and not by what the earlier run was told", async () => {
    const { from } = await earlier(CHOSEN);
    expect(await from("pick")).toEqual(["h2", undefined, 0]);
  });

  it.each(["look", "choose"])("[TC-PDAUTO-635] from %s asks again and goes by that", async (nodeId) => {
    const { from } = await earlier(CHOSEN);
    expect(await from(nodeId)).toEqual(["h1", ["h1"], 1]);
  });

  it("[TC-PDAUTO-635] from its pick still prefers a host that its author wrote", async () => {
    const { from } = await earlier("h3");
    expect(await from("pick")).toEqual(["h3", ["h3"], 0]);
  });
});

describe("[TC-PDAUTO-614] a run read through a team share", () => {
  it.each([["took a session", false], ["waits for one", true]])("[TC-PDAUTO-614] does not say whom its pick preferred, when it %s", async (_name, waits) => {
    const at = await fleet({ "machine-1": ["w1"], "machine-2": ["w1"] });
    at.views["machine-1"] = { label: "secret-1" };
    if (waits) for (const name of ["machine-1/w1", "machine-2/w1"]) at.sessions[name] = { activity: { state: "busy", source: "process" } as never };
    const run = await at.f.service.getRun(ORG, await at.start(await at.workflow({ prefer: "secret-1, secret-9" })), OWNER);
    const pickOf = ({ steps }: typeof run): Json | null | undefined => steps.find((step) => step.nodeId === "pick")?.output;
    expect(pickOf(run)?.prefer).toBeDefined();
    const shared = runForSharedReader(run);
    expect(pickOf(shared)).not.toHaveProperty("prefer");
    expect(JSON.stringify(shared)).not.toMatch(/secret-|machine-/);
  });

  it("[TC-PDAUTO-614] its definition does not name them either, and another setting of that name stays", () => {
    const nodes = [{ id: "pick", type: "session.pick", config: { want: "shell", prefer: "secret-1" } }, { id: "other", type: "host.exec", config: { command: "x", prefer: "kept" } }];
    expect(definitionForSharedReader({ nodes })).toEqual({ nodes: [{ id: "pick", type: "session.pick", config: { want: "shell" } }, { id: "other", type: "host.exec", config: { command: "x", prefer: "kept" } }] } as never);
  });
});
