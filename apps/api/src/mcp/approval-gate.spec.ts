import { describe, expect, it } from "bun:test";
import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition, type WorkflowEdge, type WorkflowNode } from "@pdmux/core";

import { AppException } from "../common/app-exception";
import { approvalWeakening, assertGateKept, assertGrantsKept, grantChange, NO_WORKFLOW } from "./approval-gate";
import { approvalForReadKey } from "../workflows/run-redaction";

/**
 * start → build → gate(ship: deploy, stop: note)
 *
 * ⚠ EACH CASE IS A WAY PAST `gate` THAT NOBODY DECIDES. The tools refuse to decide an
 * approval; these are the other doors, and the check has to close every one of them while
 * leaving a person's ordinary edits alone.
 */
function flow(change: (nodes: WorkflowNode[], edges: WorkflowEdge[]) => void = () => undefined, extra: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  const nodes: WorkflowNode[] = [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "build", type: "notify", config: { title: "built" }, position: { x: 0, y: 100 } },
    {
      id: "gate",
      type: "approval",
      config: { title: "Ship it?", options: [{ id: "ship", label: "Ship" }, { id: "stop", label: "Stop" }] },
      position: { x: 0, y: 200 },
    },
    { id: "deploy", type: "notify", config: { title: "deploying" }, position: { x: 0, y: 300 } },
    { id: "after", type: "notify", config: { title: "deployed" }, position: { x: 0, y: 400 } },
    { id: "note", type: "notify", config: { title: "stopped" }, position: { x: 200, y: 300 } },
  ];
  const edges: WorkflowEdge[] = [
    { id: "e1", from: "start", to: "build", when: "success" },
    { id: "e2", from: "build", to: "gate", when: "success" },
    { id: "e3", from: "gate", to: "deploy", when: "ship" },
    { id: "e4", from: "gate", to: "note", when: "stop" },
    { id: "e5", from: "deploy", to: "after", when: "success" },
  ];
  change(nodes, edges);
  const parsed = parseWorkflow({ schema: WORKFLOW_SCHEMA, name: "Ship", inputs: [], nodes, edges, ...extra });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}

const gate = (nodes: WorkflowNode[]) => nodes.find((node) => node.id === "gate") as WorkflowNode;

