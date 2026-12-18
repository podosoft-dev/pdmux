import { approvalApprovers, fillApprovalFacts, type ApprovalFact, type TemplateContext } from "@pdmux/core";
import type { DataSource } from "typeorm";
import type { Memberships } from "../auth/memberships";

/**
 * What an approval keeps from its config when it opens: its facts, filled once, and the members it
 * names as approvers. ⚠ FACTS ARE FILLED ONCE. A waiting approval wakes for its reminders; the card
 * keeps showing what the steps said when it opened, so a stored list is never filled again.
 */
export function approvalOpening(
  config: Record<string, unknown>,
  context: TemplateContext,
  stored: Record<string, unknown> | null | undefined,
): { facts?: ApprovalFact[]; approvers?: string[] } {
  const facts = factsOf(stored) ?? fillApprovalFacts(config, context);
  const approvers = approvalApprovers(config);
  return { ...(facts.length > 0 ? { facts } : {}), ...(approvers.length > 0 ? { approvers } : {}) };
}

/** The facts an approval's step stored when it opened; undefined when it lists none. */
export function factsOf(output: Record<string, unknown> | null | undefined): ApprovalFact[] | undefined {
  const facts = output?.facts;
  return Array.isArray(facts) && facts.length > 0 ? (facts as ApprovalFact[]) : undefined;
}

/** The user ids an approval's step names as approvers, as it stored them when it opened. */
export function namedApproversOf(output: Record<string, unknown> | null | undefined): string[] {
  const approvers = output?.approvers;
  return Array.isArray(approvers) ? approvers.filter((id): id is string => typeof id === "string") : [];
}

/**
 * The organization's members as an approval's approvers are checked against. ⚠ READ AT THE MOMENT.
 * A definition names people by id; whether each is still a member is asked here when the workflow is
 * saved and again when they answer, never taken from the definition. The editor lists the members
 * through the auth server's own `organization/list-members`; nothing here lists them.
 */
export interface WorkflowMembers {
  /** Which of `userIds` are members of the organization now. */
  present(organizationId: string, userIds: readonly string[]): Promise<Set<string>>;
  /** The names of those of `userIds` who are members of the organization now, by id (the email when a name is empty). */
  names(organizationId: string, userIds: readonly string[]): Promise<Map<string, string>>;
}

/** The members, as the auth tables hold them. */
export class SqlWorkflowMembers implements WorkflowMembers {
  constructor(private readonly dataSource: DataSource) {}

  async present(organizationId: string, userIds: readonly string[]): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const rows = (await this.dataSource.query(
      'SELECT "userId" FROM "member" WHERE "organizationId" = $1 AND "userId" = ANY($2)',
      [organizationId, [...userIds]],
    )) as Array<{ userId: string }>;
    return new Set(rows.map((row) => row.userId));
  }

  async names(organizationId: string, userIds: readonly string[]): Promise<Map<string, string>> {
    if (userIds.length === 0) return new Map();
    const rows = (await this.dataSource.query(
      'SELECT u."id", u."name", u."email" FROM "user" AS u JOIN "member" AS m ON m."userId" = u."id" WHERE m."organizationId" = $1 AND u."id" = ANY($2)',
      [organizationId, [...userIds]],
    )) as Array<{ id: string; name: string | null; email: string | null }>;
    return new Map(rows.map((row) => [row.id, row.name && row.name.length > 0 ? row.name : (row.email ?? row.id)]));
  }

  /** The names of these users, by id (the email when a name is empty), whatever organization they are in. */
  async userNames(userIds: readonly string[]): Promise<Map<string, string>> {
    if (userIds.length === 0) return new Map();
    const rows = (await this.dataSource.query('SELECT "id", "name", "email" FROM "user" WHERE "id" = ANY($1)', [[...userIds]])) as Array<{ id: string; name: string | null; email: string | null }>;
    return new Map(rows.map((row) => [row.id, row.name && row.name.length > 0 ? row.name : (row.email ?? row.id)]));
  }
}

/**
 * The approvers a personal workflow may name: people who are in a team with its owner now, while team
 * sharing is on. An organization's approvers stay its members (`organization`).
 *
 * ⚠ NAMING IS NOT REACHING. A person named here answers only through a share of the workflow with
 * their team (`team-access.ts` reaches the step), and never for a run they started themselves
 * (`WorkflowsService.answerRight`). With sharing off, or teams unreadable, a personal workflow names
 * nobody, as before.
 */
export class TeamWorkflowMembers implements WorkflowMembers {
  constructor(
    private readonly organization: WorkflowMembers,
    private readonly memberships: () => Pick<Memberships, "teams"> | undefined,
    private readonly enabled: () => Promise<boolean>,
    private readonly userNames: (userIds: readonly string[]) => Promise<Map<string, string>>,
  ) {}

  async present(organizationId: string, userIds: readonly string[]): Promise<Set<string>> {
    const owner = personalOwnerOf(organizationId);
    return owner === null ? this.organization.present(organizationId, userIds) : new Set(await this.teammates(owner, userIds));
  }

  async names(organizationId: string, userIds: readonly string[]): Promise<Map<string, string>> {
    const owner = personalOwnerOf(organizationId);
    if (owner === null) return this.organization.names(organizationId, userIds);
    const present = await this.teammates(owner, userIds);
    return present.length > 0 ? this.userNames(present) : new Map();
  }

  /** Those of `userIds` in a team with `owner` now; nobody when sharing is off or a read fails. */
  private async teammates(owner: string, userIds: readonly string[]): Promise<string[]> {
    if (userIds.length === 0) return [];
    try {
      const memberships = this.memberships();
      if (!memberships || !(await this.enabled())) return [];
      const owners = new Set((await memberships.teams(owner)).map((team) => team.teamId));
      if (owners.size === 0) return [];
      const found: string[] = [];
      for (const id of new Set(userIds)) {
        if (id === owner) {
          found.push(id);
          continue;
        }
        if ((await memberships.teams(id)).some((team) => owners.has(team.teamId))) found.push(id);
      }
      return found;
    } catch (error) {
      console.error("[workflows] Failed to read the teams of an approval's approvers:", error instanceof Error ? error.message : error);
      return [];
    }
  }
}

function personalOwnerOf(scope: string): string | null {
  return scope.startsWith("personal:") && scope.length > "personal:".length ? scope.slice("personal:".length) : null;
}
