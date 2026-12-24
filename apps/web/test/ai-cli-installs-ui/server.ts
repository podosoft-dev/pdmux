import type { Page, Route } from "@playwright/test";
import {
  AI_CLI_IDS, aiCliProblems, aiCliReach, isAiCliId,
  type AiCliHostView, type AiCliId, type AiCliInput, type AiCliInstallList, type AiCliInstallView, type AiCliPreview, type ProgramCaps,
} from "@pdmux/core";
import { FLEET, TAG } from "../host-credentials-ui/fleet";
import { serve } from "../page-hints-ui/server";

/** Sizes as the vendors publish them for four platforms. */
const FILES = [
  { platform: "linux-x64", size: 201_463_014, unpackedSize: 201_463_014 }, { platform: "linux-arm64", size: 190_004_210, unpackedSize: 190_004_210 },
  { platform: "darwin-arm64", size: 177_929_905, unpackedSize: 177_929_905 }, { platform: "darwin-x64", size: 185_100_100, unpackedSize: 185_100_100 },
];
export const NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", opencode: "opencode" };
const CHECKS: Partial<Record<AiCliId, AiCliPreview["checkedBy"]>> = { claude: "signature", codex: "digest", opencode: "registry" };
const caps = (id: string, over: Partial<ProgramCaps> = {}): ProgramCaps =>
  ({ id, label: NAMES[id] ?? id, source: "builtin", startable: true, detects: true, model: true, effort: true, efforts: ["low", "high"], permissions: ["default"], models: [], ...over }) as ProgramCaps;

/** The routes of C10 over a list in memory, judged with the functions the API judges with. */
export class Installs {
  list: AiCliInstallList = { installs: [], removing: [] };
  /** The AIs and lists that share the tab with the programs. */
  ais: object[] = [];
  catalog: ProgramCaps[] = [...AI_CLI_IDS.filter((id) => id in NAMES).map((id) => caps(id)), caps("our-own", { label: "Our own agent", source: "custom" })];
  asked: { key: string; body: unknown }[] = [];
  /** The next answers to a request, instead of the usual one. */
  refuse: Record<string, { status: number; code: string; details?: unknown }> = {};
  /** Holds the answer to a request back until it is resolved. */
  hold: Record<string, Promise<void>> = {};

  bodies(key: string): unknown[] {
    return this.asked.filter((one) => one.key === key).map(({ body }) => body);
  }

  host(label: string, over: Partial<AiCliHostView> = {}): AiCliHostView {
    const host = FLEET.find((one) => one.label === label)!;
    return { hostId: host.id, label, by: "tag", state: "installed", code: null, version: "2.1.190", inUse: null, tries: 1, nextTryAt: null, changedAt: "2026-12-18T01:00:00Z", signedIn: true, ...over };
  }

  everywhere(over: Record<string, Partial<AiCliHostView>> = {}): AiCliHostView[] {
    return FLEET.filter(({ tags, desktop }) => tags.includes(TAG) && !desktop).map(({ label }) => this.host(label, over[label]));
  }

  install(programId: AiCliId, over: Partial<AiCliInstallView> = {}): AiCliInstallView {
    const made: AiCliInstallView = {
      programId, version: "2.1.190", checkedBy: CHECKS[programId] ?? "digest", revision: "r1", files: FILES.map(({ platform, size }) => ({ platform, size })),
      targets: [{ tag: TAG }], hosts: [], createdAt: "2026-12-18T00:00:00Z", updatedAt: "2026-12-18T00:00:00Z", ...over,
    };
    this.list.installs = [...this.list.installs.filter((one) => one.programId !== programId), made];
    return made;
  }

  private reached(targets: AiCliInput["targets"]): AiCliPreview["hosts"] {
    return FLEET.flatMap(({ id, label, tags, desktop }) => {
      const by = aiCliReach(targets, { id, tags, eligible: !desktop });
      return by ? [{ hostId: id, label, by }] : [];
    });
  }

  private answer(key: string, body: unknown): { status?: number; json: unknown } {
    const refused = (status: number, code: string, details?: unknown): { status: number; json: unknown } => ({ status, json: { success: false, error: { code, message: "refused", statusCode: status, ...(details ? { details } : {}) } } });
    const refusal = this.refuse[key];
    if (refusal) return refused(refusal.status, refusal.code, refusal.details);
    if (key === "GET /ai-cli-installs") return { json: this.list };
    const [, method, at = "", action] = /^(\w+) \/ai-cli-installs\/([^/]+)\/?(.*)$/.exec(key) ?? [];
    const programId = at === "preview" ? (body as { programId: string }).programId : at;
    if (!isAiCliId(programId)) return refused(404, "AI_CLI_UNKNOWN");
    const found = this.list.installs.find((one) => one.programId === programId);
    if (at === "preview" || method === "PUT") {
      const input = body as AiCliInput;
      const problems = aiCliProblems(programId, input);
      if (problems.length > 0) return refused(400, "AI_CLI_INVALID", { problems });
      const hosts = this.reached(input.targets);
      const checkedBy = CHECKS[programId]!;
      if (at === "preview") return { json: { version: input.version, checkedBy, files: FILES, hosts } satisfies AiCliPreview };
      return { json: this.install(programId, { version: input.version, targets: [...input.targets], hosts: hosts.map(({ label, by }) => this.host(label, { by, state: "waiting", version: null, tries: 0, signedIn: null })) }) };
    }
    if (!found) return refused(404, "AI_CLI_NOT_SET");
    if (method === "DELETE") {
      this.list.installs = this.list.installs.filter((one) => one !== found);
      const left = found.hosts.filter(({ version }) => version !== null);
      if (left.length > 0) this.list.removing.push({ programId, hosts: left.map((host) => ({ ...host, by: null, state: "removing" })) });
      return { json: { programId } };
    }
    if (action === "apply") {
      const { hostId } = body as { hostId?: string };
      const again = found.hosts.filter((host) => host.state === "failed" && (hostId === undefined || host.hostId === hostId));
      for (const host of again) Object.assign(host, { state: "waiting", code: null, tries: 0, nextTryAt: null });
      return { json: { programId, hosts: found.hosts } };
    }
    return refused(405, "METHOD_NOT_ALLOWED");
  }

  async route(page: Page): Promise<string[]> {
    const unknown = await serve(page, { "GET /hosts": [], "GET /ais": { ais: this.ais }, "GET /ai-programs": { programs: [], catalog: this.catalog } });
    await page.route("**/api/ai-cli-installs**", (route) => this.fulfill(route));
    await page.route("**/api/ai-cli-installs/**", (route) => this.fulfill(route));
    return unknown;
  }

  private async fulfill(route: Route): Promise<void> {
    const request = route.request();
    const key = `${request.method()} ${new URL(request.url()).pathname.replace(/^\/api/, "")}`;
    const body: unknown = request.postData() ? request.postDataJSON() : null;
    this.asked.push({ key, body });
    const answer = structuredClone(this.answer(key, body));
    await this.hold[key];
    await route.fulfill(answer);
  }
}
