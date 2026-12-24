import { ISSUE_STATE_LIMITS, issueStateNames, textLength, type WorkflowDefinition, CALLER_LIMITS, cutText, inspectCaller, RUN_SUBJECT_KEY_MAX, type RunSubject, type TraceGiven } from "@pdmux/core";

import { AppException } from "../common/app-exception";

/** The most bytes of a trace's request body. A trace is a read; its body is outputs somebody copied, not a document. */
export const TRACE_BODY_MAX = 256 * 1024;

const NODE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const BRANCH = /^[A-Za-z0-9_-]{1,64}$/;

function bad(index: number, why: string): AppException {
  return new AppException("VALIDATION_ERROR", `outputs[${index}]: ${why}`, 400);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The outputs a person or an agent gave, checked: each names a node, and gives a branch, an output, or both. */
export function traceGivenOf(raw: readonly unknown[] | undefined): TraceGiven[] {
  const out: TraceGiven[] = [];
  for (const [index, item] of (raw ?? []).entries()) {
    if (!isRecord(item)) throw bad(index, "an output is { nodeId, pass?, branch?, output? }");
    const unknown = Object.keys(item).filter((key) => !["nodeId", "pass", "branch", "output"].includes(key));
    if (unknown.length > 0) throw bad(index, `unknown field ${unknown.slice(0, 4).join(", ")}`);
    if (typeof item.nodeId !== "string" || !NODE_ID.test(item.nodeId)) throw bad(index, "nodeId names a node");
    if (item.pass !== undefined && (!Number.isInteger(item.pass) || (item.pass as number) < 0 || (item.pass as number) > 10)) throw bad(index, "pass is a whole number from 0 to 10");
    if (item.branch !== undefined && (typeof item.branch !== "string" || !BRANCH.test(item.branch))) throw bad(index, "branch is a branch name");
    if (item.output !== undefined && !isRecord(item.output)) throw bad(index, "output is an object");
    if (item.branch === undefined && item.output === undefined) throw bad(index, "give a branch, an output, or both");
    out.push({
      nodeId: item.nodeId,
      ...(item.pass !== undefined ? { pass: item.pass as number } : {}),
      ...(item.branch !== undefined ? { branch: item.branch as string } : {}),
      ...(item.output !== undefined ? { output: item.output as Record<string, unknown> } : {}),
    });
  }
  return out;
}

/**
 * Refuses what a caller handed a trace when it is past a bound: one walk with no recursion that counts bytes, values and depth
 * and ends at the first bound passed. ⚠ THE FIRST THING DONE WITH CALLER DATA, on every road in (the route, the service and the MCP
 * tool): nothing stringifies or recurses over it before this has passed, because a value nested sixty thousand deep is 118 KiB that
 * held the thread for seconds and ended in a stack overflow, a 500, before the trace's own clock had started.
 */
export function assertTraceCaller(input: unknown, what = "A trace's request"): void {
  const checked = inspectCaller(input);
  if (checked.ok) return;
  const why = { bytes: `is more than ${TRACE_BODY_MAX} bytes`, values: `has more than ${CALLER_LIMITS.values} values`, depth: `nests deeper than ${CALLER_LIMITS.depth}` }[checked.reason];
  throw new AppException("PAYLOAD_TOO_LARGE", `${what} ${why}`, 413);
}

/** The route's first look: the declared size, then the walk. The body is parsed already; it is not stringified. */
export function assertTraceSize(request: Request, body: unknown, what = "A trace's request"): void {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > TRACE_BODY_MAX) throw new AppException("PAYLOAD_TOO_LARGE", `${what} is at most ${TRACE_BODY_MAX} bytes`, 413);
  assertTraceCaller(body, what);
}

/**
 * The MCP tool's own budget. The route's budget is by path and the MCP road is one path (`/mcp`) under the general profile, so a
 * key in a loop could run a trace (up to its time cap of one core) as fast as it could ask. Held to the route's own number: twenty a
 * minute per key. In this process's memory: one per replica, which bounds a replica and not the fleet.
 */
export class TraceMeter {
  private readonly stamps = new Map<string, number[]>();

  constructor(
    private readonly limit = 20,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
    private readonly refusal = "Too many traces: at most twenty a minute",
  ) {}

  take(key: string): void {
    const now = this.now();
    const recent = (this.stamps.get(key) ?? []).filter((stamp) => now - stamp < this.windowMs);
    if (recent.length >= this.limit) {
      this.stamps.set(key, recent);
      throw new AppException("RATE_LIMIT_EXCEEDED", this.refusal, 429);
    }
    recent.push(now);
    this.stamps.set(key, recent);
    if (this.stamps.size > 5_000) for (const [name, list] of this.stamps) if (list.every((stamp) => now - stamp >= this.windowMs)) this.stamps.delete(name);
  }
}

/** One meter for the process: every gateway made for a call shares it. */
export const MCP_TRACE_METER = new TraceMeter();
/**
 * Runs of one node, for one person whichever way they or their keys ask, REST and MCP together. The route's own budget
 * (`WORKFLOW_NODE_RUN_BUDGET`) sees no call to `/mcp`.
 */
export const nodeRunMeter = (now: () => number): TraceMeter => new TraceMeter(10, 60_000, now, "Too many runs of one node: at most ten a minute");

/** A trace takes only the values supplied by its caller. It never reads the live memory. */
export function checkedSubjectState(state: unknown, definition: WorkflowDefinition): Record<string, string> {
  const names = issueStateNames(definition);
  if (!isRecord(state) || Object.entries(state).some(([name, value]) => !names.includes(name) || typeof value !== "string" || textLength(value) > ISSUE_STATE_LIMITS.value)) {
    throw new AppException("VALIDATION_ERROR", "subjectState gives text up to 500 characters for names in issues.state", 400);
  }
  return state as Record<string, string>;
}

/** The issue a caller says a run is about, as a run keeps it. Nothing without a key: a page's address alone names no issue. */
export function subjectGiven(key: string | undefined, url: string | undefined): { subject?: RunSubject } {
  const trimmed = cutText(key?.trim() ?? "", RUN_SUBJECT_KEY_MAX);
  return trimmed === "" ? {} : { subject: { key: trimmed, url: url ?? null } };
}
