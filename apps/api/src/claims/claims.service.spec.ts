import { afterEach, describe, expect, it } from "bun:test";
import { claimOverlap } from "@pdmux/core";
import { getMetadataArgsStorage, type QueryRunner } from "typeorm";

import { AppException } from "../common/app-exception";
import { NOTICE_COPY } from "../notifications/notice-copy";
import { Host } from "../hosts/host.entity";
import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import { AddWorkClaims1792750000000 } from "../migrations/1792750000000-AddWorkClaims";
import { AddClaimLeases1792850000000 } from "../migrations/1792850000000-AddClaimLeases";
import { WidenClaimIssue1792880000000 } from "../migrations/1792880000000-WidenClaimIssue";
import { AddClaimLifetime1797400800000 } from "../migrations/1797400800000-AddClaimLifetime";
import { claimOverlapKey } from "./claim-notices";
import { HEARTBEAT_SESSIONS_MAX } from "../automation/off-life";
import { CLAIMS_PER_ORGANIZATION, type ClaimCompare, type ClaimSessionRef } from "./claims.service";
import {
  claimsHarness,
  HOST_A,
  HOST_B,
  HOST_X,
  NATIVE_1,
  NATIVE_2,
  native,
  ORG,
  OTHER_ORG,
  tmux,
  type ClaimsHarness,
} from "./testing/claims-harness";
import { WorkClaim } from "./work-claim.entity";

const open: ClaimsHarness[] = [];

afterEach(async () => {
  for (const harness of open.splice(0)) await harness.close();
});

async function harness(options: Parameters<typeof claimsHarness>[0] = {}): Promise<ClaimsHarness> {
  const made = await claimsHarness(options);
  open.push(made);
  return made;
}

const A3: ClaimSessionRef = { hostId: HOST_A, backend: "tmux", sessionKey: "$3" };
const B5: ClaimSessionRef = { hostId: HOST_B, backend: "tmux", sessionKey: "$5" };
const AN: ClaimSessionRef = { hostId: HOST_A, backend: "native", sessionKey: NATIVE_1 };

async function refusal(promise: Promise<unknown>): Promise<{ code: string; status: number; message: string }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppException) return { code: error.code, status: error.statusCode, message: error.message };
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("[TC-PDCOORD-007] the migration builds the table the entity declares", () => {
  it("[TC-PDCOORD-007] creates every declared index and both checks, and drops the table on the way down", async () => {
    const queries: string[] = [];
    const runner = { query: (sql: string): Promise<unknown[]> => (queries.push(sql), Promise.resolve([])) } as unknown as QueryRunner;
    await new AddWorkClaims1792750000000().up(runner);
    await new AddClaimLeases1792850000000().up(runner);
    const sql = queries.join("\n");
    const created = [...sql.matchAll(/CREATE (?:UNIQUE )?INDEX "([^"]+)"/g)].map((match) => match[1] ?? "").sort();
    const declared = getMetadataArgsStorage().indices.filter((index) => index.target === WorkClaim).map((index) => index.name ?? "").sort();
    expect(created).toEqual(declared);
    const checks = getMetadataArgsStorage().checks.filter((check) => check.target === WorkClaim).map((check) => check.name).sort();
    expect(checks).toEqual(["CHK_work_claims_owner", "CHK_work_claims_stage"]);
    for (const name of checks) expect(sql).toContain(`CONSTRAINT "${name}" CHECK`);
    expect(sql).toMatch(/CONSTRAINT "FK_work_claims_host" FOREIGN KEY \("hostId"\) REFERENCES "hosts"\("id"\) ON DELETE CASCADE/);
    // Names only: no column for a description, a note or a file's content.
    const columns = [...sql.matchAll(/^\s+"(\w+)" /gm)].map((match) => match[1]);
    expect(columns).toEqual(["id", "organizationId", "hostId", "backend", "sessionKey", "runId", "ownerName", "repo", "repoKey", "issue", "branch", "paths", "stage", "revision", "createdAt", "updatedAt", "expiresAt"]);
    expect(sql).toContain('ADD COLUMN "leaseSlotId" uuid');
    // What the later migrations add is the rest of the entity's columns.
    await new AddClaimLifetime1797400800000().up(runner);
    const added = [...queries.join("\n").matchAll(/ADD COLUMN "(\w+)"/g)].map((match) => match[1] ?? "");
    const entity = getMetadataArgsStorage().columns.filter((column) => column.target === WorkClaim).map((column) => column.propertyName);
    expect([...columns, ...added].sort()).toEqual([...entity].sort());
    await new AddWorkClaims1792750000000().down(runner);
    expect(queries.at(-1)).toBe('DROP TABLE "work_claims"');
  });

  it("[TC-PDCOORD-054] adds the lease a run's claim goes with, removed with its row, and takes it away again", async () => {
    const queries: string[] = [];
    const runner = { query: (sql: string): Promise<unknown[]> => (queries.push(sql), Promise.resolve([])) } as unknown as QueryRunner;
    await new AddClaimLeases1792850000000().up(runner);
    expect(queries).toEqual([
      'ALTER TABLE "work_claims" ADD COLUMN "leaseSlotId" uuid',
      'ALTER TABLE "work_claims" ADD CONSTRAINT "FK_work_claims_lease_slot" FOREIGN KEY ("leaseSlotId") REFERENCES "automation_slots"("id") ON DELETE CASCADE',
      'CREATE INDEX "IDX_work_claims_lease_slot" ON "work_claims" ("leaseSlotId")',
    ]);
    // The entity declares the same rule, so a database built from it (SQLite here) holds it too.
    const relation = getMetadataArgsStorage().relations.find((entry) => entry.target === WorkClaim && entry.propertyName === "leaseSlot");
    expect(relation?.options).toMatchObject({ onDelete: "CASCADE", nullable: true });
    queries.length = 0;
    await new AddClaimLeases1792850000000().down(runner);
    expect(queries).toEqual([
      'DROP INDEX "IDX_work_claims_lease_slot"',
      'ALTER TABLE "work_claims" DROP CONSTRAINT "FK_work_claims_lease_slot"',
      'ALTER TABLE "work_claims" DROP COLUMN "leaseSlotId"',
    ]);
  });
});

