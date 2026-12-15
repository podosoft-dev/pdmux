import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * A checkout's repository address (`repos.origin`, `host/path`), made on the host from its `origin` remote with every
 * credential dropped, and checked again by the server. It is what tells two checkouts on two hosts are one repository
 * (docs/CLAIMS.md §9). Null for every existing row until the host's next report from an agent that sends it.
 */
export class AddRepoOrigin1792970000000 implements MigrationInterface {
  name = "AddRepoOrigin1792970000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "repos" ADD COLUMN "origin" varchar(512)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "repos" DROP COLUMN "origin"`);
  }
}
