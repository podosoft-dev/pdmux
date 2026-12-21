import { describe, expect, it, setDefaultTimeout } from "bun:test";

import {
  branchLeaves, edgeConditions, effectiveEdges, parseWorkflow, repeatFrontier, repeatPasses, skipWays, workflowFrontier, type StepState, type WorkflowDefinition, type WorkflowNode,
} from "@pdmux/core";

import { flow, HOST } from "../workflows/engine-run.fixture";
import { skipAroundApproval } from "./approval-gate";
import { APPROVAL } from "./approval-groups";

/**
 * The gate on naming a branch in a skipped step's place, held against what a run really does: small random workflows are walked with
 * the functions the engine asks (`workflowFrontier`, `repeatFrontier`), once as the step could have ended and once by the named branch.
 */
setDefaultTimeout(600_000);

type Edges = Array<[string, string, string?]>;
type Json = Record<string, unknown>;
const exec = (id: string, extra: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id }, ...extra });
const choose = (id: string, branches: string[], extra: Json = {}): Json => exec(id, { config: { hostId: HOST, command: id, outcomes: branches.map((name, at) => ({ name, when: { exit: at + 3 } })) }, ...extra });
const judge = (id: string, branches: string[], extra: Json = {}): Json =>
  ({ id, type: "agent.judge", config: { hostId: HOST, prompt: "Which?", choices: branches.map((name) => ({ id: name, description: name })) }, ...extra });
const when = (id: string, extra: Json = {}): Json => ({ id, type: "condition", config: { left: "1", op: "eq", right: "1" }, ...extra });
const gate = (id: string, extra: Json = {}): Json => ({ id, type: APPROVAL, timeoutMs: 60_000, config: { title: "Ship it?", options: [{ id: "ok", label: "Ship" }, { id: "no", label: "Stop" }] }, ...extra });
const group = (id: string, max = 2): Json => ({ id, type: "repeat", config: { max } });

function parsed(nodes: Json[], edges: Edges, defaults?: Json): WorkflowDefinition | null {
  const read = parseWorkflow(flow(nodes, edges, defaults ? { defaults } : {}));
  return read.ok ? read.definition : null;
}

/** Where a walk of a run is: the run's own steps, and those of the pass each group is on. */
interface At {
  outer: Map<string, StepState>;
  passes: Map<string, { pass: number; steps: Map<string, StepState> }>;
  over: boolean;
}
const copy = (at: At): At => ({ outer: new Map(at.outer), passes: new Map([...at.passes].map(([id, { pass, steps }]) => [id, { pass, steps: new Map(steps) }] as const)), over: at.over });
const keyOf = (at: At): string => {
  const list = (steps: ReadonlyMap<string, StepState>): string => [...steps].map(([id, { phase, branch }]) => `${id}:${phase}:${branch ?? ""}`).sort().join(",");
  return `${at.over}|${list(at.outer)}|${[...at.passes].map(([id, { pass, steps }]) => `${id}#${pass}[${list(steps)}]`).sort().join("|")}`;
};
const statesOf = (at: At, node: WorkflowNode): Map<string, StepState> => (node.group === undefined ? at.outer : at.passes.get(node.group)!.steps);

class Walk {
  readonly nodes: Map<string, WorkflowNode>;
  constructor(readonly definition: WorkflowDefinition) {
    this.nodes = new Map(definition.nodes.map((node) => [node.id, node]));
  }

  /** Starts what may start, as `advance` does, and says which steps that were, with their pass. */
  settle(at: At): Array<[string, number]> {
    const started: Array<[string, number]> = [];
    for (let moved = true; moved && !at.over; ) {
      moved = false;
      for (const [id, inside] of at.passes) {
        if (at.outer.get(id)?.phase !== "active") continue;
        const max = repeatPasses(this.nodes.get(id)!.config)!;
        const next = repeatFrontier(this.definition, id, inside.steps, inside.pass, max);
        for (const node of next.ready) {
          inside.steps.set(node, { phase: "active" });
          started.push([node, inside.pass]);
          moved = true;
        }
        if (!next.end) continue;
        moved = true;
        if (next.end.kind === "again") at.passes.set(id, { pass: inside.pass + 1, steps: new Map() });
        else at.outer.set(id, next.end.kind === "failed" ? { phase: "failed" } : { phase: "succeeded", branch: next.end.branch });
      }
      const front = workflowFrontier(this.definition, at.outer);
      if (front.unhandled.length > 0) at.over = true;
      for (const node of at.over ? [] : front.ready) {
        at.outer.set(node, { phase: "active" });
        started.push([node, 0]);
        if (this.nodes.get(node)!.type === "repeat") at.passes.set(node, { pass: 1, steps: new Map() });
        moved = true;
      }
    }
    return started;
  }

