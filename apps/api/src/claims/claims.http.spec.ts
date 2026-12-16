import { afterEach, describe, expect, it } from "bun:test";
import { MemoryCacheStore, RATE_LIMIT_ROUTES } from "@podosoft/podokit-runtime";
import { Elysia } from "elysia";
import "reflect-metadata";

import type { ApiKeyVerifier } from "../api-key/api-key-verifier";
import { configureServices } from "../app.extensions";
import { AppException } from "../common/app-exception";
import { APP_DOCUMENTED_ROUTES } from "../core/api-contract.extensions";
import { REQUEST_GUARDS, RESOLVED_SESSIONS, RequestGuardRegistry, ResolvedSessions, ServiceRegistry, type AppContext } from "../core/services";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { RateLimitIdentity, SessionUsers } from "../rate-limit/rate-limit.identity";
import { CacheRateLimitStorage, RateLimiter } from "../rate-limit/rate-limit.module";
import { CLAIMS_BUDGET, CLAIMS_DOCUMENTED_HTTP_ROUTES, CLAIMS_HTTP_ROUTES } from "./claims.contract";
import { claimsHttpPlugin } from "./claims.http";
import { repoSnapshotSchema } from "@pdmux/protocol";
import { GitBlobBufferService } from "../git/git-blob-buffer.service";
import { GitDetailService } from "../git/git-detail.service";
import { GitIngestService } from "../git/git-ingest.service";
import { RepoCommit } from "../git/repo-commit.entity";
import { RepoRef } from "../git/repo-ref.entity";
import { Repo } from "../git/repo.entity";
import { Host } from "../hosts/host.entity";
import { FakeStorage } from "../testing/fake-storage";
import { SeenOverlapsService } from "./seen-overlaps.service";
import { claimsHarness, HOST_A, HOST_B, HOST_X, ORG, OTHER_ORG, tmux, type ClaimsHarness } from "./testing/claims-harness";

type Session = { user: { id: string; name: string; role: string }; session: { activeOrganizationId: string | null } };

const member: Session = { user: { id: "u-member", name: "Member", role: "user" }, session: { activeOrganizationId: ORG } };
const admin: Session = { user: { id: "u-admin", name: "Admin", role: "admin" }, session: { activeOrganizationId: ORG } };

const open: ClaimsHarness[] = [];
afterEach(async () => {
  for (const harness of open.splice(0)) await harness.close();
});

interface Audited {
  action: string;
  type?: string;
  id?: string;
  metadata?: Record<string, unknown>;
}

