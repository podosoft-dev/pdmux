import type { DestroyItem, DestroyPlan, PdmuxTeamGateway, TeamMembersInput } from "@pdmux/mcp";

import { AppException } from "../common/app-exception";
import { permissionAudit, type HeldPermission } from "../key-permissions/key-permissions.service";
import type { KeyInvitationsService } from "../people/key-invitations.service";
import type { KeyCaller, KeyTeamsService, ShareCount, TeamMembersPlan } from "../people/key-teams.service";
import type { KeySessionIdentity } from "./key-session";

export interface TeamToolDeps {
  /** Null in the desktop app, which has no teams. */
  teams: KeyTeamsService | null;
  invitations: KeyInvitationsService | null;
  clientAddress: string | null;
  audit: (entry: { tool: string; target?: { type: string; id?: string; label?: string }; metadata?: Record<string, unknown> }) => void;
}

/** `tier` as REST has it; null for a credential that holds no permission. */
export type TeamToolIdentity = KeySessionIdentity & { credential: "mcp-token" | "api-key" };

function counted(count: number, one: string): string[] {
  return count === 0 ? [] : [`${count} ${one}${count === 1 ? "" : "s"}`];
}

/** Numbers and what they allow. ⚠ Never a name: a share may be of somebody else's machine. */
export function sharesInWords({ hosts, sessions, workflows, typing, running }: ShareCount): string {
  const what = [...counted(hosts, "host"), ...counted(sessions, "terminal session"), ...counted(workflows, "workflow")];
  if (what.length === 0) return "nothing";
  const more = [
    hosts + sessions === 0 ? [] : [typing === 0 ? "typing is allowed on none" : `typing, which is a shell on the machine, is allowed on ${typing}`],
    workflows === 0 ? [] : [running === 0 ? "running is allowed for none" : `running is allowed for ${running}`],
  ].flat();
  return `${what.join(", ")} (${more.join("; ")})`;
}

const NOTES: Record<string, string> = {
  added: "joins the team",
  removed: "leaves the team, and no longer reaches through it what others shared with it",
  "already-in-team": "is in the team already; nothing changes",
  "not-in-team": "is not in the team; nothing changes",
};

const REFUSED: Record<string, string> = {
  TEAM_MANAGER_PERSON_ONLY: "manages this team, and only a person in the web app removes a manager",
  TEAM_SELF_PERSON_ONLY: "is this key's own person, whom a key does not add",
  TEAM_MEMBER_NOT_IN_ORGANIZATION: "is not in this organization",
};

function describe({ team, people, opens, ends, sharingOn }: TeamMembersPlan): DestroyItem[] {
  const off = sharingOn ? "" : ". Team sharing is switched off now, so this counts once it is on";
  const items: DestroyItem[] = people.map(({ userId, name, outcome, code }) => ({
    type: "person", id: userId, label: name ?? userId,
    note: outcome === "refused" ? `is refused with ${code}: ${REFUSED[code ?? ""] ?? "nothing changes"}` : (NOTES[outcome] ?? outcome),
  }));
  if (people.some(({ outcome }) => outcome === "added")) {
    items.push({ type: "team", id: team.id, label: team.name, note: `what is shared with the team opens to those who join: ${sharesInWords(opens)}${off}` });
  }
  if (people.some(({ outcome }) => outcome === "removed")) {
    items.push({ type: "team", id: team.id, label: team.name, note: `what those who leave had shared with the team ends for all of it: ${sharesInWords(ends)}. Adding them again does not bring it back${off}` });
  }
  return items;
}

/** The `/people` team routes as tools: the same service, permission and refusals (`people/`). */
export class ApiTeamTools implements PdmuxTeamGateway {
  constructor(
    private readonly identity: TeamToolIdentity,
    private readonly deps: TeamToolDeps,
  ) {}

