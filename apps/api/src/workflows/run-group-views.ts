import { In, type Repository } from "typeorm";

import { workflowGroup, type WorkflowDefinition, type WorkflowGroup, type WorkflowGroupMode } from "@pdmux/core";

import { blockersOf, groupOfRun, groupUseOf, waitingSince } from "./run-groups";
import { hasPlaceNow } from "./run-places";
import type { Workflow, WorkflowRun, WorkflowRunStatus, WorkflowVersion } from "./workflow.entity";

/**
 * Lock groups as the API shows them: what a run waits for and who is ahead, which group a workflow is in, and the
 * groups of an organization. Names, states and times only: nothing from a host, so a read-tier key gets them too.
 */

/** A run that is in another's way. */
export interface GroupBlocker {
  runId: string;
  workflowId: string;
  workflowName: string | null;
  status: WorkflowRunStatus;
  mode: WorkflowGroupMode;
}

export interface RunGroupView {
  name: string;
  mode: WorkflowGroupMode;
  /**
   * `waiting`: it stands in the group's line. `held`: it has the group. `released`: it had it and has ended. `none`: it
   * never had it and is not in line: it waits for something else first (a start approval, its workflow's limit), or it
   * ended before its turn.
   */
  state: "waiting" | "held" | "released" | "none";
  /** When it got in line, or took the group; null for `none`. */
  since: string | null;
  /** When a waiting run stops waiting and ends. */
  expiresAt: string | null;
  /** The runs ahead of a waiting run, at most ten: those that hold the group, then those before it in line. */
  blockedBy: GroupBlocker[];
  /** How many `blockedBy` named, for a reader who is not told which (`run-redaction.ts`); absent otherwise. */
  ahead?: number;
}

export interface GroupMember {
  id: string;
  name: string;
  mode: WorkflowGroupMode;
}

export interface LockGroupView {
  name: string;
  holders: Array<GroupBlocker & { since: string | null }>;
  waiting: Array<GroupBlocker & { since: string | null }>;
  /** The workflows whose current version names the group. */
  workflows: GroupMember[];
}

/** The state of a run's group from its own row, without asking who is ahead. */
export function rowGroup(run: WorkflowRun): RunGroupView | null {
  const use = groupUseOf(run);
  if (!use) return null;
  if (run.status === "queued" && run.lockWaiting) return { ...use, state: "waiting", since: waitingSince(run).toISOString(), expiresAt: null, blockedBy: [] };
  if (!run.lockTakenAt) return { ...use, state: "none", since: null, expiresAt: null, blockedBy: [] };
  return { ...use, state: hasPlaceNow(run) ? "held" : "released", since: run.lockTakenAt.toISOString(), expiresAt: null, blockedBy: [] };
}

interface GroupRepositories {
  workflows: Repository<Workflow>;
  versions: Repository<WorkflowVersion>;
  runs: Repository<WorkflowRun>;
}

/** How many versions' groups are remembered: a version never changes, so this only bounds the memory. */
const REMEMBERED = 2_000;

export class RunGroupViews {
  private readonly ofVersion = new Map<string, WorkflowGroup | null>();

  /** `heldUntil`: when the server's last drain ended, as the engine reads it for a run's wait (`groupOfRun`). */
  constructor(private readonly repos: GroupRepositories, private readonly heldUntil: () => Promise<Date | null> = async () => null) {}

  /** Each run's group; for a waiting one with the runs ahead and when it stops waiting. */
  async ofRuns(runs: readonly WorkflowRun[]): Promise<Map<string, RunGroupView>> {
    const views = new Map<string, RunGroupView>();
    const waits = new Map<string, WorkflowRun[]>();
    for (const run of runs) {
      const view = rowGroup(run);
      const use = groupUseOf(run);
      if (!view || !use) continue;
      views.set(run.id, view);
      if (view.state === "waiting") waits.set(run.id, await blockersOf(this.repos.runs, run, use, "in-line"));
    }
    if (waits.size === 0) return views;
    const names = await this.names([...waits.values()].flat());
    const groups = await this.ofVersions(runs.filter((run) => waits.has(run.id)).map((run) => run.versionId));
    const heldUntil = await this.heldUntil();
    for (const run of runs) {
      const view = views.get(run.id);
      const ahead = waits.get(run.id);
      if (!view || !ahead) continue;
      const saved = groups.get(run.versionId);
      const group = groupOfRun(run, saved ? { concurrency: { group: saved.name, mode: saved.mode, waitMinutes: saved.waitMinutes, noticeMinutes: saved.noticeMinutes } } : null, heldUntil);
      views.set(run.id, { ...view, expiresAt: group ? new Date(waitingSince(run).getTime() + group.waitMinutes * 60_000).toISOString() : null, blockedBy: ahead.map((blocker) => blockerView(blocker, names)) });
    }
    return views;
  }

