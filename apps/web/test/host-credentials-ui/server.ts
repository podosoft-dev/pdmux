import type { Page, Route } from "@playwright/test";
import {
  HOST_CREDENTIAL_LIMITS, hostCredentialPath, hostCredentialProblems, planHostCredentials,
  type HostCredentialInput, type HostCredentialList, type HostCredentialPreviewRequest, type HostCredentialUpdate, type HostCredentialView,
} from "@pdmux/core";
import type { CredentialHost, DeviceSignInView } from "../../src/lib/host-credentials/delivery";
import { FLEET, TAG } from "./fleet";
import { serve } from "../page-hints-ui/server";

/**
 * The credential routes over a list in memory. It judges with the functions the API judges with, so it refuses what the
 * API refuses, and it answers in the API's envelope (`docs/CONTRACTS.md` C8).
 */
export class Credentials {
  list: HostCredentialList = { credentials: [], withdrawing: [] };
  /** Every request, with its body. */
  asked: { key: string; body: unknown }[] = [];
  /** The next answer to a request, instead of the usual one. */
  refuse: Record<string, { status: number; code: string; details?: unknown }> = {};
  signIn: DeviceSignInView | null = null;
  leftBehind: string[] = [];
  /** Names over the limit of one host, for the preview. */
  full: string[] = [];
  private next = 100;

  bodies(key: string): unknown[] {
    return this.asked.filter((one) => one.key === key).map(({ body }) => body);
  }

  host(label: string, over: Partial<CredentialHost> = {}): CredentialHost {
    const host = FLEET.find((one) => one.label === label)!;
    return { hostId: host.id, label, state: "applied", code: null, applied: "current", changedAt: "2026-12-18T01:00:00Z", ...over };
  }

  credential(name: string, over: Partial<HostCredentialView> = {}): HostCredentialView {
    const made: HostCredentialView = {
      id: `cccccccc-0000-4000-8000-${String(this.next++).padStart(12, "0")}`, name, kind: "env", target: "GH_TOKEN", replaceExisting: false, revision: "r1", code: null,
      targets: [{ tag: TAG }], hosts: [], createdAt: "2026-12-18T00:00:00Z", updatedAt: "2026-12-18T00:00:00Z", ...over,
    };
    this.list.credentials.push(made);
    return made;
  }

  /** Every host of the tag that may have one, and how it stands there. */
  everywhere(over: Record<string, Partial<CredentialHost>> = {}): CredentialHost[] {
    return FLEET.filter(({ tags, desktop }) => tags.includes(TAG) && !desktop).map(({ label }) => this.host(label, over[label]));
  }

  private plan(credential: HostCredentialView): HostCredentialView["hosts"] {
    const rest = this.list.credentials.filter(({ id }) => id !== credential.id);
    const hosts = FLEET.map(({ id, tags, desktop }) => ({ id, tags, eligible: !desktop }));
    const plan = planHostCredentials([...rest, credential], hosts);
    return FLEET.flatMap(({ id, label }) => {
      const outcome = plan.get(id)?.find(({ credentialId }) => credentialId === credential.id)?.outcome;
      return outcome ? [{ hostId: id, label, state: outcome === "deliver" ? "waiting" : outcome, code: outcome === "conflict" ? "CREDENTIAL_CONFLICT" : null, applied: "none" as const, changedAt: null }] : [];
    });
  }

