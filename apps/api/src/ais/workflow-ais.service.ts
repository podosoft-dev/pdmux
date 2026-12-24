import {
  AI_KEY_PATTERN, AI_KINDS, AI_LIMITS, AI_REST_EVERYWHERE, aiLeftWithout, aiNamings, readAiListSpec, readAiSpec,
  type AiKind, type AiListSpec, type AiProblem, type AiRecord, type AiSpec, type ProgramCaps, type WorkflowDefinition,
} from "@pdmux/core";
import type { DataSource, EntityManager, Repository } from "typeorm";

import { restingAis, restsFor, wakeAi, type AiRest } from "../automation/ai-rest";
import { aiPlaces, aiUsers, isUniqueViolation, type AutomationSlots } from "../automation/automation-slots";
import type { AutomationSlot } from "../automation/automation-slot.entity";
import { AppException } from "../common/app-exception";
import { assertStorable, cutText } from "../common/text-cut";
import { WorkflowVersion } from "../workflows/workflow.entity";
import { WorkflowAi } from "./workflow-ai.entity";

export interface AiView {
  id: string;
  key: string;
  kind: AiKind;
  label: string;
  enabled: boolean;
  spec: AiSpec | AiListSpec;
  revision: number;
  /** An AI whose program nobody defines any more: no step can use it. */
  programMissing: boolean;
  /** How many of the scope's workflows name it, themselves or through a list. */
  workflowCount: number;
  /** How many runs use it now; 0 for a list. */
  inUse: number;
  /** Where it is left alone after a failure, and whether sessions leave it alone everywhere; null when it is not. A host may be there twice, once for judges. */
  resting: { everywhere: boolean; hosts: AiRest[] } | null;
  createdAt: string;
  updatedAt: string;
}

/** A step that uses an AI or a list. */
export interface AiUseStep {
  nodeId: string;
  /** The name the step gives: the AI's own, or a list it is in. */
  name: string;
  /** Without it, the step still has an AI that is on. */
  othersLeft: boolean;
}

export interface AiUses {
  /** The lists an AI is in. */
  lists: string[];
  workflows: Array<{ id: string; name: string; enabled: boolean; steps: AiUseStep[] }>;
}

/** What was there before a change and what is there now, for the audit log. */
export interface AiChange {
  before: AiValues | null;
  after: AiValues | null;
}
export type AiValues = Pick<AiView, "kind" | "label" | "enabled" | "spec" | "revision">;

export interface AiInput {
  key?: unknown;
  kind?: unknown;
  label?: unknown;
  enabled?: unknown;
  spec?: unknown;
  /** Of a change: the revision it was made to. Absent for a caller that did not read it first. */
  revision?: unknown;
}

/** What the AIs of a scope are doing: the places taken, and where they rest. */
interface AiState { places: AutomationSlot[]; rests: Map<string, AiRest[]> }
interface Named { id: string; name: string; enabled: boolean; steps: Array<{ nodeId: string; name: string }> }

/** How often a write reads again when somebody changed the row in between. */
const WRITE_TRIES = 5;

const recordOf = ({ id, key, kind, label, enabled, spec, revision }: WorkflowAi): AiRecord => ({ id, key, kind, label, enabled, spec, revision }) as AiRecord;
const valuesOf = ({ kind, label, enabled, spec, revision }: WorkflowAi): AiValues => ({ kind, label, enabled, spec, revision });
const flag = (value: unknown): value is true | 1 => value === true || value === 1;

function invalid(problems: AiProblem[]): AppException {
  return new AppException("AI_INVALID", "The AI's settings have problems; see details", 400, { problems });
}

/** ⚠ ANOTHER SCOPE'S IS ANSWERED LIKE ONE THAT IS NOT THERE. */
const unknown = (key: string): AppException => new AppException("AI_UNKNOWN", `No AI or list is named ${cutText(key, 48).text}`, 404);