  /** The group of each workflow's current version, and how many of its runs stand in line. */
  async ofWorkflows(rows: readonly Workflow[]): Promise<Map<string, { name: string; mode: WorkflowGroupMode; waiting: number }>> {
    const out = new Map<string, { name: string; mode: WorkflowGroupMode; waiting: number }>();
    if (rows.length === 0) return out;
    const versions = await this.repos.versions.createQueryBuilder("version").innerJoin("version.workflow", "workflow", "workflow.currentVersion = version.version")
      .select(["version.id", "version.workflowId"]).where("workflow.id IN (:...ids)", { ids: rows.map((row) => row.id) }).getMany();
    const groups = await this.ofVersions(versions.map((version) => version.id));
    const waiting = new Map((await this.repos.runs.createQueryBuilder("run").select("run.workflowId", "id").addSelect("COUNT(*)", "waiting")
      .where("run.workflowId IN (:...ids) AND run.status = 'queued' AND run.lockWaiting", { ids: rows.map((row) => row.id) }).groupBy("run.workflowId")
      .getRawMany<{ id: string; waiting: string | number }>()).map((row) => [row.id, Number(row.waiting)]));
    for (const version of versions) {
      const group = groups.get(version.id);
      if (group) out.set(version.workflowId, { name: group.name, mode: group.mode, waiting: waiting.get(version.workflowId) ?? 0 });
    }
    return out;
  }

  /** The organization's groups by name: those its workflows name now, and those a run still holds or waits for. */
  async ofOrganization(organizationId: string): Promise<LockGroupView[]> {
    const rows = await this.repos.workflows.find({ where: { organizationId }, order: { name: "ASC" } });
    const named = await this.ofWorkflows(rows);
    const open = (await this.repos.runs.find({ where: [
      { organizationId, lockWaiting: true, status: "queued" },
      { organizationId, status: In(["running", "paused", "needs-attention"]) },
      { organizationId, cleanupStatus: "running" },
    ], order: { createdAt: "ASC" }, take: 1_000 })).flatMap((run) => {
      const view = rowGroup(run);
      return view && (view.state === "held" || view.state === "waiting") ? [{ run, view }] : [];
    });
    const names = new Map(rows.map((row) => [row.id, row.name]));
    const groups = new Map<string, LockGroupView>();
    const of = (name: string): LockGroupView => {
      const known = groups.get(name) ?? { name, holders: [], waiting: [], workflows: [] };
      groups.set(name, known);
      return known;
    };
    for (const row of rows) {
      const group = named.get(row.id);
      if (group) of(group.name).workflows.push({ id: row.id, name: row.name, mode: group.mode });
    }
    // The line by its places, which is not how long each has waited (`waitingSince`).
    const place = ({ run, view }: (typeof open)[number]): string => (view.state === "waiting" ? run.lockWaitSince?.toISOString() : view.since) ?? "";
    open.sort((a, b) => place(a).localeCompare(place(b)) || a.run.id.localeCompare(b.run.id));
    for (const { run, view } of open) of(view.name)[view.state === "held" ? "holders" : "waiting"].push({ ...blockerView(run, names), since: view.since });
    return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  private async ofVersions(ids: readonly string[]): Promise<Map<string, WorkflowGroup | null>> {
    const missing = [...new Set(ids)].filter((id) => !this.ofVersion.has(id));
    if (missing.length > 0) {
      if (this.ofVersion.size > REMEMBERED) this.ofVersion.clear();
      for (const version of await this.repos.versions.find({ where: { id: In(missing) }, select: { id: true, definition: true } })) {
        this.ofVersion.set(version.id, workflowGroup(JSON.parse(version.definition) as WorkflowDefinition));
      }
    }
    return new Map(ids.map((id) => [id, this.ofVersion.get(id) ?? null]));
  }

  private async names(runs: readonly WorkflowRun[]): Promise<Map<string, string>> {
    const ids = [...new Set(runs.map((run) => run.workflowId))];
    if (ids.length === 0) return new Map();
    return new Map((await this.repos.workflows.find({ where: { id: In(ids) }, select: { id: true, name: true } })).map((row) => [row.id, row.name]));
  }
}

function blockerView(run: WorkflowRun, names: ReadonlyMap<string, string>): GroupBlocker {
  return { runId: run.id, workflowId: run.workflowId, workflowName: names.get(run.workflowId) ?? null, status: run.status, mode: run.lockMode ?? "exclusive" };
}