async function app(session: Session) {
  const h = await claimsHarness();
  open.push(h);
  const audited: Audited[] = [];
  const services = new ServiceRegistry();
  services.register(PDMUX, {
    auth: { requireSession: async () => session },
    database: { assertReady: () => undefined },
    audit: { recordRequest: async (action: string, _request: Request, _session: unknown, target: Omit<Audited, "action">) => { audited.push({ action, ...target }); } },
    claims: h.service,
  } as unknown as PdmuxServices);
  // The app's error envelope, as the pdmux boundary spec mounts it.
  const plugin = new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof AppException) {
        set.status = error.statusCode;
        return { error: { code: error.code } };
      }
      return undefined;
    })
    .use(claimsHttpPlugin({ services } as AppContext));
  const handle = async (method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    const response = await plugin.handle(new Request(`http://pdmux.test${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  };
  return { h, audited, handle };
}

const code = (json: Record<string, unknown>): string | undefined => (json.error as { code?: string } | undefined)?.code;

describe("[TC-PDCOORD-021] the claim routes are the ones the contract lists", () => {
  it("[TC-PDCOORD-021] serves exactly the routes its contract lists, documented for the API reference", () => {
    const services = new ServiceRegistry();
    services.register(PDMUX, {} as PdmuxServices);
    const routes = ((claimsHttpPlugin({ services } as AppContext) as Elysia).routes as { method: string; path: string }[])
      .map((route) => `${route.method} ${route.path}`)
      .sort();
    expect(routes).toEqual([...CLAIMS_HTTP_ROUTES].sort());
    expect(CLAIMS_DOCUMENTED_HTTP_ROUTES).toContain("POST /claims/{claimId}/release");
    for (const route of CLAIMS_DOCUMENTED_HTTP_ROUTES) expect(APP_DOCUMENTED_ROUTES).toContain(route);
  });
});

describe("[TC-PDCOORD-022] the routes set, check, list and release, and audit names without patterns", () => {
  const set = { hostId: HOST_A, backend: "tmux", tmuxId: "$3", repo: "org/app", issue: "PD-1", branch: "feat/x", paths: ["src/secret-plan/**", "docs/*.md"], stage: "implement" };

  it("[TC-PDCOORD-022] sets a claim, answers its overlaps, and audits the repository, issue, stage and count only", async () => {
    const { h, audited, handle } = await app(member);
    await h.report(HOST_A, [tmux("$3")]);
    await h.report(HOST_B, [tmux("$5")]);
    const first = await handle("PUT", "/claims", set);
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ created: true, overlaps: [], claim: { repo: "org/app", stage: "implement" } });
    const second = await handle("PUT", "/claims", { hostId: HOST_B, backend: "tmux", tmuxId: "$5", repo: "org/app", paths: ["src/**"], stage: "plan" });
    expect((second.json.overlaps as unknown[]).length).toBe(1);
    expect(audited.map((entry) => entry.action)).toEqual(["claim.set", "claim.set"]);
    expect(audited[0]).toEqual({
      action: "claim.set",
      type: "claim",
      id: (first.json.claim as { id: string }).id,
      metadata: { repo: "org/app", issue: "PD-1", stage: "implement", patterns: 2, hostId: HOST_A, created: true },
    });
    // ⚠ The patterns, and the branch, never reach the audit trail.
    expect(JSON.stringify(audited)).not.toContain("secret-plan");
    expect(JSON.stringify(audited)).not.toContain("feat/x");

    const check = await handle("POST", "/claims/check", { repo: "org/app", paths: ["src/secret-plan/x.ts"], hostId: HOST_B, backend: "tmux", tmuxId: "$5" });
    expect(check.status).toBe(200);
    expect((check.json.overlaps as unknown[]).length).toBe(1);
    const listed = await handle("GET", "/claims");
    expect((listed.json.claims as Array<{ overlaps: unknown[] }>).map((claim) => claim.overlaps.length)).toEqual([1, 1]);
    // Checking and listing write nothing to the audit trail.
    expect(audited).toHaveLength(2);
  });

  it("[TC-PDCOORD-022] refuses a free-text field, a missing session and a session id of the wrong kind", async () => {
    const { h, handle } = await app(member);
    await h.report(HOST_A, [tmux("$3")]);
    expect(code((await handle("PUT", "/claims", { ...set, note: "what I am about to do" })).json)).toBe("VALIDATION_ERROR");
    expect(code((await handle("PUT", "/claims", { ...set, tmuxId: undefined })).json)).toBe("VALIDATION_ERROR");
    expect(code((await handle("PUT", "/claims", { ...set, stage: "deploy" })).json)).toBe("VALIDATION_ERROR");
    expect(code((await handle("PUT", "/claims", { ...set, hostId: HOST_X })).json)).toBe("HOST_NOT_FOUND");
    expect(await h.rows()).toEqual([]);
  });

  it("[TC-PDCOORD-022] lets a member release only by naming the owning session, and an administrator force it", async () => {
    const asMember = await app(member);
    await asMember.h.report(HOST_A, [tmux("$3")]);
    const claim = (await asMember.handle("PUT", "/claims", set)).json.claim as { id: string };
    const other = { hostId: HOST_A, backend: "tmux", tmuxId: "$4" };
    expect((await asMember.handle("POST", `/claims/${claim.id}/release`, other)).status).toBe(403);
    expect(code((await asMember.handle("POST", `/claims/${claim.id}/release`, { force: true })).json)).toBe("FLEET_ADMIN_REQUIRED");
    expect(code((await asMember.handle("POST", `/claims/${claim.id}/release`, {})).json)).toBe("VALIDATION_ERROR");
    expect(await asMember.h.rows()).toHaveLength(1);
    const released = await asMember.handle("POST", `/claims/${claim.id}/release`, { hostId: HOST_A, backend: "tmux", tmuxId: "$3" });
    expect(released).toEqual({ status: 200, json: { released: true, claimId: claim.id } });
    expect(asMember.audited.at(-1)).toMatchObject({ action: "claim.release", id: claim.id, metadata: { repo: "org/app", issue: "PD-1", stage: "implement", patterns: 2, hostId: HOST_A } });

    const asAdmin = await app(admin);
    await asAdmin.h.report(HOST_A, [tmux("$3")]);
    const again = (await asAdmin.handle("PUT", "/claims", set)).json.claim as { id: string };
    // A forced release names no session.
    expect(code((await asAdmin.handle("POST", `/claims/${again.id}/release`, { force: true, hostId: HOST_A })).json)).toBe("VALIDATION_ERROR");
    expect((await asAdmin.handle("POST", `/claims/${again.id}/release`, { force: true })).status).toBe(200);
    expect(asAdmin.audited.at(-1)).toMatchObject({ action: "claim.release.force", id: again.id, metadata: { patterns: 2, hostId: HOST_A } });
    expect(JSON.stringify(asAdmin.audited)).not.toContain("secret-plan");
    expect(await asAdmin.h.rows()).toEqual([]);
  });
});

const secret = "claims-budget-test-secret-of-32-characters-long";
const general = { name: "general", limit: 300, ttlSeconds: 60 };

describe("[TC-PDCOORD-023] claims have a request budget of their own", () => {
  it("[TC-PDCOORD-023] puts every claim route, whatever its method, on the claims budget and nothing else", () => {
    const services = new ServiceRegistry();
    services.register(RESOLVED_SESSIONS, new ResolvedSessions());
    services.register(REQUEST_GUARDS, new RequestGuardRegistry());
    const built = new RateLimiter(
      { keyPrefix: "pdmux:test:rate-limit", ttlSeconds: 60, limit: 300, authTtlSeconds: 60, authLimit: 20, runtimeLimit: 1000, storageTimeoutMs: 1000, unavailableRetryAfterSeconds: 1 },
      new RateLimitIdentity({ isValid: () => false } as unknown as ApiKeyVerifier, services, secret, new SessionUsers()),
      new CacheRateLimitStorage(new MemoryCacheStore()),
    );
    services.register(RATE_LIMIT_ROUTES, built.routes);
    configureServices(services);
    expect(CLAIMS_BUDGET.profile).toEqual({ name: "claims", limit: 120, ttlSeconds: 60 });
    for (const route of CLAIMS_HTTP_ROUTES) {
      const [method = "", path = ""] = route.split(" ");
      expect({ route, profile: built.routes.resolve(method, path.replace(":claimId", "c-1")) as unknown }).toEqual({ route, profile: CLAIMS_BUDGET.profile });
    }
    expect(built.routes.resolve("GET", "/claimsx")).toEqual(general);
    expect(built.routes.resolve("GET", "/hosts")).toEqual(general);
  });
});

describe("[TC-PDCOORD-112] GET /claims answers what pdmux found apart from the claims, no wider than the reader may see", () => {
  /** The claim routes with the seen overlaps attached, and a host's Git report sent through the real ingest. */
  async function seenApp(session: Session) {
    const built = await app(session);
    const db = built.h.db;
    const details = new GitDetailService(new FakeStorage().asStorage());
    const ingest = new GitIngestService(db.getRepository(Repo), db.getRepository(RepoRef), db.getRepository(RepoCommit), details, new GitBlobBufferService());
    built.h.service.attachSeen(new SeenOverlapsService({
      repos: db.getRepository(Repo),
      hosts: db.getRepository(Host),
      workingDiff: (hostId, repoId) => details.getWorkingDiff(hostId, repoId),
      gitIntervalSec: async () => 120,
    }));
    const report = (hostId: string, files: string[]) => ingest.ingest(hostId, [repoSnapshotSchema.parse({
      path: `/home/dev/widget-${hostId.slice(0, 4)}`, name: "widget", ts: Math.floor(Date.now() / 1000) - 5,
      head: { branch: "main", sha: "a".repeat(40) },
      uncommitted: { total: files.length, files: [] },
      workingDiff: { unstaged: files.map((path) => ({ path })), dropped: 0 },
      origin: "github.com/acme/widget",
    })]);
    await report(HOST_A, ["src/secret-plan.ts", "README.md"]);
    await report(HOST_B, ["src/secret-plan.ts"]);
    // Another organization's host: the same repository and the same file, never compared with these two.
    await report(HOST_X, ["src/secret-plan.ts"]);
    return built;
  }
  const seenOf = (json: Record<string, unknown>) => json.seen as { overlaps: Array<{ repo: string | null; files: string[] | null; count: number; a: { hostId: string }; b: { hostId: string } }> };

  it("[TC-PDCOORD-112] gives a member the address and the files, and a read key neither, with the same count", async () => {
    const full = await (await seenApp(member)).handle("GET", "/claims");
    expect(full.status).toBe(200);
    expect(seenOf(full.json).overlaps).toMatchObject([{ repo: "github.com/acme/widget", files: ["src/secret-plan.ts"], count: 1, a: { hostId: HOST_A }, b: { hostId: HOST_B } }]);

    const read = await (await seenApp({ ...member, apiKey: { tier: "read" } } as unknown as Session)).handle("GET", "/claims");
    expect(read.status).toBe(200);
    expect(seenOf(read.json).overlaps).toMatchObject([{ repo: null, files: null, count: 1, a: { hostId: HOST_A }, b: { hostId: HOST_B } }]);
    const text = JSON.stringify(read.json);
    expect(text).not.toContain("acme");
    expect(text).not.toContain("secret-plan");
  });

  it("[TC-PDCOORD-112] names no host the member may not see: another organization's member gets none of these", async () => {
    const own = await (await seenApp(member)).handle("GET", "/claims");
    expect(JSON.stringify(own.json)).not.toContain(HOST_X);
    const outsider: Session = { user: { id: "u-outsider", name: "Outsider", role: "user" }, session: { activeOrganizationId: OTHER_ORG } };
    const other = await (await seenApp(outsider)).handle("GET", "/claims");
    expect(other.status).toBe(200);
    expect(seenOf(other.json).overlaps).toEqual([]);
    const text = JSON.stringify(other.json);
    for (const hidden of [HOST_A, HOST_B, "build-01", "build-02"]) expect(text).not.toContain(hidden);
  });
});