describe("[TC-PDCOORD-165] a claim's own lifetime has a column", () => {
  it("[TC-PDCOORD-165] adds it empty, which is the default lifetime, and takes it away again", async () => {
    const queries: string[] = [];
    const runner = { query: (sql: string): Promise<unknown[]> => (queries.push(sql), Promise.resolve([])) } as unknown as QueryRunner;
    await new AddClaimLifetime1797400800000().up(runner);
    await new AddClaimLifetime1797400800000().down(runner);
    expect(queries).toEqual(['ALTER TABLE "work_claims" ADD COLUMN "ttlSec" integer', 'ALTER TABLE "work_claims" DROP COLUMN "ttlSec"']);
    const column = getMetadataArgsStorage().columns.find((entry) => entry.target === WorkClaim && entry.propertyName === "ttlSec");
    expect(column?.options).toMatchObject({ type: "int", nullable: true });
  });
});

describe("[TC-PDFLOW-343] a claim's issue column holds 200 characters", () => {
  it("[TC-PDFLOW-343] widens the column the entity declares, and cuts a longer key on the way down", async () => {
    const queries: string[] = [];
    const runner = { query: (sql: string): Promise<unknown[]> => (queries.push(sql), Promise.resolve([])) } as unknown as QueryRunner;
    await new WidenClaimIssue1792880000000().up(runner);
    expect(queries).toEqual(['ALTER TABLE "work_claims" ALTER COLUMN "issue" TYPE varchar(200)']);
    const column = getMetadataArgsStorage().columns.find((entry) => entry.target === WorkClaim && entry.propertyName === "issue");
    expect(column?.options.length).toBe(200);
    queries.length = 0;
    await new WidenClaimIssue1792880000000().down(runner);
    expect(queries).toEqual([
      'UPDATE "work_claims" SET "issue" = left("issue", 64) WHERE char_length("issue") > 64',
      'ALTER TABLE "work_claims" ALTER COLUMN "issue" TYPE varchar(64)',
    ]);
  });

  it("[TC-PDFLOW-343] stores the longest GitHub key whole", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3")]);
    const key = `${"o".repeat(39)}/${"r".repeat(100)}#1234567`;
    await h.service.set(ORG, A3, { repo: "org/app", stage: "plan", issue: key });
    expect((await h.rows()).map((row) => row.issue)).toEqual([key]);
  });
});

describe("[TC-PDCOORD-008] one claim per session and repository", () => {
  it("[TC-PDCOORD-008] creates, then updates the same claim; only a change of content raises the revision", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3", "api-work")]);
    const first = await h.service.set(ORG, A3, { repo: " Org/App ", issue: "PD-1", paths: ["src/**"], stage: "plan" });
    expect(first).toMatchObject({ created: true, changed: true, overlaps: [] });
    expect(first.claim).toMatchObject({ repo: "Org/App", issue: "PD-1", branch: null, paths: ["src/**"], stage: "plan", revision: 1, owner: { hostId: HOST_A, hostLabel: "build-01", backend: "tmux", tmuxId: "$3", sessionId: null, runId: null, name: "api-work" } });
    expect(first.claim.expiresAt).toBe(new Date(h.clock.now + 86_400_000).toISOString());

    h.clock.now += 60_000;
    // The repository is compared without letter case: the same claim.
    const refresh = await h.service.set(ORG, A3, { repo: "org/app", issue: "PD-1", paths: ["src/**"], stage: "plan", ttlSec: 3600 });
    expect(refresh).toMatchObject({ created: false, changed: false });
    expect(refresh.claim.revision).toBe(1);
    expect(refresh.claim.expiresAt).toBe(new Date(h.clock.now + 3_600_000).toISOString());

    const moved = await h.service.set(ORG, A3, { repo: "org/app", issue: "PD-1", paths: ["src/**"], stage: "implement" });
    expect(moved).toMatchObject({ created: false, changed: true });
    expect(moved.claim.revision).toBe(2);
    expect(await h.rows()).toHaveLength(1);
    expect(h.published).toEqual([ORG, ORG, ORG]);
  });

  it("[TC-PDCOORD-008] gives another repository, or another session, a claim of its own", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3"), native(NATIVE_1)]);
    await h.service.set(ORG, A3, { repo: "org/app", stage: "plan" });
    await h.service.set(ORG, A3, { repo: "org/lib", stage: "plan" });
    await h.service.set(ORG, AN, { repo: "org/app", stage: "plan" });
    expect((await h.rows()).map((row) => `${row.backend}/${row.sessionKey}/${row.repoKey}`).sort()).toEqual([
      `native/${NATIVE_1}/org/app`,
      "tmux/$3/org/app",
      "tmux/$3/org/lib",
    ]);
  });
});

describe("[TC-PDCOORD-086] a claim's issue and branch refuse what a repository and a path refuse", () => {
  it("[TC-PDCOORD-086] refuses an escape sequence, a right-to-left override and a NUL in either, stores nothing, and keeps a plain one", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3")]);
    const set = (input: Record<string, unknown>) => refusal(h.service.set(ORG, A3, { repo: "org/app", stage: "plan", ...input } as never));
    for (const bad of ["PD-7\u001b]0;owned\u0007", "PD-\u202e7-DP", "PD\u00007", "PD-\u20667"]) {
      expect(await set({ issue: bad })).toMatchObject({ code: "CLAIM_ISSUE_INVALID", status: 400, message: "The issue key has a control or invisible character, a broken character, or more than 8 combining marks in a row." });
      expect(await set({ branch: `fix/${bad}` })).toMatchObject({ code: "CLAIM_BRANCH_INVALID", status: 400 });
    }
    expect(await h.rows()).toEqual([]);
    const plain = await h.service.set(ORG, A3, { repo: "org/app", stage: "plan", issue: "org/app#7 \u{1f600}", branch: "fix/\u00e9t\u00e9" });
    expect(plain.claim).toMatchObject({ issue: "org/app#7 \u{1f600}", branch: "fix/\u00e9t\u00e9" });
  });
});