  private asking(): { teams: KeyTeamsService; caller: KeyCaller } {
    const { teams, clientAddress } = this.deps;
    if (!teams) throw new AppException("TEAMS_DISABLED", "This feature is disabled.", 404);
    const { keyId, keyName, userId, organizationId, effectiveTier, credential } = this.identity;
    const tier = credential !== "api-key" ? null : effectiveTier === "operate" ? "write" : effectiveTier;
    return { teams, caller: { key: { keyId, name: keyName, userId, tier }, organizationId: organizationId.startsWith("personal:") ? null : organizationId, clientAddress } };
  }

  /** The service records what was done; this row says that a tool asked. */
  private note(tool: string, target: { id?: string; label: string }, used: HeldPermission, confirmed: boolean, metadata: Record<string, unknown> = {}): void {
    this.deps.audit({ tool, target: { type: "team", ...target }, metadata: { ...metadata, confirmed, ...(confirmed ? {} : { dryRun: true }), ...permissionAudit(used) } });
  }

  async organizations(): Promise<unknown> {
    const { teams, caller } = this.asking();
    return teams.organizations(caller);
  }

  async createPlan(name: string): Promise<DestroyPlan> {
    const { teams, caller } = this.asking();
    const { plan, used } = await teams.createPlan(caller, { name });
    this.note("team_create", { label: plan.name }, used, false);
    return {
      willDestroy: [{ type: "team", label: plan.name, note: `is made in the organization ${JSON.stringify(plan.organization.name)}, with nobody in it. It stays until a person deletes it in the web app` }],
      reversible: true,
      retryWith: { name: plan.name, confirm: true },
    };
  }

  async create(name: string): Promise<unknown> {
    const { teams, caller } = this.asking();
    const { team, used } = await teams.create(caller, { name });
    this.note("team_create", { id: team.id, label: team.name }, used, true);
    return { team };
  }

  private inviting(): { invitations: KeyInvitationsService; caller: KeyCaller } {
    const { caller } = this.asking();
    const { invitations } = this.deps;
    if (!invitations) throw new AppException("ORGANIZATIONS_DISABLED", "This feature is disabled.", 404);
    return { invitations, caller };
  }

  private noteInvitation(email: string, used: HeldPermission, confirmed: boolean): void {
    this.deps.audit({ tool: "organization_invite", target: { type: "email", label: email }, metadata: { confirmed, ...(confirmed ? {} : { dryRun: true }), ...permissionAudit(used) } });
  }

  async invitePlan(email: string): Promise<DestroyPlan> {
    const { invitations, caller } = this.inviting();
    const { plan, used } = await invitations.plan(caller, { email });
    this.noteInvitation(plan.email, used, false);
    return {
      willDestroy: [{ type: "invitation", label: plan.email, note: plan.says }],
      reversible: true,
      retryWith: { email: plan.email, confirm: true },
    };
  }

  async invite(email: string): Promise<unknown> {
    const { invitations, caller } = this.inviting();
    const { invitation, mail, used } = await invitations.invite(caller, { email });
    this.noteInvitation(invitation.email, used, true);
    return { invitation, mail };
  }

  async membersPlan({ teamId, add, remove }: TeamMembersInput): Promise<DestroyPlan> {
    const { teams, caller } = this.asking();
    const { plan, used } = await teams.changePlan(caller, teamId, { add, remove });
    this.note("team_members_change", { id: plan.team.id, label: plan.team.name }, used, false);
    return {
      willDestroy: describe(plan),
      // Somebody added can be removed again; the shares of somebody removed do not come back.
      reversible: plan.ends.hosts + plan.ends.sessions + plan.ends.workflows === 0,
      retryWith: { teamId, add, remove, confirm: true },
    };
  }

  async membersChange({ teamId, add, remove }: TeamMembersInput): Promise<unknown> {
    const { teams, caller } = this.asking();
    const { team, results, used } = await teams.change(caller, teamId, { add, remove });
    this.note("team_members_change", { id: team.id, label: team.name }, used, true, { changed: results.filter(({ outcome }) => outcome === "added" || outcome === "removed").length });
    return { team, results };
  }
}
