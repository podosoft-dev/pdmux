import { expect, it } from "bun:test";
import { inUseAccountsSql, keepEmails, resetE2eData } from "./reset-e2e-data.mjs";

/** A psql stand-in: answers counts and the in-use query, records everything it ran. */
function fakePsql(inUse) {
  const ran = [];
  return {
    ran,
    deletes: () => ran.filter((sql) => sql.startsWith("DELETE")),
    psql(sql) {
      ran.push(sql);
      if (sql.startsWith("SELECT count(*)")) return "5";
      if (sql.includes("AS in_use")) return inUse.join("\n");
      if (sql.includes("AS doomed")) return ["lab@example.com", "e2e-1@example.com"].join("\n");
      return "";
    },
  };
}

function run(argv, { env = {}, inUse = [] } = {}) {
  const db = fakePsql(inUse);
  const lines = [];
  const code = resetE2eData({ argv, env, psql: db.psql, log: (line) => lines.push(line) });
  return { code, db, output: lines.join("\n") };
}

it("[TC-PDE2E-RESET-001] adds E2E_KEEP_EMAILS to the keep list", () => {
  expect(keepEmails({ E2E_KEEP_EMAILS: " lab@example.com, ,o'brien@example.com " })).toEqual([
    "admin@example.com",
    "user@example.com",
    "lab@example.com",
    "o'brien@example.com",
  ]);
  const { code, db } = run([], { env: { E2E_KEEP_EMAILS: "lab@example.com" } });
  expect(code).toBe(0);
  expect(db.deletes().length).toBeGreaterThan(0);
  for (const sql of db.deletes().filter((sql) => sql.includes('"user"'))) {
    expect(sql).toContain("'lab@example.com'");
  }
});

it("[TC-PDE2E-RESET-002] refuses and deletes nothing when an account still reaches a kept host", () => {
  const { code, db, output } = run([], { inUse: ["lab@example.com"] });
  expect(code).not.toBe(0);
  expect(db.deletes()).toEqual([]);
  expect(output).toContain("1 account");
  expect(output).toContain("E2E_KEEP_EMAILS");
  expect(output).toContain("--force");
});

it("[TC-PDE2E-RESET-003] --force deletes even accounts that reach a kept host", () => {
  const { code, db } = run(["--force"], { inUse: ["lab@example.com"] });
  expect(code).toBe(0);
  expect(db.deletes().some((sql) => sql.startsWith('DELETE FROM "user"'))).toBe(true);
});

it("[TC-PDE2E-RESET-004] --dry-run lists the accounts and the refusal without deleting", () => {
  const { code, db, output } = run(["--dry-run"], { inUse: ["lab@example.com"] });
  expect(code).not.toBe(0);
  expect(db.deletes()).toEqual([]);
  expect(output).toContain("e2e-1@example.com");
  expect(output).toContain("would refuse");
});

it("[TC-PDE2E-RESET-005] looks for kept hosts in the account's organizations and personal scope", () => {
  const sql = inUseAccountsSql(["admin@example.com"]);
  expect(sql).toContain("member");
  expect(sql).toContain("'personal:' || u.id");
  expect(sql).toContain("NOT LIKE 'e2e-%'");
  expect(sql).toContain("NOT LIKE 'pdmux-e2e%'");
});