describe("[TC-PDCOORD-096] a claim refuses half of a character in every field, as it refuses a control character", () => {
  it("[TC-PDCOORD-096] answers 400 for a lone surrogate in the repository, the issue, the branch or a pattern, and stores nothing", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3")]);
    const set = (input: Record<string, unknown>) => refusal(h.service.set(ORG, A3, { repo: "org/app", stage: "plan", ...input } as never));
    // Half of an emoji, at the start and at the end of a pair; and a tag character, which no screen shows.
    for (const half of ["\ud83d", "\ude00", "\u{E0041}"]) {
      expect(await set({ repo: `org/a${half}pp` })).toMatchObject({ code: "CLAIM_REPO_INVALID", status: 400 });
      expect(await set({ issue: `PD-7${half}` })).toMatchObject({ code: "CLAIM_ISSUE_INVALID", status: 400 });
      expect(await set({ branch: `fix/${half}x` })).toMatchObject({ code: "CLAIM_BRANCH_INVALID", status: 400 });
      expect(await set({ paths: [`src/${half}x`] })).toMatchObject({ code: "CLAIM_PATH_INVALID", status: 400 });
    }
    expect(await h.rows()).toEqual([]);
  });
});

describe("[TC-PDCOORD-009] a claim stores names only, within the limits", () => {
  it("[TC-PDCOORD-009] refuses a bad repository, pattern, issue, branch or lifetime with the rule it broke", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3")]);
    const set = (input: Record<string, unknown>) => refusal(h.service.set(ORG, A3, { repo: "org/app", stage: "plan", ...input } as never));
    expect(await set({ repo: "https://bot:ghp_secret@github.com/org/app" })).toMatchObject({ code: "CLAIM_REPO_INVALID", status: 400 });
    expect(await set({ repo: "x".repeat(201) })).toMatchObject({ code: "CLAIM_REPO_INVALID", status: 400 });
    expect(await set({ paths: ["src/../etc"] })).toMatchObject({ code: "CLAIM_PATH_INVALID", status: 400, message: expect.stringContaining("(pattern 1)") });
    expect(await set({ paths: Array.from({ length: 51 }, (_, i) => `f${i}`) })).toMatchObject({ code: "CLAIM_PATHS_TOO_MANY" });
    expect(await set({ issue: "x".repeat(201) })).toMatchObject({ code: "CLAIM_ISSUE_INVALID" });
    expect(await set({ branch: "x".repeat(201) })).toMatchObject({ code: "CLAIM_BRANCH_INVALID" });
    expect(await set({ ttlSec: 604_801 })).toMatchObject({ code: "CLAIM_TTL_INVALID" });
    expect(await set({ ttlSec: 59 })).toMatchObject({ code: "CLAIM_TTL_INVALID" });
    expect(await h.rows()).toEqual([]);
    // Seven days is allowed.
    expect((await h.service.set(ORG, A3, { repo: "org/app", stage: "plan", ttlSec: 604_800 })).created).toBe(true);
  });
});

describe("[TC-PDCOORD-010] a claim names a running session", () => {
  it("[TC-PDCOORD-010] refuses a session the host did not report, and takes the name from the report", async () => {
    const h = await harness();
    expect(await refusal(h.service.set(ORG, A3, { repo: "org/app", stage: "plan" }))).toMatchObject({ code: "CLAIM_SESSION_NOT_FOUND", status: 404 });
    await h.report(HOST_A, [tmux("$4"), native(NATIVE_2)]);
    expect(await refusal(h.service.set(ORG, A3, { repo: "org/app", stage: "plan" }))).toMatchObject({ code: "CLAIM_SESSION_NOT_FOUND" });
    // A native id is not a tmux id, and the other way round.
    expect(await refusal(h.service.set(ORG, { hostId: HOST_A, backend: "tmux", sessionKey: NATIVE_2 }, { repo: "org/app", stage: "plan" }))).toMatchObject({ code: "CLAIM_SESSION_NOT_FOUND" });
    await h.report(HOST_A, [tmux("$3", "docs")]);
    expect((await h.service.set(ORG, A3, { repo: "org/app", stage: "plan" })).claim.owner.name).toBe("docs");
  });
});

describe("[TC-PDCOORD-011] claims never leave their organization", () => {
  it("[TC-PDCOORD-011] answers another organization's host and claim with the same 404 as a missing one", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3")]);
    await h.report(HOST_X, [tmux("$3")]);
    const mine = await h.service.set(ORG, A3, { repo: "org/app", paths: ["src/**"], stage: "plan" });
    const X3: ClaimSessionRef = { hostId: HOST_X, backend: "tmux", sessionKey: "$3" };

    // A host of the other organization, named from this one.
    expect(await refusal(h.service.set(ORG, X3, { repo: "org/app", stage: "plan" }))).toEqual({ code: "HOST_NOT_FOUND", status: 404, message: "Host not found" });
    expect(await refusal(h.service.check(ORG, { repo: "org/app", asking: X3 }))).toMatchObject({ code: "HOST_NOT_FOUND", status: 404 });
    expect(await refusal(h.service.releaseOwn(ORG, X3, "org/app"))).toMatchObject({ code: "HOST_NOT_FOUND", status: 404 });
    // This organization's claim, from the other one: not found, exactly like an id that never existed.
    const foreign = await refusal(h.service.release(OTHER_ORG, mine.claim.id, { force: true }));
    const missing = await refusal(h.service.release(OTHER_ORG, "99999999-9999-4999-8999-999999999999", { force: true }));
    expect(foreign).toEqual(missing);
    expect(foreign).toMatchObject({ code: "CLAIM_NOT_FOUND", status: 404 });

    // The other organization's own claim on the same repository and paths: no overlap either way.
    const theirs = await h.service.set(OTHER_ORG, X3, { repo: "org/app", paths: ["src/**"], stage: "plan" });
    expect(theirs.overlaps).toEqual([]);
    expect(await h.service.check(ORG, { repo: "org/app", paths: ["src/a.ts"] })).toHaveLength(1);
    expect((await h.service.list(ORG)).map((claim) => claim.id)).toEqual([mine.claim.id]);
    expect((await h.service.list(OTHER_ORG)).map((claim) => claim.id)).toEqual([theirs.claim.id]);
    expect(h.notices).toEqual([]);
  });
});

