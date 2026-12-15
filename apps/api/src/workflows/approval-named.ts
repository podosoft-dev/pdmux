import { approvalApprovers, fillApprovalFacts, type ApprovalFact, type TemplateContext } from "@pdmux/core";
import type { DataSource } from "typeorm";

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
}
