import type { MigrationInterface, QueryRunner } from "typeorm";

// Better Auth adds the column in its own schema step (`auth/mobile-auth.ts` declares it). `migrate:all`
// runs that step before the application migrations; `migration:run` does not.
const MISSING_COLUMN =
  'Better Auth has not added the session\'s "clientApp" column yet. Run "bun run --cwd apps/api migrate:all", ' +
  "which applies the Better Auth schema before the application migrations.";

/**
 * The user agent the phone app's sign-in leaves on the session it makes: the app's URLSession sends no
 * User-Agent of its own (`apps/ios/PDMux/PDMuxAPI.swift`), so iOS sends its default,
 * `PDMux/<build> CFNetwork/<version> Darwin/<version>`, and Better Auth stores it at `/mobile/token`.
 * A browser's starts with `Mozilla/`, the desktop app's too.
 */
export const PHONE_USER_AGENT_PATTERN = "PDMux/% CFNetwork/%";

/**
 * Marks the phone sessions made before the server named the app on them (`clientApp`, set at
 * `/mobile/token` from this version), so team sharing does not reach them either. Read from the user
 * agent: a session it cannot tell stays as it is, which is what it was before this version.
 */
export class MarkPhoneSessions1797400500000 implements MigrationInterface {
  name = "MarkPhoneSessions1797400500000";

  async up(queryRunner: QueryRunner): Promise<void> {
    if (queryRunner.connection.options.type === "postgres") {
      const [column] = await queryRunner.query(
        `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'session' AND column_name = 'clientApp') AS "exist"`,
      ) as Array<{ exist: boolean } | undefined>;
      if (!column?.exist) throw new Error(MISSING_COLUMN);
    }
    try {
      await queryRunner.query(
        `UPDATE "session" SET "clientApp" = 'pdmux-ios' WHERE "clientApp" IS NULL AND "userAgent" LIKE '${PHONE_USER_AGENT_PATTERN}'`,
      );
    } catch (error) {
      if (error instanceof Error && /no such (column|table)/.test(error.message)) throw new Error(MISSING_COLUMN, { cause: error });
      throw error;
    }
  }

  /** The server sets the same mark on every new phone session, so nothing tells these apart to take it off. */
  async down(): Promise<void> {}
}
