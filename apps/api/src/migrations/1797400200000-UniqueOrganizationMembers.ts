import type { MigrationInterface, QueryRunner } from "typeorm";

// Compares whole role names and their case, which LIKE ignores on SQLite.
const rank = (member: string): string => {
  const roles = `(',' || REPLACE(${member}."role", ' ', '') || ',')`;
  const has = (role: string): string => `REPLACE(${roles}, ',${role},', '') <> ${roles}`;
  return `CASE WHEN ${has("owner")} THEN 0 WHEN ${has("admin")} THEN 1 WHEN ${has("manager")} THEN 2
    WHEN ${roles} NOT IN (',member,', ',,') THEN 3 ELSE 4 END`;
};
const order = (member: string): string => `(${rank(member)}, ${member}."createdAt", ${member}."id")`;

/** One membership per person and organization. Better Auth's own table allows
 *  several, for example when someone who was added directly also accepted an
 *  invitation. Removing that person, or changing their role, then changed one
 *  row and left the other. Of several rows the one with the highest role stays,
 *  so no organization loses its owner, and one with a role of the application's
 *  own goes before a plain member. */
export class UniqueOrganizationMembers1797400200000 implements MigrationInterface {
  name = "UniqueOrganizationMembers1797400200000";

  async up(queryRunner: QueryRunner): Promise<void> {
    if (queryRunner.connection.options.type === "postgres") {
      // A replica that still runs the previous version must not add a row in between.
      await queryRunner.query(`LOCK TABLE "member" IN SHARE ROW EXCLUSIVE MODE`);
    }
    await queryRunner.query(`
      DELETE FROM "member" WHERE EXISTS (
        SELECT 1 FROM "member" kept
        WHERE kept."organizationId" = "member"."organizationId" AND kept."userId" = "member"."userId"
          AND ${order("kept")} < ${order('"member"')}
      )
    `);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_member_organization_user" ON "member" ("organizationId", "userId")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "UQ_member_organization_user"`);
  }
}
