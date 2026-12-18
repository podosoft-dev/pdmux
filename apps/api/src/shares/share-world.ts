import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataSource } from "typeorm";
import type { MembershipChange, Memberships, TeamMembership } from "../auth/memberships";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { AccessService, accessDependencies } from "../fleet/access";
import { ResourceShare } from "../fleet/resource-share.entity";
import type { ScopedSession } from "../fleet/session-scope";
import { Host } from "../hosts/host.entity";
import { Workflow } from "../workflows/workflow.entity";
import { SharesService } from "./shares.service";

/**
 * A real SQLite database with the application's tables (the share table's unique indexes included) and
 * the Better Auth tables the share API reads (`user`, `team`, `member`, `teamMember`), PodoKit's memberships
 * read from them as `MEMBERSHIPS.teams` reads them, and the real access decision over both. Every audit row
 * is kept.
 *
 * `setTeams` changes who is in which team the way Better Auth does: leaving deletes the `teamMember` row
 * and joining again inserts a new one with a new id.
 *
 * Teams: t1 and t2 are organization org-1's, t3 is org-2's. Everyone is a member of both organizations.
 */
export async function shareWorld() {
  const root = mkdtempSync(join(tmpdir(), "pdmux-shares-"));
  const db: DataSource = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "shares.sqlite"), entities: APP_ENTITIES, synchronize: true });
  await db.initialize();
  await db.query(`CREATE TABLE "user" ("id" text PRIMARY KEY, "name" text, "email" text, "role" text, "banned" integer, "banExpires" text)`);
  await db.query(`CREATE TABLE "team" ("id" text PRIMARY KEY, "name" text, "organizationId" text)`);
  await db.query(`CREATE TABLE "member" ("id" text PRIMARY KEY, "organizationId" text, "userId" text)`);
  await db.query(`CREATE TABLE "teamMember" ("id" text PRIMARY KEY, "teamId" text, "userId" text)`);
  const people = ["owner", "member", "manager", "stranger"];
  for (const id of people) await db.query(`INSERT INTO "user" ("id", "name", "email") VALUES ('${id}', '${id} name', '${id}@example.com')`);
  const teamOrg: Record<string, string> = { t1: "org-1", t2: "org-1", t3: "org-2" };
  for (const [id, org] of Object.entries(teamOrg)) await db.query(`INSERT INTO "team" ("id", "name", "organizationId") VALUES ('${id}', 'Team ${id}', '${org}')`);
  for (const id of people) for (const org of ["org-1", "org-2"]) await db.query(`INSERT INTO "member" ("id", "organizationId", "userId") VALUES ('${id}-${org}', '${org}', '${id}')`);

  const teamsOf = async (userId: string): Promise<string[]> =>
    (await db.query(`SELECT tm."teamId" AS "teamId" FROM "teamMember" tm JOIN "team" t ON t."id" = tm."teamId" JOIN "member" m ON m."organizationId" = t."organizationId" AND m."userId" = tm."userId" WHERE tm."userId" = ? ORDER BY tm."teamId"`, [userId]) as { teamId: string }[]).map((row) => row.teamId);
  /** Leave the teams not listed (the row is deleted) and join the new ones (a new row, a new id). */
  const setTeams = async (userId: string, teamIds: string[]): Promise<void> => {
    const now = await teamsOf(userId);
    for (const teamId of now.filter((teamId) => !teamIds.includes(teamId))) await db.query(`DELETE FROM "teamMember" WHERE "userId" = ? AND "teamId" = ?`, [userId, teamId]);
    for (const teamId of teamIds.filter((teamId) => !now.includes(teamId))) await db.query(`INSERT INTO "teamMember" ("id", "teamId", "userId") VALUES (?, ?, ?)`, [randomUUID(), teamId, userId]);
  };
  const initial: Record<string, string[]> = { owner: ["t1", "t2"], member: ["t1"], manager: ["t1"], stranger: ["t3"] };
  for (const [userId, teamIds] of Object.entries(initial)) await setTeams(userId, teamIds);
  const managers = new Set(["manager:t1"]);
  const memberships: Pick<Memberships, "teams" | "canManageTeam"> = {
    teams: async (userId): Promise<TeamMembership[]> => (await teamsOf(userId)).map((teamId) => ({ teamId, name: `Team ${teamId}`, organizationId: teamOrg[teamId] ?? "", manager: managers.has(`${userId}:${teamId}`) })),
    canManageTeam: async (userId, teamId) => managers.has(`${userId}:${teamId}`) && (await teamsOf(userId)).includes(teamId),
  };
  const switchState = { on: true };
  const audits: Record<string, unknown>[] = [];
  const shares = new SharesService({
    dataSource: db,
    memberships: () => memberships,
    enabled: async () => switchState.on,
    audit: async (entry) => { audits.push(entry as Record<string, unknown>); },
  });
  const access = new AccessService(accessDependencies(db, () => memberships, async () => switchState.on));

  const host = async (organizationId: string, label: string): Promise<string> =>
    (await db.getRepository(Host).save(db.getRepository(Host).create({ organizationId, label }))).id;
  const workflow = async (organizationId: string, name: string): Promise<string> =>
    (await db.getRepository(Workflow).save(db.getRepository(Workflow).create({ organizationId, name, ownerId: "owner", ownerName: "owner", triggerType: "manual", currentVersion: 1 }))).id;

  return {
    db, shares, access, setTeams, managers, switchState, audits, memberships,
    host, workflow,
    rows: (): Promise<ResourceShare[]> => db.getRepository(ResourceShare).find(),
    /** PodoKit's notice of a membership change, as `MEMBERSHIPS.onChange` delivers it. */
    changed: (change: MembershipChange): Promise<void> => shares.membershipChanged(change),
    close: async (): Promise<void> => { await db.destroy(); rmSync(root, { recursive: true, force: true }); },
  };
}

/** `phone`: a session the iOS app's sign-in made (`auth/mobile-auth.ts` names the app on it). */
export const who = (id: string, options: { activeOrganizationId?: string; admin?: boolean; apiKey?: boolean; phone?: boolean } = {}): ScopedSession => ({
  user: { id, name: `${id} name`, email: `${id}@example.com`, role: options.admin ? "admin" : "user" },
  session: {
    ...(options.activeOrganizationId ? { activeOrganizationId: options.activeOrganizationId } : {}),
    ...(options.phone ? { clientApp: "pdmux-ios" } : {}),
  },
  ...(options.apiKey ? { apiKey: { keyId: `${id}-key`, tier: "admin" as const } } : {}),
});

export const actor = (id: string) => ({ userId: id, name: `${id} name`, email: `${id}@example.com` });

/** The status, code and message of a refusal. */
export async function refusal(promise: Promise<unknown>): Promise<{ status: number; code: string; message: string }> {
  try {
    await promise;
  } catch (error) {
    const known = error as { statusCode?: number; code?: string; message?: string };
    if (typeof known.statusCode === "number") return { status: known.statusCode, code: String(known.code), message: String(known.message) };
    throw error;
  }
  throw new Error("expected a refusal");
}