describe("[TC-PDCOORD-012] only the claim's own session releases it, unless forced", () => {
  it("[TC-PDCOORD-012] refuses a release by another session, and releases by its own or by force", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3")]);
    await h.report(HOST_B, [tmux("$5")]);
    const a = await h.service.set(ORG, A3, { repo: "org/app", stage: "plan" });
    const b = await h.service.set(ORG, B5, { repo: "org/app", stage: "plan" });

    expect(await refusal(h.service.release(ORG, a.claim.id, { owner: B5 }))).toMatchObject({ code: "CLAIM_OWNER_MISMATCH", status: 403 });
    expect((await h.rows()).length).toBe(2);
    expect((await h.service.release(ORG, a.claim.id, { owner: A3 })).id).toBe(a.claim.id);
    expect((await h.service.release(ORG, b.claim.id, { force: true })).id).toBe(b.claim.id);
    expect(await h.rows()).toEqual([]);
  });

  it("[TC-PDCOORD-012] releases the session's own claim by repository, and nobody else's", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3")]);
    await h.report(HOST_B, [tmux("$5")]);
    await h.service.set(ORG, A3, { repo: "Org/App", stage: "plan" });
    await h.service.set(ORG, B5, { repo: "org/app", stage: "plan" });
    expect((await h.service.releaseOwn(ORG, A3, "ORG/APP")).owner.tmuxId).toBe("$3");
    expect(await refusal(h.service.releaseOwn(ORG, A3, "org/app"))).toMatchObject({ code: "CLAIM_NOT_FOUND", status: 404 });
    expect((await h.rows()).map((row) => row.sessionKey)).toEqual(["$5"]);
  });
});

describe("[TC-PDCOORD-013] overlaps are listed from both sides", () => {
  it("[TC-PDCOORD-013] answers a set with the claims it overlaps, and lists each claim with the other's patterns", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3", "api")]);
    await h.report(HOST_B, [tmux("$5", "docs")]);
    const a = await h.service.set(ORG, A3, { repo: "org/app", issue: "PD-1", paths: ["src/api/**", "docs/*.md"], stage: "implement" });
    const b = await h.service.set(ORG, B5, { repo: "ORG/app", issue: "PD-2", paths: ["src/*/server.ts"], stage: "review" });
    expect(b.overlaps).toEqual([
      expect.objectContaining({ claimId: a.claim.id, issue: "PD-1", stage: "implement", pairs: [{ mine: "src/*/server.ts", theirs: "src/api/**" }], truncated: false, owner: expect.objectContaining({ name: "api", hostLabel: "build-01" }) }),
    ]);
    const listed = new Map((await h.service.list(ORG)).map((claim) => [claim.id, claim]));
    expect(listed.get(a.claim.id)?.overlaps.map((overlap) => [overlap.claimId, overlap.pairs])).toEqual([[b.claim.id, [{ mine: "src/api/**", theirs: "src/*/server.ts" }]]]);
    expect(listed.get(b.claim.id)?.overlaps.map((overlap) => [overlap.claimId, overlap.pairs])).toEqual([[a.claim.id, [{ mine: "src/*/server.ts", theirs: "src/api/**" }]]]);

    // A check writes nothing, and leaves the asker's own claim out.
    expect((await h.service.check(ORG, { repo: "org/app", paths: ["docs/intro.md"] })).map((overlap) => overlap.claimId)).toEqual([a.claim.id]);
    expect(await h.service.check(ORG, { repo: "org/app", paths: ["docs/intro.md"], asking: A3 })).toEqual([]);
    expect(await h.service.check(ORG, { repo: "org/other", paths: [] })).toEqual([]);
    expect(await h.rows()).toHaveLength(2);
  });

  it("[TC-PDCOORD-013] treats an empty list of paths as the whole repository", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3")]);
    await h.report(HOST_B, [tmux("$5")]);
    await h.service.set(ORG, A3, { repo: "org/app", paths: [], stage: "plan" });
    const b = await h.service.set(ORG, B5, { repo: "org/app", paths: ["README.md"], stage: "plan" });
    expect(b.overlaps[0]?.pairs).toEqual([{ mine: "README.md", theirs: "**" }]);
  });
});

describe("[TC-PDCOORD-014] a claim ends with its lifetime", () => {
  it("[TC-PDCOORD-014] stops listing an expired claim, sweeps it, and starts a fresh one when it is set again", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3")]);
    await h.report(HOST_B, [tmux("$5")]);
    const old = await h.service.set(ORG, A3, { repo: "org/app", stage: "implement", ttlSec: 60 });
    await h.service.set(ORG, B5, { repo: "org/app", stage: "plan", ttlSec: 3600 });
    h.clock.now += 60_000;
    expect((await h.service.list(ORG)).map((claim) => claim.owner.tmuxId)).toEqual(["$5"]);
    expect(await h.service.check(ORG, { repo: "org/app" })).toHaveLength(1);

    // Set again before the sweep: a new claim, not the old one refreshed.
    const again = await h.service.set(ORG, A3, { repo: "org/app", stage: "implement", ttlSec: 60 });
    expect(again).toMatchObject({ created: true, changed: true });
    expect(again.claim.id).not.toBe(old.claim.id);

    h.clock.now += 60_000;
    h.published.length = 0;
    expect(await h.service.sweep()).toBe(1);
    expect((await h.rows()).map((row) => row.sessionKey)).toEqual(["$5"]);
    expect(h.published).toEqual([ORG]);
    expect(await h.service.sweep()).toBe(0);
  });
});