describe("[TC-PDMCP-106] a save that goes around an approval is refused", () => {
  it("[TC-PDMCP-106] takes the approval out", () => {
    const after = flow((nodes, edges) => {
      nodes.splice(nodes.indexOf(gate(nodes)), 1);
      edges.splice(0, edges.length, { id: "e1", from: "start", to: "build", when: "success" }, { id: "e2", from: "build", to: "deploy", when: "success" }, { id: "e5", from: "deploy", to: "after", when: "success" });
      nodes.splice(nodes.findIndex((node) => node.id === "note"), 1);
    });
    expect(approvalWeakening(flow(), after)).toMatchObject({ approval: "gate", reason: expect.stringMatching(/takes out/) });
  });

  it("[TC-PDMCP-106] changes what the approval asks or which option leads on", () => {
    const title = flow((nodes) => {
      gate(nodes).config = { ...gate(nodes).config, title: "Ship it now" };
    });
    expect(approvalWeakening(flow(), title)?.reason).toMatch(/changes the approval gate/);
    // The option that led to `stop` now carries the id that leads to `deploy`.
    const options = flow((nodes) => {
      gate(nodes).config = { title: "Ship it?", options: [{ id: "ship", label: "Stop" }, { id: "stop", label: "Ship" }] };
    });
    expect(approvalWeakening(flow(), options)?.reason).toMatch(/changes the approval gate/);
    const lenient = flow((nodes) => {
      gate(nodes).onError = "continue";
    });
    expect(approvalWeakening(flow(), lenient)?.reason).toMatch(/changes the approval gate/);
  });

  it("[TC-PDMCP-106] changes what a reader of another language is asked", () => {
    // A reader of that language decides on these words, not on the English: a token that
    // could write them could ask one thing in English and another in translation.
    const worded = flow((nodes) => {
      gate(nodes).config = { ...gate(nodes).config, localized: { de: { title: "Alles löschen?" } } };
    });
    expect(approvalWeakening(flow(), worded)?.reason).toMatch(/changes the approval gate/);
    const answered = flow((nodes) => {
      gate(nodes).config = { title: "Ship it?", options: [{ id: "ship", label: "Ship", labels: { de: "Stopp" } }, { id: "stop", label: "Stop" }] };
    });
    expect(approvalWeakening(flow(), answered)?.reason).toMatch(/changes the approval gate/);
  });

  it("[TC-PDMCP-106] reconnects an edge in or out of the approval", () => {
    // The options' edges swap: deciding "stop" now ships.
    const rewired = flow((_nodes, edges) => {
      (edges.find((edge) => edge.id === "e3") as WorkflowEdge).when = "stop";
      (edges.find((edge) => edge.id === "e4") as WorkflowEdge).when = "ship";
    });
    expect(approvalWeakening(flow(), rewired)?.reason).toMatch(/reconnects the approval gate/);
    const extraWayOut = flow((_nodes, edges) => {
      edges.push({ id: "e6", from: "gate", to: "after", when: "stop" });
    });
    expect(approvalWeakening(flow(), extraWayOut)?.reason).toMatch(/adds a way out of the approval gate/);
  });

  it("[TC-PDMCP-106] adds a path that reaches what the approval guarded without passing it", () => {
    const around = flow((_nodes, edges) => {
      edges.push({ id: "e7", from: "build", to: "deploy", when: "failure" });
    });
    expect(approvalWeakening(flow(), around)).toMatchObject({ approval: "gate", reason: expect.stringMatching(/lets deploy run without passing/) });
    // Two steps downstream counts too: the path need not end at the approval's direct child.
    const deeper = flow((_nodes, edges) => {
      edges.push({ id: "e8", from: "start", to: "after", when: "success" });
    });
    expect(approvalWeakening(flow(), deeper)?.reason).toMatch(/lets after run without passing/);
  });

  it("[TC-PDMCP-106] stops asking before a start, including a webhook's default", () => {
    expect(approvalWeakening(flow(undefined, { requireStartApproval: true }), flow())?.reason).toMatch(/before a run starts/);
    const webhook = (extra: Partial<WorkflowDefinition>) =>
      flow((nodes) => {
        nodes[0] = { id: "start", type: "trigger.webhook", config: {}, position: { x: 0, y: 0 } };
      }, extra);
    expect(approvalWeakening(webhook({}), webhook({ requireStartApproval: false }))?.reason).toMatch(/before a run starts/);
    expect(approvalWeakening(webhook({}), webhook({ requireStartApproval: true }))).toBeNull();
  });

  it("[TC-PDMCP-106] leaves ordinary edits and new approvals alone", () => {
    const ordinary = flow((nodes) => {
      (nodes.find((node) => node.id === "deploy") as WorkflowNode).config = { title: "deploying v2" };
      gate(nodes).position = { x: 40, y: 220 };
      gate(nodes).name = "Release check";
    });
    expect(approvalWeakening(flow(), ordinary)).toBeNull();
    // A second approval on the way in, and a new edge into the existing one: more gating, not less.
    const more = flow((nodes, edges) => {
      nodes.push({ id: "gate2", type: "approval", config: { title: "Really?", options: [{ id: "yes", label: "Yes" }] }, position: { x: 0, y: 500 } });
      edges.push({ id: "e9", from: "after", to: "gate2", when: "success" });
      nodes.push({ id: "lint", type: "notify", config: { title: "linted" }, position: { x: 200, y: 100 } });
      edges.push({ id: "e10", from: "start", to: "lint", when: "success" });
      edges.push({ id: "e11", from: "lint", to: "gate", when: "success" });
    });
    expect(approvalWeakening(flow(), more)).toBeNull();
    expect(approvalWeakening(flow(), flow(undefined, { requireStartApproval: true }))).toBeNull();
  });

  it("[TC-PDMCP-106] refuses with APPROVAL_NEEDS_PERSON and the reason a token cannot", () => {
    const around = flow((_nodes, edges) => {
      edges.push({ id: "e7", from: "build", to: "deploy", when: "failure" });
    });
    let refused: unknown;
    try {
      assertGateKept(flow(), around);
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(AppException);
    expect(refused).toMatchObject({ code: "APPROVAL_NEEDS_PERSON", statusCode: 403, details: { approval: "gate" } });
    expect((refused as Error).message).toMatch(/gone around without deciding/);
  });
});

describe("[TC-PDFLOW-100] a default branch is a way around or out of an approval too", () => {
  it("refuses defaults that reach what the approval guarded, or give it a new answer, and leaves the rest alone", () => {
    // A notify's failure going to `after` reaches it without the approval: `build` can fail.
    expect(approvalWeakening(flow(), flow(undefined, { defaults: { kinds: { notify: { failure: "after" } } } }))).toMatchObject({
      approval: "gate",
      reason: expect.stringMatching(/lets after run without passing/),
    });
    // Every step's failure includes the approval's own.
    expect(approvalWeakening(flow(), flow(undefined, { defaults: { any: { failure: "after" } } }))?.reason).toMatch(/adds a way out of the approval gate/);
    // The approval failing (its timeout) into `note` is a way out nobody drew.
    expect(approvalWeakening(flow(), flow(undefined, { defaults: { kinds: { approval: { failure: "note" } } } }))?.reason).toMatch(/adds a way out of the approval gate/);
    // Taking away the default an approval inherited reconnects it.
    const inheriting = flow(undefined, { defaults: { kinds: { approval: { failure: "note" } } } });
    expect(approvalWeakening(inheriting, flow())?.reason).toMatch(/reconnects the approval gate/);
    // Drawing what it inherited, or a default into a new step nothing guarded, changes nothing.
    const drawn = flow((_nodes, edges) => {
      edges.push({ id: "e9", from: "gate", to: "note", when: "failure" });
    });
    expect(approvalWeakening(inheriting, drawn)).toBeNull();
    const alarm = flow((nodes) => {
      nodes.push({ id: "alarm", type: "notify", config: { title: "failed" }, position: { x: 400, y: 100 } });
    }, { defaults: { kinds: { notify: { failure: "alarm" } } } });
    expect(approvalWeakening(flow(), alarm)).toBeNull();
  });
});

describe("[TC-PDMCP-127] an approval inside a repeat group guards the steps after it in the pass", () => {
  /** start → review [ draft → gate(ship: deploy, stop: back to review) ] */
  function looped(extra: WorkflowEdge[] = []): WorkflowDefinition {
    const parsed = parseWorkflow({
      schema: WORKFLOW_SCHEMA,
      name: "Ship again",
      inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
        { id: "review", type: "repeat", config: { max: 3 }, position: { x: 0, y: 100 } },
        { id: "draft", type: "notify", group: "review", config: { title: "drafted" }, position: { x: 0, y: 140 } },
        { id: "gate", type: "approval", group: "review", config: { title: "Ship it?", options: [{ id: "ship", label: "Ship" }, { id: "stop", label: "Stop" }] }, position: { x: 0, y: 240 } },
        { id: "deploy", type: "notify", group: "review", config: { title: "deploying" }, position: { x: 0, y: 340 } },
      ],
      edges: [
        { id: "e1", from: "start", to: "review", when: "success" },
        { id: "e2", from: "draft", to: "gate", when: "success" },
        { id: "e3", from: "gate", to: "deploy", when: "ship" },
        { id: "e4", from: "gate", to: "review", when: "stop" },
        ...extra,
      ],
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    return parsed.definition;
  }

  it("[TC-PDMCP-127] refuses a line inside the frame that reaches the guarded step another way", () => {
    expect(approvalWeakening(looped(), looped([{ id: "x1", from: "draft", to: "deploy", when: "success" }]))?.reason).toBe("It lets deploy run without passing the approval gate");
    expect(approvalWeakening(looped(), looped())).toBeNull();
  });
});

/** start → pick → gate(ship grants push-main: deploy, stop: note) */
function granting(change: (nodes: WorkflowNode[], edges: WorkflowEdge[]) => void = () => undefined): WorkflowDefinition {
  return flow((nodes, edges) => {
    nodes.splice(1, 0, { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 50 } });
    edges.splice(0, 1, { id: "e0", from: "start", to: "pick", when: "success" }, { id: "e1", from: "pick", to: "build", when: "success" });
    const options = gate(nodes).config.options as Array<Record<string, unknown>>;
    options[0] = { ...options[0], grants: ["push-main"] };
    change(nodes, edges);
  });
}

describe("[TC-PDMCP-129] a key cannot write a grant, or send one to another session", () => {
  it("[TC-PDMCP-129] refuses a new workflow whose approval grants, and a new approval that grants", () => {
    expect(grantChange(NO_WORKFLOW, granting())).toMatchObject({ approval: "gate", reason: expect.stringMatching(/adds the approval gate, which grants/) });
    expect(() => assertGateKept(NO_WORKFLOW, granting())).toThrow(AppException);
    // The same approval saved without a grant first, then with one: a grant added to an option.
    const plain = granting((nodes) => {
      const options = gate(nodes).config.options as Array<Record<string, unknown>>;
      options[0] = { id: "ship", label: "Ship" };
    });
    expect(approvalWeakening(plain, granting())?.reason).toMatch(/changes what the approval gate grants/);
    // A new workflow with an approval that grants nothing is still fine.
    expect(grantChange(NO_WORKFLOW, flow())).toBeNull();
  });

  it("[TC-PDMCP-129] refuses another grant name and another session", () => {
    const renamed = granting((nodes) => {
      (gate(nodes).config.options as Array<Record<string, unknown>>)[0]!.grants = ["deploy"];
    });
    expect(approvalWeakening(granting(), renamed)?.reason).toMatch(/changes what the approval gate grants/);
    const named = granting((nodes, edges) => {
      nodes.splice(2, 0, { id: "pick2", type: "session.pick", config: { want: "idle" }, position: { x: 200, y: 50 } });
      edges.push({ id: "e9", from: "start", to: "pick2", when: "success" }, { id: "e10", from: "pick2", to: "build", when: "success" });
      gate(nodes).config.session = "pick2";
    });
    expect(grantChange(granting(), named)?.reason).toMatch(/sends what the approval gate grants to another session/);
    const repicked = granting((nodes) => {
      (nodes.find((node) => node.id === "pick") as WorkflowNode).config = { want: "idle", tags: ["prod"] };
    });
    expect(grantChange(granting(), repicked)?.reason).toMatch(/changes which session the approval gate grants to/);
    // [TC-PDAUTO-504] The order hosts are tried in decides which session it is too, also when it only says the default.
    for (const order of ["leastRecent", "listed"]) {
      const reordered = granting((nodes) => {
        (nodes.find((node) => node.id === "pick") as WorkflowNode).config = { want: "shell", order };
      });
      expect(grantChange(granting(), reordered)?.reason, order).toMatch(/changes which session the approval gate grants to/);
      expect(() => assertGateKept(granting(), reordered), order).toThrow(AppException);
    }
  });

  it("[TC-PDMCP-129] leaves a grant taken away, and edits elsewhere, alone", () => {
    const removed = granting((nodes) => {
      (gate(nodes).config.options as Array<Record<string, unknown>>)[0] = { id: "ship", label: "Ship" };
    });
    expect(grantChange(granting(), removed)).toBeNull();
    const elsewhere = granting((nodes) => {
      (nodes.find((node) => node.id === "note") as WorkflowNode).config = { title: "stopped for now" };
    });
    expect(approvalWeakening(granting(), elsewhere)).toBeNull();
    expect(() => assertGrantsKept(granting(), elsewhere)).not.toThrow();
  });
});

describe("[TC-PDMCP-138] a key cannot give an approval a time limit or a way out when it runs out", () => {
  it("[TC-PDMCP-138] refuses a time limit, reminders, or a timeout edge added to an approval that is there", () => {
    const limit = flow((nodes) => {
      gate(nodes).config = { ...gate(nodes).config, timeLimitMinutes: 1 };
    });
    expect(approvalWeakening(flow(), limit)).toMatchObject({ approval: "gate", reason: expect.stringMatching(/changes the approval gate/) });
    // A time limit with a timeout edge onward is a way past the approval that nobody decides.
    const onward = flow((nodes, edges) => {
      gate(nodes).config = { ...gate(nodes).config, timeLimitMinutes: 1 };
      edges.push({ id: "e6", from: "gate", to: "deploy", when: "timeout" });
    });
    expect(approvalWeakening(flow(), onward)?.approval).toBe("gate");
    expect(() => assertGateKept(flow(), onward)).toThrow(AppException);
    // Even a reminder changes what a person saved.
    const reminder = flow((nodes) => {
      gate(nodes).config = { ...gate(nodes).config, remindAfterMinutes: 30 };
    });
    expect(approvalWeakening(flow(), reminder)?.reason).toMatch(/changes the approval gate/);
    // Taking a person's time limit away, or moving its timeout edge, is refused the same way.
    const timed = flow((nodes, edges) => {
      gate(nodes).config = { ...gate(nodes).config, timeLimitMinutes: 60 };
      edges.push({ id: "e6", from: "gate", to: "note", when: "timeout" });
    });
    const moved = flow((nodes, edges) => {
      gate(nodes).config = { ...gate(nodes).config, timeLimitMinutes: 60 };
      edges.push({ id: "e6", from: "gate", to: "deploy", when: "timeout" });
    });
    expect(approvalWeakening(timed, moved)?.reason).toMatch(/reconnects the approval gate/);
    expect(approvalWeakening(timed, flow())?.reason).toMatch(/changes the approval gate/);
  });
});

describe("[TC-PDMCP-170] a way the group gives an approval inside it is the approval's own way out", () => {
  /**
   * start → review [ gate(ship: deploy; a time limit, so it may end `timeout`) ] → done: wrap
   *
   * ⚠ A STEP INSIDE A REPEAT LEAVES THROUGH THE GROUP. A branch the approval draws no edge for ends the
   * group with it when the group has one, drawn or a default (`branchLeaves`, docs §5.5), and a failure it
   * leaves unhandled fails the group. So `review --timeout--> x` is `gate --timeout--> x` for a run.
   */
  function grouped(extra: WorkflowEdge[] = [], more: Partial<WorkflowDefinition> = {}, nodes: WorkflowNode[] = []): WorkflowDefinition {
    const parsed = parseWorkflow({
      schema: WORKFLOW_SCHEMA,
      name: "Ship in a loop",
      inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
        { id: "review", type: "repeat", config: { max: 3 }, position: { x: 0, y: 100 } },
        { id: "gate", type: "approval", group: "review", config: { title: "Ship it?", timeLimitMinutes: 30, options: [{ id: "ship", label: "Ship" }] }, position: { x: 0, y: 140 } },
        { id: "deploy", type: "notify", group: "review", config: { title: "deploying" }, position: { x: 0, y: 240 } },
        { id: "wrap", type: "notify", config: { title: "wrapped" }, position: { x: 0, y: 400 } },
        { id: "x", type: "notify", config: { title: "shipped anyway" }, position: { x: 200, y: 400 } },
        ...nodes,
      ],
      edges: [
        { id: "e1", from: "start", to: "review", when: "success" },
        { id: "e2", from: "gate", to: "deploy", when: "ship" },
        { id: "e3", from: "review", to: "wrap", when: "done" },
        { id: "e4", from: "wrap", to: "x", when: "success" },
        ...extra,
      ],
      ...more,
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    return parsed.definition;
  }
  const WAY_OUT = "It adds a way out of the approval gate";

  it("[TC-PDMCP-170] refuses the group's timeout or failure way, drawn or from a default, that the approval would take with nobody approving", () => {
    const ways: Array<[string, WorkflowDefinition]> = [
      ["review --timeout--> x", grouped([{ id: "t", from: "review", to: "x", when: "timeout" }])],
      ["defaults.any.timeout", grouped([], { defaults: { any: { timeout: "x" } } })],
      ["defaults.kinds.repeat.timeout", grouped([], { defaults: { kinds: { repeat: { timeout: "x" } } } })],
      ["review --failure--> x", grouped([{ id: "f", from: "review", to: "x", when: "failure" }])],
      ["defaults.any.failure", grouped([], { defaults: { any: { failure: "x" } } })],
    ];
    for (const [name, changed] of ways) expect(approvalWeakening(grouped(), changed), name).toMatchObject({ approval: "gate", reason: WAY_OUT });
    // Pointed somewhere else once there, it is reconnected: the same way, another step.
    const there = grouped([{ id: "t", from: "review", to: "x", when: "timeout" }]);
    expect(approvalWeakening(there, grouped([{ id: "t", from: "review", to: "wrap", when: "timeout" }]))?.reason).toBe("It reconnects the approval gate");
  });

  it("[TC-PDMCP-170] refuses a new way to a step only the approval's answer leads to past the group", () => {
    // review holds nothing but gate: the group's ship edge is gate's answer, so deploy2 is behind the approval.
    const only = (extra: WorkflowEdge[] = []): WorkflowDefinition => {
      const base = grouped();
      const parsed = parseWorkflow({
        schema: WORKFLOW_SCHEMA,
        name: base.name,
        inputs: [],
        nodes: [...base.nodes.filter((node) => node.id !== "deploy"), { id: "deploy2", type: "notify", config: { title: "deploying too" }, position: { x: 400, y: 400 } }],
        edges: [...base.edges.filter((edge) => edge.id !== "e2"), { id: "s", from: "review", to: "deploy2", when: "ship" }, ...extra],
      });
      if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
      return parsed.definition;
    };
    expect(approvalWeakening(only(), only())).toBeNull();
    expect(approvalWeakening(only(), only([{ id: "r", from: "start", to: "deploy2", when: "success" }]))?.reason).toBe("It lets deploy2 run without passing the approval gate");
  });

  it("[TC-PDMCP-170] still allows an edit that gives the approval no new way", () => {
    expect(approvalWeakening(grouped(), grouped())).toBeNull();
    // After the group's own end, and a default for a kind no step inside has: no way of the approval's.
    const after = grouped([{ id: "d", from: "review", to: "y", when: "done" }], { defaults: { kinds: { notify: { failure: "y" } } } }, [{ id: "y", type: "notify", config: { title: "later" }, position: { x: 400, y: 500 } }]);
    expect(approvalWeakening(grouped(), after)).toBeNull();
    // A way that was there before stays allowed when the edit is elsewhere.
    const there = grouped([{ id: "t", from: "review", to: "x", when: "timeout" }]);
    expect(approvalWeakening(there, grouped([{ id: "t", from: "review", to: "x", when: "timeout" }, { id: "d", from: "review", to: "y", when: "done" }], {}, [{ id: "y", type: "notify", config: { title: "later" }, position: { x: 400, y: 500 } }]))).toBeNull();
  });
});

describe("an approval's named approvers and facts, for a key", () => {
  const named = (approvers: string[] | undefined): WorkflowDefinition =>
    flow((nodes) => {
      const gate = nodes.find((node) => node.id === "gate");
      if (gate && approvers) gate.config = { ...gate.config, approvers };
    });

  it("[TC-PDMCP-168] a key names nobody who may answer, and a read-tier key gets no facts", () => {
    // Adding a name, on an existing approval or a new one, is a person's; taking one away is not.
    expect(grantChange(named(undefined), named(["reviewer"]))).toMatchObject({ approval: "gate" });
    expect(grantChange(named(["reviewer"]), named(["reviewer", "other"]))).toMatchObject({ approval: "gate" });
    expect(grantChange(NO_WORKFLOW, named(["reviewer"]))).toMatchObject({ approval: "gate" });
    expect(grantChange(named(["reviewer", "other"]), named(["reviewer"]))).toBeNull();
    expect(approvalWeakening(named(undefined), named(["reviewer"]))).toMatchObject({ approval: "gate" });
    let refused: unknown = null;
    try {
      assertGrantsKept(named(undefined), named(["reviewer"]));
    } catch (error: unknown) {
      refused = error;
    }
    expect(refused instanceof AppException ? refused.code : refused).toBe("APPROVAL_NEEDS_PERSON");
    const card = { title: "Ship v2?", message: "Checks passed", nodeId: "gate", facts: [{ label: "Build", value: "v2" }] };
    const shown: Record<string, unknown> = approvalForReadKey(card);
    expect(shown).toEqual({ title: "gate", message: "", nodeId: "gate" });
  });
});