/**
 * The AIs a scope names for its workflows, and what uses them.
 *
 * ⚠ ONE THAT IS IN USE CAN STILL BE SWITCHED OFF OR DELETED, once the caller confirms: on the day a subscription ends it has to go.
 */
export class WorkflowAisService {
  constructor(
    private readonly db: DataSource,
    private readonly programs: (organizationId: string) => Promise<readonly ProgramCaps[]>,
    private readonly slots: AutomationSlots,
  ) {}

  private rows(within?: EntityManager): Repository<WorkflowAi> {
    return (within ?? this.db.manager).getRepository(WorkflowAi);
  }

  private find(organizationId: string, within?: EntityManager): Promise<WorkflowAi[]> {
    return this.rows(within).find({ where: { organizationId }, order: { key: "ASC" } });
  }

  /** What a step chooses from. */
  async records(organizationId: string): Promise<AiRecord[]> {
    return (await this.find(organizationId)).map(recordOf);
  }

  async list(organizationId: string): Promise<AiView[]> {
    const rows = await this.find(organizationId);
    const [programs, named, state] = await Promise.all([this.programs(organizationId), this.named(organizationId), this.state(organizationId)]);
    return rows.map((row) => this.view(row, programs, usesOf(row.key, rows.map(recordOf), named).workflows.length, state));
  }

  async uses(organizationId: string, key: string): Promise<AiUses> {
    const rows = await this.find(organizationId);
    if (!rows.some((row) => row.key === key)) throw unknown(key);
    return usesOf(key, rows.map(recordOf), await this.named(organizationId));
  }

  /** `uses`: the workflows that name the key already, whose steps use the new one from now on. */
  async create(organizationId: string, input: AiInput, by: string): Promise<{ ai: AiView; uses: AiUses; change: AiChange }> {
    const { key, kind, enabled = true } = input;
    const problems: AiProblem[] = [];
    if (typeof key !== "string" || !AI_KEY_PATTERN.test(key)) problems.push({ field: "key", code: "AI_KEY_INVALID" });
    if (!(AI_KINDS as readonly unknown[]).includes(kind)) problems.push({ field: "kind", code: "AI_KIND_INVALID" });
    if (typeof enabled !== "boolean") problems.push({ field: "enabled", code: "AI_VALUE_INVALID" });
    const label = labelOf(input.label, problems);
    if (problems.length > 0) throw invalid(problems);
    const rows = await this.find(organizationId);
    const programs = await this.programs(organizationId);
    const spec = specOf(kind as AiKind, input.spec, rows, programs);
    if (rows.some((row) => row.key === key)) throw taken(String(key));
    if (rows.length >= AI_LIMITS.perScope) throw new AppException("AI_LIMIT", `A scope names at most ${AI_LIMITS.perScope} AIs and lists`, 409);
    let row: WorkflowAi;
    try {
      row = await this.rows().save(this.rows().create({ organizationId, key: String(key), kind: kind as AiKind, label, enabled: enabled as boolean, spec, revision: 1, updatedBy: by }));
    } catch (error: unknown) {
      if (isUniqueViolation(error)) throw taken(String(key));
      throw error;
    }
    const uses = usesOf(row.key, [...rows, row].map(recordOf), await this.named(organizationId));
    return { ai: this.view(row, programs, uses.workflows.length, await this.state(organizationId)), uses, change: { before: null, after: valuesOf(row) } };
  }

