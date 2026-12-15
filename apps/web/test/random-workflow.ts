import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { autoLayout } from "../src/lib/workflows/graph";

type Raw = Record<string, unknown>;
const link = (from: string, to: string, when = "success"): Raw => ({ id: `${from}-${to}-${when}`, from, to, when });

/** How big a random graph may be. */
export interface Limits { cards: number; branches: number; inbound: number }
/** What an editor-made workflow looks like: up to 25 cards, at most 3 branches on a card, at most 3 lines ending on one. */
export const EDITOR_MADE: Limits = { cards: 25, branches: 3, inbound: 3 };
/** The unrestricted set: up to 13 cards, any number of branches and lines in. */
export const THIRTEEN: Limits = { cards: 13, branches: 9, inbound: 9 };

/** A small seeded generator, so a failing graph can be named by its seed. */
function rng(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KINDS = [
  { type: "notify", config: (): Raw => ({ title: "n" }), whens: ["success", "failure"] },
  { type: "approval", config: (): Raw => ({ title: "q", options: [{ id: "a", label: "Start" }, { id: "b", label: "Hold" }, { id: "c", label: "Skip" }] }), whens: ["a", "b", "c", "failure"] },
  { type: "claim.set", config: (): Raw => ({ repo: "acme/app", issue: "PD-7", paths: ["src/**"], stage: "review" }), whens: ["clear", "overlap", "failure"] },
  { type: "condition", config: (): Raw => ({ left: "{{ nodes.start.output }}", op: "exists" }), whens: ["true", "false", "failure"] },
];

/** A random tidy graph of 4 to 13 steps: every step is reached from an earlier one, and some have more branches. */
export function randomGraph(seed: number, lim: Limits = THIRTEEN): WorkflowDefinition | null {
  const r = rng(seed);
  const n = 4 + Math.floor(r() * (lim.cards - 3));
  const nodes: Raw[] = [{ id: "start", type: "trigger.manual", config: {} }, { id: "pick", type: "session.pick", config: { want: "shell" } }];
  const kinds = Array.from({ length: n }, () => KINDS[Math.floor(r() * KINDS.length)]!);
  kinds.forEach((kind, i) => nodes.push({ id: `n${i}`, type: kind.type, config: kind.config() }));
  const edges: Raw[] = [link("start", "pick"), link("pick", "n0")];
  const used = new Map<string, Set<string>>();
  const inbound = new Map<string, number>();
  const add = (from: number, to: number): boolean => {
    const taken = used.get(`n${from}`) ?? new Set<string>();
    used.set(`n${from}`, taken);
    if (taken.size >= lim.branches || (inbound.get(`n${to}`) ?? 0) >= lim.inbound) return false;
    const free = kinds[from]!.whens.filter((when) => !taken.has(when));
    if (free.length === 0) return false;
    const when = free[Math.floor(r() * free.length)]!;
    taken.add(when);
    inbound.set(`n${to}`, (inbound.get(`n${to}`) ?? 0) + 1);
    edges.push(link(`n${from}`, `n${to}`, when));
    return true;
  };
  for (let i = 1; i < n; i++) for (let tries = 0; tries < 6 && !add(Math.floor(r() * i), i); tries++);
  for (let i = 0; i < n - 1; i++) if (r() < 0.45) add(i, i + 1 + Math.floor(r() * (n - i - 1)));
  const result = parseWorkflow({ schema: WORKFLOW_SCHEMA, name: "Random", inputs: [], nodes, edges });
  return result.ok ? autoLayout(result.definition) : null;
}