  begin(): At {
    const at: At = { outer: new Map([["start", { phase: "succeeded" }]]), passes: new Map(), over: false };
    this.settle(at);
    return at;
  }

  /** The steps under way, the groups left out: they end by what is in them. */
  active(at: At): WorkflowNode[] {
    if (at.over) return [];
    const own = [...at.outer].filter(([id, state]) => state.phase === "active" && this.nodes.get(id)!.type !== "repeat");
    const inside = [...at.passes].filter(([id]) => at.outer.get(id)?.phase === "active").flatMap(([, pass]) => [...pass.steps].filter(([, state]) => state.phase === "active"));
    return [...own, ...inside].map(([id]) => this.nodes.get(id)!);
  }

  ends(node: WorkflowNode): StepState[] {
    const named = edgeConditions(node, this.definition).filter((branch) => branch !== "success" && branch !== "failure");
    const taken = named.filter((branch) => node.type === "agent.judge" || node.type === "condition" || (node.type === APPROVAL && branch !== "timeout") || branchLeaves(this.definition, node, branch));
    const quiet: StepState[] = node.type === "host.exec" ? [{ phase: "succeeded" }] : [];
    return [...taken.map((branch): StepState => ({ phase: "succeeded", branch })), ...quiet, { phase: "failed" }];
  }

  end(at: At, node: WorkflowNode, state: StepState): { at: At; started: Array<[string, number]> } {
    const next = copy(at);
    statesOf(next, node).set(node.id, state);
    return { started: this.settle(next), at: next };
  }

  /** Every step that can start from `from` on, as `step#pass`; the walk stops at what `stop` says. Null when there is too much to walk. */
  reach(from: ReadonlyArray<{ at: At; started: Array<[string, number]> }>, stop: (id: string) => boolean = () => false): Set<string> | null {
    const found = new Set<string>();
    const seen = new Set<string>();
    const queue = [...from];
    while (queue.length > 0) {
      const { at, started } = queue.pop()!;
      for (const [id, pass] of started) if (!stop(id)) found.add(`${id}#${pass}`);
      if (started.some(([id]) => stop(id))) continue;
      const key = keyOf(at);
      if (seen.has(key)) continue;
      if (seen.size > 3000) return null;
      seen.add(key);
      for (const node of this.active(at)) for (const state of this.ends(node)) queue.push(this.end(at, node, state));
    }
    return found;
  }

  /** What comes after the approval `id`: by its lines, and by every way out of the group it is in. `last` is a pass that no other follows. */
  after(id: string, last: string | undefined): Set<string> {
    const found = new Set<string>();
    const queue = [id];
    const edges = effectiveEdges(this.definition);
    while (queue.length > 0) {
      const at = queue.pop()!;
      const node = this.nodes.get(at)!;
      const next = edges.filter((edge) => edge.to !== last).filter((edge) => edge.from === at || (node.group !== undefined && edge.from === node.group)).map((edge) => edge.to);
      if (node.type === "repeat") next.push(...this.definition.nodes.filter((inner) => inner.group === at).map((inner) => inner.id));
      for (const to of next) if (!found.has(to)) queue.push(to), found.add(to);
    }
    found.delete(id);
    return found;
  }
}

interface Stop {
  at: At;
  node: WorkflowNode;
  pass: number;
  steps: Array<{ nodeId: string; status: string; branch: string | null; decision: unknown; pass: number }>;
}

const START = { nodeId: "start", status: "succeeded", branch: null, decision: null, pass: 0 };