  /** Changes what `input` gives and leaves the rest; with a `revision`, only while that is the present one. Switching one off that is in use needs `confirm`. */
  async update(organizationId: string, key: string, input: AiInput, by: string, confirm = false): Promise<{ ai: AiView; change: AiChange }> {
    for (let left = WRITE_TRIES; ; left--) {
      const rows = await this.find(organizationId);
      const row = rows.find((one) => one.key === key);
      if (!row) throw unknown(key);
      if (input.key !== undefined && input.key !== key) throw new AppException("AI_KEY_IMMUTABLE", "The name steps use does not change; add another AI instead", 400);
      const problems: AiProblem[] = [];
      if (input.kind !== undefined && input.kind !== row.kind) problems.push({ field: "kind", code: "AI_KIND_INVALID" });
      if (input.revision !== undefined && !Number.isSafeInteger(input.revision)) problems.push({ field: "revision", code: "AI_VALUE_INVALID" });
      if (input.enabled !== undefined && typeof input.enabled !== "boolean") problems.push({ field: "enabled", code: "AI_VALUE_INVALID" });
      const label = input.label === undefined ? row.label : labelOf(input.label, problems);
      if (problems.length > 0) throw invalid(problems);
      // ⚠ WHAT WAS CHANGED FROM MUST STILL BE THERE: a form sends all that it shows, and would take back what somebody else saved since.
      if (input.revision !== undefined && input.revision !== row.revision) throw changing();
      const programs = await this.programs(organizationId);
      // ⚠ ONLY WHAT IS GIVEN IS CHECKED: one whose program is gone can still be switched off.
      const spec = input.spec === undefined ? row.spec : specOf(row.kind, input.spec, rows, programs);
      const enabled = (input.enabled as boolean | undefined) ?? row.enabled;
      const uses = usesOf(key, rows.map(recordOf), await this.named(organizationId));
      if (row.enabled && !enabled && !confirm) assertUnused(key, uses);
      const next = { label, enabled, spec, revision: row.revision + 1, updatedBy: by, updatedAt: new Date() };
      if ((await this.rows().update({ id: row.id, revision: row.revision }, next as never)).affected) {
        const saved = { ...row, ...next } as WorkflowAi;
        return { ai: this.view(saved, programs, uses.workflows.length, await this.state(organizationId)), change: { before: valuesOf(row), after: valuesOf(saved) } };
      }
      if (left <= 1) throw changing();
    }
  }

  /** Deletes it and takes it out of every list it is in. One that is in use needs `confirm`. */
  async remove(organizationId: string, key: string, by: string, confirm = false): Promise<{ id: string; key: string; label: string; lists: string[]; change: AiChange }> {
    for (let left = WRITE_TRIES; ; left--) {
      const rows = await this.find(organizationId);
      const row = rows.find((one) => one.key === key);
      if (!row) throw unknown(key);
      const uses = usesOf(key, rows.map(recordOf), await this.named(organizationId));
      if (!confirm) assertUnused(key, uses);
      const holding = rows.filter((one) => uses.lists.includes(one.key));
      const done = await this.db.transaction(async (within) => {
        for (const list of holding) {
          const spec = { ...(list.spec as AiListSpec), members: (list.spec as AiListSpec).members.filter((member) => member !== key) };
          const moved = await this.rows(within).update({ id: list.id, revision: list.revision }, { spec, revision: list.revision + 1, updatedBy: by, updatedAt: new Date() } as never);
          if (!moved.affected) throw new Raced();
        }
        if (!(await this.rows(within).delete({ id: row.id })).affected) throw new Raced();
        return true;
      }).catch((error: unknown) => {
        if (error instanceof Raced) return false;
        throw error;
      });
      if (done) return { id: row.id, key, label: row.label, lists: uses.lists, change: { before: valuesOf(row), after: null } };
      if (left <= 1) throw changing();
    }
  }

  /** Says that an AI may be used again although it failed a moment ago. */
  async rested(organizationId: string, key: string): Promise<{ id: string; key: string; hosts: number }> {
    const row = (await this.find(organizationId)).find((one) => one.key === key);
    if (!row) throw unknown(key);
    return { id: row.id, key, hosts: await wakeAi(this.slots, row.id) };
  }

