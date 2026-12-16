import type { MigrationInterface, QueryRunner } from "typeorm";

/** Who manages the members of a team. A row belongs to one team membership, not
 *  to a user and a team, so someone who leaves a team and comes back is an
 *  ordinary member again. Better Auth creates `teamMember` and `user` first:
 *  `migrate:all` runs its schema step before this one. */
export class CreateTeamManager1797400100000 implements MigrationInterface {
  name = "CreateTeamManager1797400100000";

  async up(queryRunner: QueryRunner): Promise<void> {
    const sqlite = queryRunner.connection.options.type === "better-sqlite3";
    await queryRunner.query(`
      CREATE TABLE "team_manager" (
        "teamMemberId" text NOT NULL,
        "grantedBy" text,
        "createdAt" ${sqlite ? "datetime" : "TIMESTAMP WITH TIME ZONE"} NOT NULL DEFAULT ${sqlite ? "CURRENT_TIMESTAMP" : "now()"},
        CONSTRAINT "PK_team_manager" PRIMARY KEY ("teamMemberId"),
        CONSTRAINT "FK_team_manager_member" FOREIGN KEY ("teamMemberId") REFERENCES "teamMember" ("id") ON DELETE CASCADE,
        CONSTRAINT "FK_team_manager_granted_by" FOREIGN KEY ("grantedBy") REFERENCES "user" ("id") ON DELETE SET NULL
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "team_manager"`);
  }
}