/** The approvals that naming `branch` in the step's place avoids: what the gate has to refuse. Null when there is too much to walk. */
function avoided(walk: Walk, { at, node, pass, steps }: Stop, branch: string): string[] | null {
  const any = skipWays(walk.definition, node).branches.map((name): StepState => ({ phase: "skipped", branch: name }));
  const open = walk.reach([...walk.ends(node), ...any].map((state) => walk.end(at, node, state)));
  const by = [walk.end(at, node, { phase: "skipped", branch: branch === "success" ? null : branch })];
  const now = walk.reach(by);
  if (!open || !now) return null;
  const passOver = node.group !== undefined && (by[0]!.at.outer.get(node.group)?.phase !== "active" || by[0]!.at.passes.get(node.group)!.pass !== pass);
  const found: string[] = [];
  for (const asks of walk.definition.nodes) {
    if (asks.type !== APPROVAL) continue;
    const here = asks.group === node.group ? pass : 0;
    if (steps.some((step) => step.nodeId === asks.id && step.pass === here && step.decision)) continue;
    const asking = (reached: ReadonlySet<string>): number[] => [...reached].filter((one) => one.startsWith(`${asks.id}#`)).map((one) => Number(one.slice(asks.id.length + 1)));
    // Asked in this pass rather than in the next one is not avoided; asked in the next one rather than in this is.
    const soonest = Math.min(...asking(now));
    const lost = asking(open).filter((at) => at < soonest);
    if (lost.length === 0) continue;
    if (passOver && now.size > 0 && asks.group === node.group && lost.includes(pass)) {
      found.push(asks.id);
      continue;
    }
    const without = walk.reach(by, (id) => id === asks.id);
    if (!without) return null;
    const after = walk.after(asks.id, node.group !== undefined && pass >= repeatPasses(walk.nodes.get(node.group)!.config)! ? node.group : undefined);
    if ([...without].some((one) => after.has(one.slice(0, one.indexOf("#"))))) found.push(asks.id);
  }
  return found;
}

