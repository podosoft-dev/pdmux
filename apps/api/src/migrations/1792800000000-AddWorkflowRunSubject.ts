import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * The issue a run is about.
 *
 * - `workflow_runs.subjectKey`: the tracker's key for it (`owner/repo#12`, `ABC-12`), at most 200
 *   characters. Null — every existing row, and every run that never found or read an issue — means
 *   the run has none.
 * - `workflow_runs.subjectUrl`: the page a person opens for it, when the tracker could say.
 * - An index on the organization and the key: `issue.find` asks which runs hold an issue, and the
 *   run list is searched by it.
 *
 * Additive and nullable, so it can be applied while the server is up and before the code that
 * writes it: the older code neither reads nor writes the columns.
 */
export class AddWorkflowRunSubject1792800000000 implements MigrationInterface {
  name = "AddWorkflowRunSubject1792800000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "subjectKey" varchar(200)`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" ADD COLUMN "subjectUrl" varchar(2048)`);
    await queryRunner.query(`CREATE INDEX "IDX_workflow_runs_subject" ON "workflow_runs" ("organizationId", "subjectKey")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_workflow_runs_subject"`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "subjectUrl"`);
    await queryRunner.query(`ALTER TABLE "workflow_runs" DROP COLUMN "subjectKey"`);
  }
}
