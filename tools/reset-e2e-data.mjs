#!/usr/bin/env bun
/**
 * reset-e2e-data — put the development database back to the state the e2e suite
 * expects to start from.
 *
 * WHY: the suite creates accounts, hosts, tokens and sessions, and not every
 * spec can clean up after itself (a spec that verifies a *ban* cannot then log
 * in to delete the account). Run the suite a few times and the user list holds
 * hundreds of rows — at which point the specs that assert on searching and
 * paginating that list start failing for reasons that have nothing to do with
 * the product. Measured here: 591 users after a dozen runs, and a moving set of
 * failures that looked like flakiness.
 *
 * This deletes test-created rows only. The two seeded accounts stay, because the
 * setup project's storageState refers to them. It talks to Postgres directly on
 * purpose: the API has no bulk-delete, and it should not grow one for a test.
 *
 * A development stack is often also someone's working stack, so the reset
 * refuses to delete an account that can still reach a host it will not delete
 * (a label outside `e2e-%` / `pdmux-e2e%`, in one of the account's organizations
 * or its personal scope). It names how many, deletes nothing, and exits 1.
 *
 * Usage (repo root, with .env loaded):
 *   bun tools/reset-e2e-data.mjs [--dry-run] [--force]
 *
 *   E2E_KEEP_EMAILS=a@x,b@y  also keep these accounts (comma-separated)
 *   --dry-run                list the accounts it would delete and any refusal
 *   --force                  delete them even when they still reach a kept host,
 *                            for a stack nobody else uses
 *
 * It runs psql inside the PostgreSQL container: `pdmux-postgres-1` for the
 * infra/docker stack, `pdmux-dev-postgres-1` for `podo dev`. Set
 * E2E_POSTGRES_CONTAINER for the latter.
 */
import { spawnSync } from 'node:child_process';

/** Accounts the seeded sessions belong to — everything else is disposable. */
const SEEDED_EMAILS = ['admin@example.com', 'user@example.com'];

/** Hosts the suite creates; every other host belongs to a person. */
const E2E_HOST = `(label LIKE 'e2e-%' OR label LIKE 'pdmux-e2e%')`;

export function keepEmails(env) {
	const extra = (env.E2E_KEEP_EMAILS ?? '')
		.split(',')
		.map((email) => email.trim())
		.filter((email) => email.length > 0);
	return [...new Set([...SEEDED_EMAILS, ...extra])];
}

const quote = (value) => `'${value.replaceAll("'", "''")}'`;
const doomedUsers = (keep) => `SELECT id FROM "user" WHERE email NOT IN (${keep.map(quote).join(', ')})`;

/** Accounts in the deletion set that can still reach a host the reset keeps. */
export function inUseAccountsSql(keep) {
	return `SELECT u.email AS in_use FROM "user" u WHERE u.id IN (${doomedUsers(keep)}) AND EXISTS (
		SELECT 1 FROM hosts h WHERE h.label NOT LIKE 'e2e-%' AND h.label NOT LIKE 'pdmux-e2e%'
		AND (h."organizationId" = 'personal:' || u.id
			OR h."organizationId" IN (SELECT m."organizationId" FROM member m WHERE m."userId" = u.id))
	) ORDER BY u.email`;
}

// Children first: better-auth's tables reference `user`, and not every foreign
// key cascades. Hosts cascade to their own children, so one delete is enough
// there.
function statements(keep) {
	const users = doomedUsers(keep);
	return [
		`DELETE FROM session WHERE "userId" IN (${users})`,
		`DELETE FROM account WHERE "userId" IN (${users})`,
		`DELETE FROM member WHERE "userId" IN (${users})`,
		`DELETE FROM "twoFactor" WHERE "userId" IN (${users})`,
		`DELETE FROM passkey WHERE "userId" IN (${users})`,
		`DELETE FROM apikey WHERE "userId" IN (${users})`,
		`DELETE FROM invitation WHERE "inviterId" IN (${users})`,
		`DELETE FROM "user" WHERE id IN (${users})`,
		`DELETE FROM hosts WHERE ${E2E_HOST}`,
		`DELETE FROM audit_logs WHERE "createdAt" < now() - interval '1 hour'`,
	];
}

const rows = (output) => (output ?? '').split('\n').filter((line) => line.length > 0);

/** Runs the reset through `psql(sql)` and returns the exit code. */
export function resetE2eData({ argv, env, psql, log }) {
	const dryRun = argv.includes('--dry-run');
	const force = argv.includes('--force');
	const keep = keepEmails(env);

	const before = psql(`SELECT count(*) FROM "user"`);
	log(`${before} user(s) · keeping ${keep.join(', ')}`);

	const inUse = rows(psql(inUseAccountsSql(keep)));
	const refuse = inUse.length > 0 && !force;

	if (dryRun) {
		const doomed = rows(psql(`SELECT email AS doomed FROM "user" WHERE id IN (${doomedUsers(keep)}) ORDER BY email`));
		log(`would delete ${doomed.length} account(s):`);
		for (const email of doomed) log(`  ${email}`);
	}
	if (inUse.length > 0) {
		const lead = refuse ? (dryRun ? 'would refuse:' : 'refusing:') : 'forced:';
		log(
			`${lead} ${inUse.length} account(s) to delete still reach a host this reset keeps (${inUse.join(', ')}).` +
				(refuse
					? ' Keep them with E2E_KEEP_EMAILS=<email,...>, or pass --force to delete them anyway. Nothing was deleted.'
					: ''),
		);
	}
	if (dryRun) {
		for (const sql of statements(keep)) log(`  would run: ${sql.slice(0, 100)}…`);
		return refuse ? 1 : 0;
	}
	if (refuse) return 1;

	for (const sql of statements(keep)) psql(sql);

	const after = psql(`SELECT count(*) FROM "user"`);
	const hosts = psql(`SELECT count(*) FROM hosts`);
	log(`done — users ${before} → ${after}, hosts ${hosts}`);
	return 0;
}

function dockerPsql(env) {
	const PG = {
		user: env.POSTGRES_USER ?? 'pdmux',
		password: env.POSTGRES_PASSWORD ?? 'pdmux',
		db: env.POSTGRES_DB ?? 'pdmux',
		container: env.E2E_POSTGRES_CONTAINER ?? 'pdmux-postgres-1',
	};
	return (sql) => {
		const result = spawnSync(
			'docker',
			['exec', '-e', `PGPASSWORD=${PG.password}`, PG.container, 'psql', '-U', PG.user, '-d', PG.db, '-tAc', sql],
			{ encoding: 'utf8' },
		);
		if (result.status !== 0) {
			// A missing table is fine: modules are optional and this script must not
			// depend on which ones happen to be installed.
			const stderr = result.stderr ?? '';
			if (/does not exist/i.test(stderr)) return null;
			throw new Error(`psql failed: ${stderr.trim() || result.stdout}`);
		}
		return (result.stdout ?? '').trim();
	};
}

if (import.meta.main) {
	process.exit(
		resetE2eData({ argv: process.argv.slice(2), env: process.env, psql: dockerPsql(process.env), log: console.log }),
	);
}