/** A small pseudo-random source, so that a failure names the workflow it was. */
function random(seed: number): () => number {
  let at = seed >>> 0;
  return () => {
    at = (at + 0x6d2b79f5) >>> 0;
    let t = at;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function workflow(next: () => number): WorkflowDefinition | null {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
  const grouped = next() < 0.75;
  const inner = grouped ? 2 + Math.floor(next() * 4) : 0;
  const outer = 1 + Math.floor(next() * 3) + (grouped ? 0 : 2);
  const make = (id: string, extra: Json): Json => {
    const kind = next();
    if (kind < 0.27) return gate(id, extra);
    if (kind < 0.55) return choose(id, ["x", "y"], extra);
    if (kind < 0.67) return judge(id, ["x", "z"], extra);
    if (kind < 0.77) return when(id, extra);
    return exec(id, { ...(next() < 0.15 ? { onError: "continue" } : {}), ...extra });
  };
  const body = Array.from({ length: inner }, (_, at) => make(`i${at}`, { group: "loop" }));
  const own = Array.from({ length: outer }, (_, at) => make(`o${at}`, {}));
  // The group is somewhere in the line of the run's own steps.
  const place = grouped ? Math.floor(next() * Math.min(2, own.length + 1)) : 0;
  const line = grouped ? [...own.slice(0, place), group("loop", next() < 0.75 ? 2 : 1), ...own.slice(place)] : own;
  const waysOf = (node: Json): string[] => {
    const named = node.type === APPROVAL ? ["ok", "no", "timeout"] : node.type === "condition" ? ["true", "false"] : node.type === "agent.judge" ? ["x", "z"] : node.type === "repeat" ? ["done", "exhausted", "x", "y", "ok", "no", "true"] : (node.config as Json).outcomes ? ["x", "y"] : [];
    return [...named, ...named, "success", "failure"];
  };
  const edges: Edges = [];
  const link = (list: readonly Json[], again: boolean): void => {
    for (const [at, node] of list.entries()) {
      const count = 1 + Math.floor(next() * 3);
      for (let i = 0; i < count; i += 1) {
        const to = again && next() < 0.2 ? "loop" : at + 1 < list.length ? String(pick(list.slice(at + 1)).id) : null;
        if (to !== null) edges.push([String(node.id), to, pick(waysOf(node))]);
      }
      // Nothing is left without a way to it.
      if (at > 0 && !edges.some((edge) => edge[1] === node.id)) {
        const from = pick(list.slice(0, at));
        edges.push([String(from.id), String(node.id), pick(waysOf(from))]);
      }
    }
  };
  link(line, false);
  link(body, true);
  edges.push(["start", String(line[0]!.id)]);
  for (const node of line.slice(1)) if (next() < 0.15) edges.push(["start", String(node.id)]);
  const distinct = [...new Map(edges.map((edge) => [edge.join(">"), edge])).values()];
  const last = String(line.at(-1)!.id);
  return parsed([...line, ...body], distinct, next() < 0.15 ? { any: { failure: last } } : undefined);
}

/** Whether a skip of `node` leads anywhere: by a branch it names, or by none where none has to be named. */
function canBePassedOver(definition: WorkflowDefinition, node: WorkflowNode): boolean {
  const { branches, required } = skipWays(definition, node);
  return branches.length > 0 || !required;
}

/** Walks a run at random until it stops at a step that can be passed over. */
function stopped(walk: Walk, next: () => number): Stop | null {
  let at = walk.begin();
  const rows: Stop["steps"] = [START];
  const row = (node: WorkflowNode, state: StepState, pass: number): void => {
    rows.push({ nodeId: node.id, status: state.phase === "active" ? "waiting" : state.phase, branch: state.branch ?? null, decision: node.type === APPROVAL && state.phase === "succeeded" && state.branch !== "timeout" ? { option: state.branch } : null, pass });
  };
  for (let i = 0; i < 24; i += 1) {
    const active = walk.active(at);
    if (active.length === 0) return null;
    const node = active[Math.floor(next() * active.length)]!;
    const passOf = (one: WorkflowNode): number => (one.group === undefined ? 0 : at.passes.get(one.group)!.pass);
    if (node.type !== APPROVAL && canBePassedOver(walk.definition, node) && next() < 0.45) {
      // It stopped here. What else is under way may finish, and nothing more starts in the meantime.
      for (const other of active) {
        if (other.id === node.id || next() < 0.4) continue;
        const ends = walk.ends(other);
        statesOf(at, other).set(other.id, ends[Math.floor(next() * ends.length)]!);
      }
      for (const other of active) if (other.id !== node.id) row(other, statesOf(at, other).get(other.id)!, passOf(other));
      return { at, node, pass: passOf(node), steps: rows };
    }
    const ends = walk.ends(node);
    const state = ends[Math.floor(next() * ends.length)]!;
    row(node, state, passOf(node));
    at = walk.end(at, node, state).at;
  }
  return null;
}

/** The run of `definition` after `did`, stopped at `node`. */
function stoppedAt(definition: WorkflowDefinition | null, node: string, did: Array<[string, string | null]>): { walk: Walk; stop: Stop } {
  const walk = new Walk(definition!);
  let at = walk.begin();
  const steps: Stop["steps"] = [START];
  const passOf = (one: WorkflowNode): number => (one.group === undefined ? 0 : at.passes.get(one.group)!.pass);
  for (const [id, branch] of did) {
    const one = walk.nodes.get(id)!;
    steps.push({ nodeId: id, status: "succeeded", branch, decision: one.type === APPROVAL ? { option: branch } : null, pass: passOf(one) });
    at = walk.end(at, one, { phase: "succeeded", branch }).at;
  }
  return { walk, stop: { at, node: walk.nodes.get(node)!, pass: passOf(walk.nodes.get(node)!), steps } };
}
const asked = ({ walk, stop }: { walk: Walk; stop: Stop }, branch: string): string | null => skipAroundApproval(walk.definition, { nodeId: stop.node.id, pass: stop.pass }, branch, stop.steps);

describe("a branch named in a skipped step's place", () => {
  it("[TC-PDAUTO-560] goes around an approval beside it that its pass has not asked yet, when it ends the pass", () => {
    const beside = (max: number): WorkflowDefinition | null => parsed(
      [group("loop", max), exec("first", { group: "loop" }), choose("choose", ["more", "enough", "again"], { group: "loop" }), exec("build", { group: "loop" }), gate("gate", { group: "loop" }), exec("pack", { group: "loop" }), exec("t", { group: "loop" }), exec("deploy")],
      [["start", "loop"], ["first", "choose"], ["first", "build"], ["build", "gate"], ["gate", "pack", "ok"], ["choose", "t", "more"], ["choose", "loop", "again"], ["loop", "deploy", "enough"], ["loop", "deploy", "done"]]);
    for (const max of [1, 2]) {
      const at = stoppedAt(beside(max), "choose", [["first", null]]);
      expect(avoided(at.walk, at.stop, "enough")).toEqual(["gate"]);
      for (const branch of ["enough", "again"]) expect(asked(at, branch)).toBe("gate");
      expect(avoided(at.walk, at.stop, "more")).toEqual([]);
    }
    // The pass goes on beside this step, and asks.
    expect(asked(stoppedAt(beside(1), "choose", [["first", null]]), "more")).toBeNull();
    // Somebody answered it in this pass: the key chooses where the pass goes on, and not how the group ends.
    for (const max of [1, 2]) {
      const answered = stoppedAt(beside(max), "choose", [["first", null], ["build", null], ["gate", "ok"]]);
      expect(asked(answered, "more")).toBeNull();
      expect(asked(answered, "again")).toBe(max === 1 ? "gate" : null);
      expect(asked(answered, "enough")).toBe("gate");
    }
    const later = stoppedAt(beside(3), "choose", [["first", null], ["build", null], ["gate", "ok"], ["pack", null], ["choose", "again"], ["first", null]]);
    expect(later.stop.pass).toBe(2);
    expect(asked(later, "enough")).toBe("gate");
  });

  it("[TC-PDAUTO-560] goes around an approval only the next pass would ask", () => {
    const next = (max: number): WorkflowDefinition | null => parsed(
      [group("loop", max), when("once", { group: "loop" }), gate("gate", { group: "loop" }), exec("fix", { group: "loop" }), choose("choose", ["good", "bad"], { group: "loop" }), exec("deploy")],
      [["start", "loop"], ["once", "fix", "true"], ["once", "gate", "false"], ["gate", "fix", "ok"], ["fix", "choose"], ["choose", "loop", "bad"], ["loop", "deploy", "good"]]);
    const first = stoppedAt(next(2), "choose", [["once", "true"], ["fix", null]]);
    expect(avoided(first.walk, first.stop, "good")).toEqual(["gate"]);
    expect(asked(first, "good")).toBe("gate");
    // Towards the pass that asks, and in the last pass, it may. Once somebody answered in this one it may ask for the next, and not end the group.
    expect(asked(first, "bad")).toBeNull();
    expect(asked(stoppedAt(next(1), "choose", [["once", "true"], ["fix", null]]), "good")).toBeNull();
    const answered = stoppedAt(next(3), "choose", [["once", "false"], ["gate", "ok"], ["fix", null]]);
    expect(asked(answered, "bad")).toBeNull();
    expect(asked(answered, "good")).toBe("gate");
  });

  it("[TC-PDAUTO-560] speaks for the steps beside it when it leaves the group: one of them would have led to the approval", () => {
    const beside = parsed(
      [group("loop"), exec("first", { group: "loop" }), choose("choose", ["good", "more"], { group: "loop" }), choose("check", ["ask"], { group: "loop" }), exec("t", { group: "loop" }), gate("gate"), exec("deploy")],
      [["start", "loop"], ["first", "choose"], ["first", "check"], ["choose", "t", "more"], ["loop", "deploy", "good"], ["loop", "gate", "ask"], ["gate", "deploy", "ok"]]);
    for (const did of [[["first", null]], [["first", null], ["check", "ask"]]] as Array<Array<[string, string | null]>>) {
      const at = stoppedAt(beside, "choose", did);
      expect(avoided(at.walk, at.stop, "good")).toEqual(["gate"]);
      expect(asked(at, "good")).toBe("gate");
      expect(asked(at, "more")).toBeNull();
    }
    // The step beside it has ended another way: nothing leads to the approval any more.
    expect(asked(stoppedAt(beside, "choose", [["first", null], ["check", null]]), "good")).toBeNull();
  });

  it("[TC-PDAUTO-560] leads to the approval and still goes around it, where a step beside it has left the group by another branch first", () => {
    const beside = (failure: boolean): WorkflowDefinition | null => parsed(
      [group("loop", 1), exec("first", { group: "loop" }), choose("check", ["go"], { group: "loop" }), choose("side", ["x"], { group: "loop" }), gate("gate"), exec("deploy")],
      [["start", "loop"], ["first", "check"], ["first", "side"], ["loop", "deploy", "go"], ["loop", "gate", "x"], ...(failure ? [["loop", "gate", "failure"] as [string, string, string]] : []), ["gate", "deploy", "ok"]]);
    // Had the step failed, the group would have: the approval. By either name for it the group leaves by `go`, which came first.
    const left = stoppedAt(beside(true), "side", [["first", null], ["check", "go"]]);
    for (const branch of ["x", "failure"]) {
      expect(avoided(left.walk, left.stop, branch)).toEqual(["gate"]);
      expect(asked(left, branch)).toBe("gate");
    }
    // Nothing left the group before it, so the branch leads to the approval and the run asks it.
    const alone = stoppedAt(beside(true), "side", [["first", null], ["check", null]]);
    expect(avoided(alone.walk, alone.stop, "x")).toEqual([]);
    expect(asked(alone, "x")).toBeNull();
    // Where no other branch leads to the approval, the step could not have asked it either.
    const only = stoppedAt(beside(false), "side", [["first", null], ["check", "go"]]);
    expect(avoided(only.walk, only.stop, "x")).toEqual([]);
    expect(asked(only, "x")).toBeNull();
  });

  it("[TC-PDAUTO-560] is never let through where a walk of the run says an approval was avoided", () => {
    const seed = Number(process.env.SKIP_WALK_SEED ?? 1);
    const runs = Number(process.env.SKIP_WALK_RUNS ?? 4000);
    const next = random(seed);
    const count = { workflows: 0, invalid: 0, stops: 0, inGroup: 0, branches: 0, tooLarge: 0, avoided: 0, refused: 0, tooMuch: 0, free: 0 };
    const through: unknown[] = [];
    for (let i = 0; i < runs; i += 1) {
      const definition = workflow(next);
      if (!definition) {
        count.invalid += 1;
        continue;
      }
      count.workflows += 1;
      if (!definition.nodes.some((node) => node.type === APPROVAL)) continue;
      const walk = new Walk(definition);
      const stop = stopped(walk, next);
      if (!stop) continue;
      count.stops += 1;
      if (stop.pass > 0) count.inGroup += 1;
      const ways = skipWays(definition, stop.node);
      // A step that nothing follows is passed over without a branch.
      for (const branch of ways.required || ways.branches.includes("success") ? ways.branches : [...ways.branches, "success"]) {
        const lost = avoided(walk, stop, branch);
        if (!lost) {
          count.tooLarge += 1;
          continue;
        }
        count.branches += 1;
        const refused = skipAroundApproval(definition, { nodeId: stop.node.id, pass: stop.pass }, branch, stop.steps);
        if (lost.length > 0) count.avoided += 1;
        if (refused !== null) count.refused += 1;
        if (refused !== null && lost.length === 0) count.tooMuch += 1;
        if (refused === null && lost.length === 0) count.free += 1;
        if (refused === null && lost.length > 0) through.push({ lost, node: stop.node.id, pass: stop.pass, branch, steps: stop.steps.map((step) => `${step.nodeId}#${step.pass}=${step.status}:${step.branch ?? ""}`), nodes: definition.nodes.map((node) => `${node.id}:${node.type}`).join(" "), edges: definition.edges.map((edge) => `${edge.from} -${edge.when}-> ${edge.to}`), defaults: definition.defaults });
      }
    }
    if (process.env.SKIP_WALK_SEED) console.log(JSON.stringify(count), through.length, JSON.stringify(through.slice(0, 3), null, 1));
    expect(through.slice(0, 3)).toEqual([]);
    // The walk has to have something to say, and the gate has to leave the rest alone.
    expect(count.avoided).toBeGreaterThan(80);
    expect(count.free).toBeGreaterThan(count.tooMuch);
  });
});
