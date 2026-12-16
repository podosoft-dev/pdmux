import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { AppException } from "@podosoft/podokit-contracts";
import {
  assertOrganizationsEnabled,
  authorizeMemberAddition,
  organizationRoleNames,
  organizationRolesAllow,
  readOrganizationRoles,
} from "./org-members";

let sql: SQL;

beforeEach(async () => {
  sql = new SQL(":memory:", { adapter: "sqlite" });
  await sql`CREATE TABLE "member" ("id" text, "organizationId" text, "userId" text, "role" text)`;
  for (const [user, role] of [
    ["owner", "owner"],
    ["admin", "admin"],
    ["manager", "manager"],
    ["member", "member"],
    ["both", "member, manager"],
    ["unknown", "retired"],
    ["none", null],
  ] as const) {
    await sql`INSERT INTO "member" VALUES (${`m-${user}`}, 'org-1', ${user}, ${role})`;
  }
});

afterEach(async () => {
  await sql.close();
});

async function outcome(caller: string, role: string, organizationId = "org-1"): Promise<string> {
  try {
    return await authorizeMemberAddition(sql, caller, organizationId, role);
  } catch (error) {
    if (!(error instanceof AppException)) throw error;
    return `${error.statusCode} ${error.code}`;
  }
}

describe("adding an organization member", () => {
  test("answers someone outside the organization as if it did not exist", async () => {
    expect(await outcome("stranger", "owner")).toBe("404 ORGANIZATION_NOT_FOUND");
    expect(await outcome("stranger", "owner", "missing")).toBe("404 ORGANIZATION_NOT_FOUND");
    expect(await outcome("owner", "member", "org-2")).toBe("404 ORGANIZATION_NOT_FOUND");
    expect(await outcome("stranger", "superuser")).toBe("404 ORGANIZATION_NOT_FOUND");
  });

  test("needs a role that may create members", async () => {
    for (const caller of ["member", "unknown", "none"]) {
      expect(await outcome(caller, "member")).toBe("403 ORGANIZATION_FORBIDDEN");
    }
    for (const caller of ["owner", "admin", "manager", "both"]) {
      expect(await outcome(caller, "member")).toBe("member");
    }
  });

  test("lets only an owner make another owner, also inside a role list", async () => {
    for (const role of ["owner", "member,owner", " owner , member", "owner,"]) {
      expect(await outcome("admin", role)).toBe("403 ORGANIZATION_FORBIDDEN");
      expect(await outcome("manager", role)).toBe("403 ORGANIZATION_FORBIDDEN");
    }
    expect(await outcome("owner", "owner")).toBe("owner");
    expect(await outcome("owner", " member , owner ")).toBe("member,owner");
  });

  test("refuses roles the organization does not have", async () => {
    for (const role of ["superuser", "member,superuser", "", " , ", "Owner", "constructor", "__proto__"]) {
      expect(await outcome("owner", role)).toBe("400 ORGANIZATION_ROLE_INVALID");
    }
  });

  test("is off with organizations", () => {
    expect(() => assertOrganizationsEnabled({ organization: true })).not.toThrow();
    expect(() => assertOrganizationsEnabled({ organization: false })).toThrow("disabled");
  });
});

describe("organization roles", () => {
  test("reads the roles of a member and null for everyone else", async () => {
    expect(await readOrganizationRoles(sql, "both", "org-1")).toEqual(["member", "manager"]);
    expect(await readOrganizationRoles(sql, "none", "org-1")).toEqual([]);
    expect(await readOrganizationRoles(sql, "stranger", "org-1")).toBeNull();
  });

  test("allows a permission when one role has all of it", () => {
    expect(organizationRolesAllow(["member", "manager"], { member: ["create", "delete"] })).toBe(true);
    expect(organizationRolesAllow(["manager"], { organization: ["delete"] })).toBe(false);
    expect(organizationRolesAllow(["manager"], { member: ["create"], organization: ["delete"] })).toBe(false);
    expect(organizationRolesAllow([], { member: ["create"] })).toBe(false);
    expect(organizationRoleNames(null)).toEqual([]);
  });
});