describe("[TC-PDCOORD-015] a tmux claim ends with its session", () => {
  it("[TC-PDCOORD-015] ends when a heartbeat no longer lists the session, and only then", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3"), tmux("$4")]);
    await h.service.set(ORG, A3, { repo: "org/app", stage: "plan" });
    await h.service.set(ORG, { ...A3, sessionKey: "$4" }, { repo: "org/app", stage: "plan" });
    // The same list again (also what a stalled tmux sends): nothing ends.
    await h.service.noteHeartbeat(HOST_A, [tmux("$3"), tmux("$4")]);
    expect(await h.rows()).toHaveLength(2);
    h.published.length = 0;
    await h.service.noteHeartbeat(HOST_A, [tmux("$4")]);
    expect((await h.rows()).map((row) => row.sessionKey)).toEqual(["$4"]);
    expect(h.published).toEqual([ORG]);
    // Another host's beat ends nothing here.
    await h.service.noteHeartbeat(HOST_B, []);
    expect(await h.rows()).toHaveLength(1);
  });
});

describe("[TC-PDCOORD-016] a native claim ends only on a beat that proves the engine answered", () => {
  it("[TC-PDCOORD-016] keeps it through a beat without native sessions, and ends it on one that lists others", async () => {
    const h = await harness();
    await h.report(HOST_A, [native(NATIVE_1), tmux("$3")]);
    await h.service.set(ORG, AN, { repo: "org/app", stage: "plan" });
    // The engine did not answer: the agent left every native session out, with nothing to say so.
    await h.service.noteHeartbeat(HOST_A, [tmux("$3")]);
    expect(await h.rows()).toHaveLength(1);
    await h.service.noteHeartbeat(HOST_A, []);
    expect(await h.rows()).toHaveLength(1);
    // The engine answered, without this session: it ended.
    await h.service.noteHeartbeat(HOST_A, [native(NATIVE_2), tmux("$3")]);
    expect(await h.rows()).toEqual([]);
  });
});

describe("[TC-PDCOORD-017] a cut list ends nothing, and a rename is followed", () => {
  it("[TC-PDCOORD-017] ends nothing on a heartbeat at the protocol's cap", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3")]);
    await h.service.set(ORG, A3, { repo: "org/app", stage: "plan" });
    const full = Array.from({ length: HEARTBEAT_SESSIONS_MAX }, (_, i) => tmux(`$${100 + i}`));
    await h.service.noteHeartbeat(HOST_A, full);
    expect(await h.rows()).toHaveLength(1);
    await h.service.noteHeartbeat(HOST_A, full.slice(1));
    expect(await h.rows()).toEqual([]);
  });

  it("[TC-PDCOORD-017] shows a renamed session's new name, without counting it as the owner setting the claim", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3", "old-name")]);
    const set = await h.service.set(ORG, A3, { repo: "org/app", stage: "plan" });
    await h.service.noteHeartbeat(HOST_A, [tmux("$3", "new-name")]);
    const [row] = await h.service.list(ORG);
    expect(row?.owner.name).toBe("new-name");
    expect(row?.revision).toBe(1);
    expect(row?.updatedAt).toBe(set.claim.updatedAt);
  });
});

describe("[TC-PDCOORD-098] a session's name reaches other screens without what hides or misleads", () => {
  it("[TC-PDCOORD-098] keeps and shows the name without an escape sequence, a direction override or tag characters, after a rename too", async () => {
    const h = await harness();
    // A tmux session's name is the session's own choice; tag characters spell words no screen shows.
    const named = "api\u001b]0;x\u0007\u202e-\u{E0049}\u{E0047}\u{E004E} \u2764\ufe0f";
    await h.report(HOST_A, [tmux("$3", named)]);
    await h.report(HOST_B, [tmux("$5", "docs")]);
    const a = await h.service.set(ORG, A3, { repo: "org/app", issue: "PD-1", paths: ["src/**"], stage: "implement" });
    expect(a.claim.owner.name).toBe("api]0;x- \u2764\ufe0f");
    expect((await h.rows()).map((row) => row.ownerName)).toEqual(["api]0;x- \u2764\ufe0f"]);
    await h.service.set(ORG, B5, { repo: "org/app", issue: "PD-2", paths: ["src/a.ts"], stage: "plan" });
    const [notice] = h.notices;
    expect(notice?.message).toContain("api]0;x- \u2764\ufe0f on build-01 (PD-1)");
    expect(notice?.localized.ko.message).toContain("api]0;x- \u2764\ufe0f");
    await h.service.noteHeartbeat(HOST_A, [tmux("$3", "\u2066renamed\u2069\u00ad")]);
    expect((await h.service.list(ORG)).find((claim) => claim.id === a.claim.id)?.owner.name).toBe("renamed");
  });
});

describe("[TC-PDCOORD-018] a claim ends with its host, or when the host leaves the organization", () => {
  it("[TC-PDCOORD-018] goes with a removed host's row, and ends in the old organization when the host moves", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3")]);
    await h.report(HOST_B, [tmux("$5")]);
    await h.service.set(ORG, A3, { repo: "org/app", stage: "plan" });
    await h.service.set(ORG, B5, { repo: "org/app", stage: "plan" });
    await h.db.getRepository(Host).delete({ id: HOST_A });
    expect((await h.rows()).map((row) => row.hostId)).toEqual([HOST_B]);

    await h.db.getRepository(Host).update({ id: HOST_B }, { organizationId: OTHER_ORG });
    h.published.length = 0;
    await h.service.hostLeft(HOST_B, ORG);
    expect(await h.rows()).toEqual([]);
    expect(h.published).toEqual([ORG]);
  });
});

