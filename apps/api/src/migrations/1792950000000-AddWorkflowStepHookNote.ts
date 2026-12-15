import type { MigrationInterface, QueryRunner } from "typeorm";

/**
 * What a step that rests on the AI CLI's hooks fell back on, taken as it began on a host whose
 * hooks for that program were partial or absent (docs/AUTOMATION.md section 2.2).
 *
 * Nullable, no default: NULL is "nothing to say", every other step. A column of its own and not a
 * key of `output`: `output` is the step's result, every result path replaces it and templates read
 * it, and this note must not change either.
 *
 * Additive, so it can be applied while the server is up and before the code that writes it.
 */
export class AddWorkflowStepHookNote1792950000000 implements MigrationInterface {
  name = "AddWorkflowStepHookNote1792950000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_steps" ADD COLUMN "hookNote" jsonb`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "workflow_steps" DROP COLUMN "hookNote"`);
  }
}