  private answer(key: string, body: unknown): { status?: number; json: unknown } {
    const refusal = this.refuse[key];
    const refused = (status: number, code: string, details?: unknown): { status: number; json: unknown } => ({ status, json: { success: false, error: { code, message: "refused", statusCode: status, ...(details ? { details } : {}) } } });
    if (refusal) return refused(refusal.status, refusal.code, refusal.details);
    const [, method, id, action] = /^(\w+) \/host-credentials\/?([^/]*)\/?(.*)$/.exec(key) ?? [];
    const found = this.list.credentials.find((one) => one.id === id);
    if (key === "GET /host-credentials") return { json: this.list };
    if (key === "POST /host-credentials") {
      const input = body as HostCredentialInput;
      const problems = hostCredentialProblems(input, false);
      if (problems.length > 0) return refused(400, "CREDENTIAL_INVALID", { problems });
      if (this.list.credentials.some(({ name }) => name === input.name)) return refused(409, "CREDENTIAL_NAME_TAKEN");
      const made = this.credential(input.name, { kind: input.kind, target: input.kind === "file" ? hostCredentialPath(input.target) : input.target, targets: input.targets, replaceExisting: input.replaceExisting ?? false });
      made.hosts = this.plan(made);
      return { status: 201, json: made };
    }
    if (key === "POST /host-credentials/preview") {
      const request = body as HostCredentialPreviewRequest;
      const before = "id" in request ? this.list.credentials.find((one) => one.id === (request as { id: string }).id)! : null;
      const asked = { ...(before ?? { id: "new", name: "new", createdAt: "", updatedAt: "" }), ...request } as HostCredentialView;
      return { json: { hosts: this.plan(asked).map(({ hostId, label, state }) => ({ hostId, label, outcome: state === "waiting" ? "deliver" : state, full: this.full.includes(label) })) } };
    }
    const going = this.list.withdrawing.find((one) => one.id === id);
    if (going && action === "apply") {
      for (const host of going.hosts) host.code = null;
      return { json: going };
    }
    if (!found) return refused(404, "CREDENTIAL_NOT_FOUND");
    if (method === "DELETE") {
      this.list.credentials = this.list.credentials.filter((one) => one !== found);
      const left = found.hosts.filter(({ hostId }) => !FLEET.find((one) => one.id === hostId)?.connected);
      if (left.length > 0) this.list.withdrawing.push({ id: found.id, name: found.name, kind: found.kind, hosts: left.map((host) => ({ ...host, state: "withdrawing" })) });
      return { json: { id: found.id, name: found.name } };
    }
    if (method === "PUT") {
      const change = body as HostCredentialUpdate;
      const problems = hostCredentialProblems({ ...found, ...change }, true);
      if (problems.length > 0) return refused(400, "CREDENTIAL_INVALID", { problems });
      if (change.targets) found.targets = change.targets;
      found.hosts = this.plan(found);
      return { json: found };
    }
    if (action === "apply") {
      const { hostId } = body as { hostId?: string };
      const asked = found.hosts.filter((host) => hostId === undefined || host.hostId === hostId);
      for (const host of asked) if (host.state === "failed") [host.state, host.code] = ["waiting", null];
      return { json: { id: found.id, name: found.name, hosts: asked } };
    }
    return refused(405, "METHOD_NOT_ALLOWED");
  }

  private signInAnswer(key: string, body: unknown): { status?: number; json: unknown } | null {
    const at = /^(\w+) \/hosts\/([^/]+)\/sign-ins(?:\/(.+))?$/.exec(key);
    if (!at) return null;
    const refusal = this.refuse[`${at[1]} sign-in`];
    if (refusal) return { status: refusal.status, json: { success: false, error: { code: refusal.code, message: "refused", statusCode: refusal.status, details: refusal.details } } };
    if (at[1] === "POST") this.signIn = { id: "s1", hostId: at[2]!, program: (body as { program: string }).program, state: "preparing", userCode: null, url: null, expiresAt: null, code: null, apiKey: null };
    if (at[1] === "DELETE") return { json: {} };
    return { json: this.signIn };
  }

  async route(page: Page): Promise<string[]> {
    const unknown = await serve(page, { "GET /hosts": [], "GET /vm/providers/p1/catalog": { nodes: [], templates: [{ ref: { node: "node-1", vmid: 9001 }, name: "pdmux-base", tags: ["pdmux-template"] }], storages: [], bridges: [], pools: [] } });
    await page.route("**/api/**", async (route: Route) => {
      const request = route.request();
      const key = `${request.method()} ${new URL(request.url()).pathname.replace(/^\/api/, "")}`;
      const left = /^GET \/hosts\/[^/]+\/credentials$/.test(key);
      const gone = /^DELETE \/hosts\/[^/]+$/.test(key);
      const write = /^(POST|PATCH) \/hosts(\/[^/]+)?$/.test(key) || key === "POST /vm/machines";
      if (!key.includes("/host-credentials") && !key.includes("/sign-ins") && !left && !gone && !write) return route.fallback();
      const body: unknown = request.postData() ? request.postDataJSON() : null;
      this.asked.push({ key: key.includes("/hosts/") ? key.replace(/\/hosts\/[^/]+/, "/hosts/:id") : key, body });
      const refusal = this.refuse[write ? "write host" : left ? "left" : ""];
      if (refusal) return route.fulfill({ status: refusal.status, json: { success: false, error: { code: refusal.code, message: "refused", statusCode: refusal.status, details: refusal.details } } });
      if (left) return route.fulfill({ json: { credentials: [], leftBehind: this.leftBehind } });
      if (gone) return route.fulfill({ json: { id: "x", label: "x", ...(this.leftBehind.length > 0 ? { credentialsLeft: this.leftBehind } : {}) } });
      if (write) return route.fulfill({ status: 503, json: { success: false, error: { code: "INTERNAL", message: "x", statusCode: 503 } } });
      return route.fulfill(this.signInAnswer(key, body) ?? this.answer(key, body));
    });
    return unknown;
  }
}