describe("[TC-PDCOORD-019] an organization holds a bounded number of claims", () => {
  it("[TC-PDCOORD-019] refuses a new claim past the bound, and still refreshes one it has", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3")]);
    const first = await h.service.set(ORG, A3, { repo: "org/app", stage: "plan" });
    const filler = Array.from({ length: CLAIMS_PER_ORGANIZATION - 1 }, (_, i) => ({
      organizationId: ORG, hostId: null, backend: null, sessionKey: null, runId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      ownerName: `run-${i}`, repo: `org/r${i}`, repoKey: `org/r${i}`, paths: [], stage: "plan" as const, expiresAt: new Date(h.clock.now + 3_600_000),
    }));
    await h.db.getRepository(WorkClaim).insert(filler);
    expect(await refusal(h.service.set(ORG, A3, { repo: "org/new", stage: "plan" }))).toMatchObject({ code: "CLAIM_LIMIT_REACHED", status: 409 });
    expect((await h.service.set(ORG, A3, { repo: "org/app", stage: "review" })).claim.id).toBe(first.claim.id);
  });
});

describe("[TC-PDCOORD-020] an overlap is announced once per pair until a side changes", () => {
  it("[TC-PDCOORD-020] announces a new or changed overlap, never a refresh, keyed by both claims' revisions", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3", "api")]);
    await h.report(HOST_B, [tmux("$5", "docs")]);
    const a = await h.service.set(ORG, A3, { repo: "org/app", issue: "PD-1", paths: ["src/**"], stage: "implement" });
    expect(h.notices).toEqual([]);
    const b = await h.service.set(ORG, B5, { repo: "org/app", issue: "PD-2", paths: ["src/a.ts"], stage: "plan" });
    expect(h.notices.map((notice) => notice.dedupeKey)).toEqual([claimOverlapKey({ claimId: a.claim.id, revision: 1 }, { claimId: b.claim.id, revision: 1 })]);
    const [notice] = h.notices;
    expect(notice).toMatchObject({ event: "claim.overlap", path: "/" });
    expect(notice?.title).toBe("org/app: overlapping claims");
    expect(notice?.message).toContain("docs on build-02 (PD-2) and api on build-01 (PD-1)");
    expect(notice?.message).toContain("src/a.ts ↔ src/**");
    // The Korean sentence is the notice copy's, with this claim's names in it.
    const side = NOTICE_COPY.ko.claim.sideIssue.replace("{host}", "build-02").replace("{session}", "docs").replace("{issue}", "PD-2");
    expect(notice?.localized.ko.message).toContain(side);

    // Set again with the same content, on either side: no second notice.
    await h.service.set(ORG, B5, { repo: "org/app", issue: "PD-2", paths: ["src/a.ts"], stage: "plan" });
    await h.service.set(ORG, A3, { repo: "org/app", issue: "PD-1", paths: ["src/**"], stage: "implement" });
    expect(h.notices).toHaveLength(1);
    // A change is a new pair of revisions.
    await h.service.set(ORG, B5, { repo: "org/app", issue: "PD-2", paths: ["src/a.ts"], stage: "review" });
    expect(h.notices.map((item) => item.dedupeKey)).toEqual([
      claimOverlapKey({ claimId: a.claim.id, revision: 1 }, { claimId: b.claim.id, revision: 1 }),
      claimOverlapKey({ claimId: a.claim.id, revision: 1 }, { claimId: b.claim.id, revision: 2 }),
    ]);
    // A claim set without any overlap says nothing.
    await h.service.set(ORG, B5, { repo: "org/app", issue: "PD-2", paths: ["docs/**"], stage: "review" });
    expect(h.notices).toHaveLength(2);
  });

  it("[TC-PDCOORD-020] still sets the claim where there is no notifier", async () => {
    const h = await harness({ notices: false });
    await h.report(HOST_A, [tmux("$3")]);
    await h.report(HOST_B, [tmux("$5")]);
    await h.service.set(ORG, A3, { repo: "org/app", stage: "plan" });
    expect((await h.service.set(ORG, B5, { repo: "org/app", stage: "plan" })).overlaps).toHaveLength(1);
  });
});

