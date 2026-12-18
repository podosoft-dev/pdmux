import type { DataSource } from "typeorm";

/**
 * The id of each PodoKit team membership (`teamMember.id`) a user holds now, by team id.
 *
 * A share is bound to the membership its owner held when they shared (`ResourceShare.ownerTeamMemberId`).
 * Leaving a team deletes that row and joining again makes a new one with a new id, so a share from before
 * never counts again, even when the notice of the leave was lost and nothing swept the share. PodoKit's
 * `team_manager` binds a manager to the membership the same way.
 *
 * A team counts only with a membership in its organization, as in PodoKit's `MEMBERSHIPS.teams`.
 */
export async function teamMemberIds(dataSource: DataSource, userId: string): Promise<Map<string, string>> {
  const rows: { id: string; teamId: string }[] = await dataSource.createQueryBuilder()
    .select('tm."id"', "id")
    .addSelect('tm."teamId"', "teamId")
    .from("teamMember", "tm")
    .innerJoin("team", "t", 't."id" = tm."teamId"')
    .innerJoin("member", "m", 'm."organizationId" = t."organizationId" AND m."userId" = tm."userId"')
    .where('tm."userId" = :userId', { userId })
    .getRawMany();
  return new Map(rows.map((row) => [row.teamId, row.id]));
}

/** Whether a share is still bound to its owner's current membership of its team. */
export function boundToMembership(row: { teamId: string; ownerTeamMemberId: string | null }, ownerMemberships: ReadonlyMap<string, string>): boolean {
  return row.ownerTeamMemberId !== null && ownerMemberships.get(row.teamId) === row.ownerTeamMemberId;
}
