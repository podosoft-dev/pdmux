import type { MigrationInterface, QueryRunner } from "typeorm";

// Better Auth creates these tables in its own schema step. `migrate:all` runs
// that step before the application migrations; `migration:run` does not.
const MISSING_TABLES =
  'Better Auth has not created the organization tables yet. Run "bun run --cwd apps/api migrate:all", ' +
  "which applies the Better Auth schema before the application migrations.";

/** Clears the active organization and team of sessions whose user is no longer
 *  a member. Sessions of people who were removed, or who left on another
 *  device, used to keep them. The sessions themselves stay valid. */
export class ClearStaleActiveOrganizations1797400000000 implements MigrationInterface {
  name = "ClearStaleActiveOrganizations1797400000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    if (queryRunner.connection.options.type === "postgres") {
      const [tables] = await queryRunner.query(
        `SELECT to_regclass('"session"') IS NOT NULL AND to_regclass('"teamMember"') IS NOT NULL AS "exist"`,
      ) as Array<{ exist: boolean } | undefined>;
      if (!tables?.exist) throw new Error(MISSING_TABLES);
    }
    try {
      await queryRunner.query(`
        UPDATE "session" SET "activeOrganizationId" = NULL
        WHERE "activeOrganizationId" IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM "member" m
            WHERE m."userId" = "session"."userId" AND m."organizationId" = "session"."activeOrganizationId"
          )
      `);
      await queryRunner.query(`
        UPDATE "session" SET "activeTeamId" = NULL
        WHERE "activeTeamId" IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM "teamMember" tm
            JOIN "team" t ON t."id" = tm."teamId"
            JOIN "member" m ON m."userId" = tm."userId" AND m."organizationId" = t."organizationId"
            WHERE tm."userId" = "session"."userId" AND tm."teamId" = "session"."activeTeamId"
          )
      `);
    } catch (error) {
      if (error instanceof Error && /no such table/.test(error.message)) throw new Error(MISSING_TABLES, { cause: error });
      throw error;
    }
  }

  /** The cleared values were stale, so there is nothing to restore. */
  async down(): Promise<void> {}
}