describe("[TC-PDCOORD-027] the list compares a pair of claims once per pair of revisions", () => {
  it("[TC-PDCOORD-027] compares only the pairs a set or a new claim made new, and forgets pairs that are gone", async () => {
    let compared = 0;
    const counting: ClaimCompare = (mine, theirs, max) => {
      compared += 1;
      return claimOverlap(mine, theirs, max);
    };
    const h = await harness({ compare: counting });
    const sessions = ["$1", "$2", "$3", "$4"];
    await h.report(HOST_A, sessions.map((id) => tmux(id)));
    const refs = sessions.map((sessionKey): ClaimSessionRef => ({ hostId: HOST_A, backend: "tmux", sessionKey }));
    for (const [index, ref] of refs.entries()) await h.service.set(ORG, ref, { repo: "org/app", paths: [`src/${index}/**`, "docs/**"], stage: "plan" });
    await h.service.set(ORG, refs[0] as ClaimSessionRef, { repo: "org/other", paths: [], stage: "plan" });
    const count = async (): Promise<number> => {
      compared = 0;
      await h.service.list(ORG);
      return compared;
    };
    // Four claims in one repository: six pairs on the first list, none on the next.
    expect(await count()).toBe(6);
    const first = await h.service.list(ORG);
    expect(await count()).toBe(0);
    expect(await h.service.list(ORG)).toEqual(first);
    // A set with the same content keeps the revision: nothing to compare.
    await h.service.set(ORG, refs[1] as ClaimSessionRef, { repo: "org/app", paths: ["src/1/**", "docs/**"], stage: "plan" });
    expect(await count()).toBe(0);
    // A changed claim makes its three pairs new, and only those.
    await h.service.set(ORG, refs[1] as ClaimSessionRef, { repo: "org/app", paths: ["src/1/**"], stage: "plan" });
    expect(await count()).toBe(3);
    const changed = new Map((await h.service.list(ORG)).map((claim) => [`${claim.repo} ${claim.owner.tmuxId}`, claim.overlaps.map((overlap) => overlap.owner.tmuxId).sort()]));
    expect(changed.get("org/app $2")).toEqual([]);
    expect(changed.get("org/app $1")).toEqual(["$3", "$4"]);
    expect(changed.get("org/app $3")).toEqual(["$1", "$4"]);
    // A released claim takes its pairs with it; a new one compares with each of the others.
    await h.service.releaseOwn(ORG, refs[3] as ClaimSessionRef, "org/app");
    expect(await count()).toBe(0);
    await h.service.set(ORG, refs[3] as ClaimSessionRef, { repo: "org/app", paths: ["docs/x.md"], stage: "plan" });
    expect(await count()).toBe(3);
  });
});

/** A live lease row on `ref`, as the dispatch service takes one; its holder id is the lease's id. */
async function leaseOn(h: ClaimsHarness, ref: ClaimSessionRef, organizationId = ORG): Promise<{ slots: AutomationSlots; holderId: string; slotId: string }> {
  const slots = new AutomationSlots(h.db, h.db.getRepository(AutomationSlot), () => h.clock.now, () => undefined);
  const holderId = crypto.randomUUID();
  await slots.claim([{ resource: `lease:${ref.hostId}/${ref.backend}/${ref.sessionKey}`, organizationId, hostId: ref.hostId, kind: "lease", holderId, expiresAt: new Date(h.clock.now + 3_600_000) }]);
  const slot = await slots.byHolder(holderId, "lease");
  if (!slot) throw new Error("no lease");
  return { slots, holderId, slotId: slot.id };
}

describe("[TC-PDCOORD-055] a claim a run creates goes with the run's lease row", () => {
  it("[TC-PDCOORD-055] keeps the lease on the row, and the database removes the claim with the lease", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3", "w3")]);
    const lease = await leaseOn(h, A3);
    const set = await h.service.setForRun(ORG, A3, { repo: "acme/app", paths: ["src/**"], stage: "implement" }, lease.slotId);
    expect(set).toMatchObject({ created: true, adopted: false, claim: { repo: "acme/app", owner: { name: "w3", runId: null } } });
    expect((await h.rows()).map((row) => row.leaseSlotId)).toEqual([lease.slotId]);
    // A second set under the same lease is the run's own claim again, not one it found.
    expect(await h.service.setForRun(ORG, A3, { repo: "acme/app", paths: ["src/**"], stage: "review" }, lease.slotId)).toMatchObject({ created: false, adopted: false, changed: true });
    // Any path that ends the lease deletes its row; nothing here deletes the claim.
    await lease.slots.release(lease.holderId);
    expect(await h.rows()).toEqual([]);
  });

  it("[TC-PDCOORD-055] a lease that ended before the set refuses it, and stores nothing", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3", "w3")]);
    const lease = await leaseOn(h, A3);
    await lease.slots.release(lease.holderId);
    expect(await refusal(h.service.setForRun(ORG, A3, { repo: "acme/app", stage: "plan" }, lease.slotId))).toMatchObject({ code: "CLAIM_NO_LEASE", status: 409 });
    expect(await refusal(h.service.setForRun(ORG, A3, { repo: "acme/app", stage: "plan" }, null))).toMatchObject({ code: "CLAIM_NO_LEASE", status: 409 });
    expect(await h.rows()).toEqual([]);
  });

  it("[TC-PDCOORD-055] a set that meets a lease ending under it reads the claim again", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3", "w3")]);
    const repository = h.db.getRepository(WorkClaim);
    const save = repository.save.bind(repository);
    let failed = 0;
    // As the database answers when the run's lease row went between the read and the write.
    (repository as unknown as { save: unknown }).save = async (...args: Parameters<typeof save>) => {
      if (failed++ === 0) throw Object.assign(new Error("FOREIGN KEY constraint failed"), { code: "SQLITE_CONSTRAINT_FOREIGNKEY" });
      return save(...args);
    };
    expect(await h.service.set(ORG, A3, { repo: "acme/app", stage: "plan" })).toMatchObject({ created: true });
    expect(failed).toBe(2);
  });
});

describe("[TC-PDCOORD-056] a claim that was there before the run stays its owner's", () => {
  it("[TC-PDCOORD-056] is updated and said to be found, keeps no lease, and outlives it; a run's release leaves it", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3", "w3")]);
    await h.service.set(ORG, A3, { repo: "acme/app", issue: "PD-1", paths: ["docs/**"], stage: "plan" });
    const lease = await leaseOn(h, A3);
    const set = await h.service.setForRun(ORG, A3, { repo: "ACME/app", issue: "PD-1", paths: ["src/**"], stage: "implement" }, lease.slotId);
    expect(set).toMatchObject({ created: false, changed: true, adopted: true, claim: { paths: ["src/**"], stage: "implement", revision: 2 } });
    expect((await h.rows()).map((row) => row.leaseSlotId)).toEqual([null]);
    expect(await h.service.releaseForRun(ORG, A3, lease.slotId)).toEqual({ released: [], kept: 1 });
    await lease.slots.release(lease.holderId);
    expect((await h.rows()).map((row) => [row.repo, row.stage])).toEqual([["ACME/app", "implement"]]);
  });
});

