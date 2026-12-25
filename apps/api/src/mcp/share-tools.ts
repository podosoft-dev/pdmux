import type { DestroyPlan, PdmuxShareGateway, ShareInput, ShareToolLevel } from "@pdmux/mcp";

import { AppException } from "../common/app-exception";
import { permissionAudit, type HeldPermission } from "../key-permissions/key-permissions.service";
import { sharingDisabled, type ShareActor, type SharesService } from "../shares/shares.service";
import { keySession, type KeySessionIdentity } from "./key-session";

export interface ShareToolDeps {
  shares: SharesService | null;
  nameOf: (userId: string) => Promise<string | null>;
  audit: (entry: { tool: string; target?: { type: string; id?: string; label?: string }; metadata?: Record<string, unknown> }) => void;
}

/** What a level lets the people of a team do. */
function opens(resourceType: ShareInput["resourceType"], level: ShareToolLevel): string {
  if (resourceType === "workflow") return level === "run" ? "see and run the workflow" : "see the workflow and its runs";
  const what = resourceType === "host" ? "the host" : "that terminal session";
  return level === "operate" ? `type into ${what}, which is a shell on the machine` : `watch ${what}, without typing`;
}

/** What going from `before` to `level` takes away: said when the new level is `view`. */
function lost(resourceType: ShareInput["resourceType"], before: ShareToolLevel, level: ShareToolLevel): string {
  return level === "view" && before !== level ? `, and no longer ${opens(resourceType, before)} through this share` : "";
}

/** A session is shared by its id, which a person picks from a list: a tool takes only one its host reports now. */
async function assertReported(shares: SharesService, { target }: Awaited<ReturnType<SharesService["prepareCreate"]>>): Promise<void> {
  if (target.resourceType !== "session") return;
  if (await shares.sessionName(target.hostId!, target.sessionKey!) === undefined) {
    throw new AppException("SESSION_NOT_FOUND", "The host reports no session with this id", 404);
  }
}

function who(teamName: string, { members, count }: { members: string[]; count: number }): string {
  const names = members.map((name) => JSON.stringify(name)).join(", ");
  const people = count === 0 ? "nobody besides you yet, and whoever joins" : `${names}${count > members.length ? ` and ${count - members.length} more` : ""}, and whoever joins`;
  return `the team ${JSON.stringify(teamName)} (${people})`;
}

/** The share routes as tools: the same service, permission and refusals (`shares/`). */
export class ApiShareTools implements PdmuxShareGateway {
  constructor(
    private readonly identity: KeySessionIdentity,
    private readonly deps: ShareToolDeps,
  ) {}

  private async asking() {
    const { shares } = this.deps;
    if (!shares) throw sharingDisabled();
    const name = await this.deps.nameOf(this.identity.userId);
    const session = keySession(this.identity, name);
    const used = await shares.permissionUsed(session);
    const actor: ShareActor = { userId: this.identity.userId, name: name ?? null, email: null };
    return { shares, session, actor, used };
  }

  /** The service records what was done with the share; this row says that a tool asked. */
  private note(tool: string, shareId: string | null, used: HeldPermission, confirmed: boolean): void {
    this.deps.audit({ tool, ...(shareId ? { target: { type: "share", id: shareId } } : {}), metadata: { confirmed, ...(confirmed ? {} : { dryRun: true }), ...permissionAudit(used) } });
  }

  async ofTeam(teamId: string): Promise<unknown> {
    const { shares, session } = await this.asking();
    return shares.ofTeam(session, teamId);
  }

  async mine(): Promise<unknown> {
    const { shares, session } = await this.asking();
    return shares.mine(session);
  }

  async resources(): Promise<unknown> {
    const { shares, session } = await this.asking();
    return shares.resources(session);
  }

  async createPlan(input: ShareInput): Promise<DestroyPlan> {
    const { shares, session, used } = await this.asking();
    const prepared = await shares.prepareCreate(session, { ...input, confirmOperate: true });
    await assertReported(shares, prepared);
    const { team, userId, existing, stale, target } = prepared;
    const described = await shares.described({ ...target, teamId: team.teamId }, userId);
    const level = prepared.input.level;
    const before = existing && !stale ? existing.level : null;
    const change = before === level
      ? "is shared so already; nothing changes"
      : `${before ? `goes from ${before} to ${level}: ` : ""}${who(team.name, described)} may then ${opens(target.resourceType, level)}${before ? lost(target.resourceType, before, level) : ""}`;
    this.note("share_create", existing?.id ?? null, used, false);
    return {
      willDestroy: [{ type: target.resourceType, id: target.hostId ?? target.workflowId ?? "", label: described.label, note: `${change}. The share stays until it is revoked` }],
      reversible: true,
      retryWith: { ...input, confirm: true },
    };
  }

  async create(input: ShareInput): Promise<unknown> {
    const { shares, session, actor, used } = await this.asking();
    // Judged first, so that nothing is said about a host the person may not share.
    await assertReported(shares, await shares.prepareCreate(session, { ...input, confirmOperate: true }));
    // `confirm` is what the web app's question about a shell is.
    const share = await shares.create(session, actor, { ...input, confirmOperate: true });
    this.note("share_create", share.id, used, true);
    return { share };
  }

  async updatePlan(shareId: string, level: ShareToolLevel): Promise<DestroyPlan> {
    const { shares, session, used } = await this.asking();
    const { row, teams, userId } = await shares.prepareUpdate(session, shareId, { level, confirmOperate: true });
    const described = await shares.described(row, userId);
    const team = teams.find(({ teamId }) => teamId === row.teamId);
    this.note("share_update", row.id, used, false);
    return {
      willDestroy: [{
        type: row.resourceType, id: row.id, label: described.label,
        note: row.level === level
          ? "is shared so already; nothing changes"
          : `goes from ${row.level} to ${level}: ${who(team?.name ?? "", described)} may then ${opens(row.resourceType, level)}${lost(row.resourceType, row.level, level)}`,
      }],
      reversible: true,
      retryWith: { shareId, level, confirm: true },
    };
  }

  async update(shareId: string, level: ShareToolLevel): Promise<unknown> {
    const { shares, session, actor, used } = await this.asking();
    const share = await shares.update(session, actor, shareId, { level, confirmOperate: true });
    this.note("share_update", share.id, used, true);
    return { share };
  }

  async revokePlan(shareId: string): Promise<DestroyPlan> {
    const { shares, session, used } = await this.asking();
    const { row, teams, userId } = await shares.prepareRevoke(session, shareId);
    const described = await shares.described(row, userId);
    const team = teams.find(({ teamId }) => teamId === row.teamId);
    if (!team) throw new AppException("SHARE_NOT_FOUND", "Share not found", 404);
    this.note("share_revoke", row.id, used, false);
    return {
      willDestroy: [{
        type: row.resourceType, id: row.id, label: described.label,
        note: `${who(team.name, described)} can no longer ${opens(row.resourceType, row.level)} through this share; another share may still let them`,
      }],
      reversible: true,
      retryWith: { shareId, confirm: true },
    };
  }

  async revoke(shareId: string): Promise<unknown> {
    const { shares, session, actor, used } = await this.asking();
    const done = await shares.revoke(session, actor, shareId);
    this.note("share_revoke", done.id, used, true);
    return done;
  }
}