  private async state(organizationId: string): Promise<AiState> {
    const [places, rests] = await Promise.all([this.slots.beginning("ai:", organizationId), restingAis(this.slots, organizationId)]);
    return { places, rests };
  }

  /** The steps of the scope's workflows, as they are saved now, that name an AI. */
  private async named(organizationId: string): Promise<Named[]> {
    const rows = await this.db.getRepository(WorkflowVersion).createQueryBuilder("version")
      .innerJoin("workflows", "workflow", 'workflow.id = version."workflowId" AND workflow."currentVersion" = version.version')
      .where('workflow."organizationId" = :organizationId', { organizationId })
      // Most definitions name none, and are not read.
      .andWhere("version.definition LIKE :names", { names: '%"ai":%' })
      .select("workflow.id", "id").addSelect("workflow.name", "name").addSelect("workflow.enabled", "enabled").addSelect("version.definition", "definition")
      .orderBy("workflow.name", "ASC").addOrderBy("workflow.id", "ASC")
      .getRawMany<{ id: string; name: string; enabled: unknown; definition: string }>();
    return rows.map(({ id, name, enabled, definition }) => ({ id, name, enabled: flag(enabled), steps: aiNamings(JSON.parse(definition) as WorkflowDefinition) }));
  }

  private view(row: WorkflowAi, programs: readonly ProgramCaps[], workflowCount: number, { places, rests }: AiState): AiView {
    const hosts = rests.get(row.id);
    const iso = (value: Date | undefined): string => (value instanceof Date ? value : new Date()).toISOString();
    return {
      id: row.id, key: row.key, kind: row.kind, label: row.label, enabled: row.enabled, spec: row.spec, revision: row.revision,
      programMissing: row.kind === "ai" && !programs.some(({ id }) => id === (row.spec as AiSpec).program),
      workflowCount, inUse: aiUsers(places.filter(({ resource }) => resource.startsWith(aiPlaces(row.id)))).size,
      resting: hosts ? { everywhere: restsFor(hosts, false).size >= AI_REST_EVERYWHERE, hosts } : null, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
    };
  }
}

/** Somebody else changed a row since it was read. */
class Raced extends Error {}

const taken = (key: string): AppException => new AppException("AI_KEY_TAKEN", `${key} already names an AI or a list`, 409);
const changing = (): AppException => new AppException("AI_CHANGED", "Somebody else changed this meanwhile; read it again", 409);

function assertUnused(key: string, uses: AiUses): void {
  if (uses.lists.length === 0 && uses.workflows.length === 0) return;
  throw new AppException("AI_IN_USE", `${key} is in use; confirm to go on`, 409, { uses });
}

function labelOf(value: unknown, problems: AiProblem[]): string {
  const label = typeof value === "string" ? value.trim() : "";
  if (label === "" || [...label].length > AI_LIMITS.label) problems.push({ field: "label", code: "AI_LABEL_INVALID" });
  else assertStorable({ label });
  return label;
}

function specOf(kind: AiKind, raw: unknown, rows: readonly WorkflowAi[], programs: readonly ProgramCaps[]): AiSpec | AiListSpec {
  const { spec, problems } = kind === "ai" ? readAiSpec(raw, programs) : readAiListSpec(raw, new Set(rows.filter((row) => row.kind === "ai").map((row) => row.key)));
  if (!spec) throw invalid(problems);
  return spec;
}

function usesOf(key: string, records: readonly AiRecord[], named: readonly Named[]): AiUses {
  const lists = records.flatMap((record) => (record.kind === "list" && record.spec.members.includes(key) ? [record.key] : []));
  const names = new Set([key, ...lists]);
  return {
    lists,
    workflows: named.flatMap(({ steps, ...workflow }) => {
      const using = steps.filter(({ name }) => names.has(name)).map((step) => ({ ...step, othersLeft: aiLeftWithout(step.name, records, key) }));
      return using.length > 0 ? [{ ...workflow, steps: using }] : [];
    }),
  };
}