describe("[TC-PDCOORD-057] a run releases only what it set, on the session it names", () => {
  it("[TC-PDCOORD-057] releases the run's claims, on one repository when named, and counts the ones it leaves", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3", "w3")]);
    await h.report(HOST_B, [tmux("$5", "w5")]);
    const lease = await leaseOn(h, A3);
    await h.service.setForRun(ORG, A3, { repo: "acme/app", stage: "implement" }, lease.slotId);
    await h.service.setForRun(ORG, A3, { repo: "acme/web", stage: "implement" }, lease.slotId);
    await h.service.set(ORG, A3, { repo: "acme/docs", stage: "plan" });
    await h.service.set(ORG, B5, { repo: "acme/app", stage: "plan" });
    h.published.length = 0;
    const one = await h.service.releaseForRun(ORG, A3, lease.slotId, "acme/web");
    expect([one.released.map((claim) => claim.repo), one.kept]).toEqual([["acme/web"], 0]);
    expect(h.published).toEqual([ORG]);
    const rest = await h.service.releaseForRun(ORG, A3, lease.slotId);
    expect([rest.released.map((claim) => claim.repo), rest.kept]).toEqual([["acme/app"], 1]);
    // No lease, nothing of the run's: the claims went with it.
    expect(await h.service.releaseForRun(ORG, A3, null)).toEqual({ released: [], kept: 1 });
    expect((await h.rows()).map((row) => [row.repo, row.sessionKey])).toEqual([["acme/app", "$5"], ["acme/docs", "$3"]]);
    // Another organization's session is not this one's to name.
    expect(await h.service.releaseForRun(OTHER_ORG, A3, lease.slotId)).toEqual({ released: [], kept: 0 });
    expect(await refusal(h.service.releaseForRun(ORG, A3, lease.slotId, "git@github.com:acme/app"))).toMatchObject({ code: "CLAIM_REPO_INVALID" });
  });

  it("[TC-PDCOORD-057] lists the session's own claims with what each overlaps now, in its organization only", async () => {
    const h = await harness();
    await h.report(HOST_A, [tmux("$3", "w3")]);
    await h.report(HOST_B, [tmux("$5", "w5")]);
    await h.report(HOST_X, [tmux("$9", "w9")]);
    await h.service.set(ORG, A3, { repo: "acme/app", paths: ["src/**"], stage: "implement" });
    await h.service.set(ORG, A3, { repo: "acme/web", stage: "plan" });
    await h.service.set(ORG, B5, { repo: "acme/app", paths: ["src/lib/**"], stage: "review" });
    await h.service.set(OTHER_ORG, { hostId: HOST_X, backend: "tmux", sessionKey: "$9" }, { repo: "acme/app", stage: "plan" });
    const current = await h.service.current(ORG, A3);
    expect(current.map((entry) => [entry.claim.repo, entry.overlaps.map((overlap) => [overlap.owner.name, overlap.owner.hostLabel])])).toEqual([
      ["acme/app", [["w5", "build-02"]]],
      ["acme/web", []],
    ]);
    expect(await h.service.current(OTHER_ORG, A3)).toEqual([]);
    // A claim whose lifetime ended is not the session's any more, swept or not.
    await h.service.set(ORG, A3, { repo: "acme/old", stage: "plan", ttlSec: 60 });
    const lease = await leaseOn(h, A3);
    await h.service.setForRun(ORG, A3, { repo: "acme/run", stage: "plan", ttlSec: 60 }, lease.slotId);
    h.clock.now += 61_000;
    expect((await h.service.current(ORG, A3)).map((entry) => entry.claim.repo)).toEqual(["acme/app", "acme/web"]);
    expect(await h.service.releaseForRun(ORG, A3, lease.slotId)).toEqual({ released: [], kept: 2 });
  });
});

describe("[TC-PDCOORD-058] the screens hear that a lease ended, whichever path ended it", () => {
  it("[TC-PDCOORD-058] the slot store reports released, expired and lapsed rows, and only leases reach the claims", async () => {
    const h = await harness();
    const slots = new AutomationSlots(h.db, h.db.getRepository(AutomationSlot), () => h.clock.now, () => undefined);
    const heard: string[][] = [];
    slots.onEnded((rows) => {
      heard.push(rows.map((row) => row.resource));
      h.service.leasesEnded(rows);
    });
    const take = (resource: string, kind: "lease" | "dispatch", organizationId = ORG) =>
      slots.claim([{ resource, organizationId, hostId: HOST_A, kind, holderId: crypto.randomUUID(), expiresAt: new Date(h.clock.now + 60_000) }]);
    await take("lease:a/tmux/$1", "lease");
    await take("session:a/tmux/$2", "dispatch", OTHER_ORG);
    await slots.release((await slots.holder("lease:a/tmux/$1"))?.holderId ?? "");
    expect(heard).toEqual([["lease:a/tmux/$1"]]);
    expect(h.published).toEqual([ORG]);
    // A dispatch slot is not a lease: it ends, and no screen is told about claims.
    await slots.release((await slots.holder("session:a/tmux/$2"))?.holderId ?? "");
    expect(heard.at(-1)).toEqual(["session:a/tmux/$2"]);
    expect(h.published).toEqual([ORG]);
    await take("lease:a/tmux/$3", "lease", OTHER_ORG);
    h.clock.now += 120_000;
    await slots.expire();
    expect(heard.at(-1)).toEqual(["lease:a/tmux/$3"]);
    expect(h.published).toEqual([ORG, OTHER_ORG]);
    await take("lease:a/tmux/$4", "lease");
    h.clock.now += 120_000;
    // A take of an expired resource clears it first, and that is an end too.
    await take("lease:a/tmux/$4", "lease");
    expect(heard.at(-1)).toEqual(["lease:a/tmux/$4"]);
    expect(h.published).toEqual([ORG, OTHER_ORG, ORG]);
  });
});
