import { ApiError, type ApiClient } from "@podosoft/podokit-api-client";

/** A team the signed-in user is in, or may manage, from `GET /account/teams`. */
export type TeamView = {
  id: string;
  name: string;
  organizationId: string;
  organizationName: string;
  memberCount: number;
  /** Whether the user is in the team, and whether as one of its managers. */
  member: boolean;
  manager: boolean;
  canManageMembers: boolean;
  canManageManagers: boolean;
};

/** What a screen needs to know about a team to show and change its members. */
export type TeamAccess = Pick<TeamView, "id" | "name" | "organizationId" | "canManageMembers" | "canManageManagers">;

export type TeamMember = {
  id: string;
  teamId: string;
  userId: string;
  name: string;
  email: string;
  createdAt: string | null;
  manager: boolean;
};

/** An organization member who is not in the team. */
export type TeamCandidate = { userId: string; name: string; email: string };

/** The most people `GET /account/team-candidates` answers with; search to find the others. */
export const TEAM_CANDIDATE_LIMIT = 20;

type TeamRef = Pick<TeamView, "id" | "organizationId">;

export function listTeams(client: Pick<ApiClient, "get">): Promise<TeamView[]> {
  return client.get<TeamView[]>("/account/teams");
}

export function listTeamMembers(client: Pick<ApiClient, "get">, team: TeamRef): Promise<TeamMember[]> {
  const query = new URLSearchParams({ organizationId: team.organizationId, teamId: team.id });
  return client.get<TeamMember[]>(`/account/team-members?${query}`);
}

export function findTeamCandidates(client: Pick<ApiClient, "get">, teamId: string, search: string): Promise<TeamCandidate[]> {
  const query = new URLSearchParams({ teamId });
  if (search.trim()) query.set("search", search.trim());
  return client.get<TeamCandidate[]>(`/account/team-candidates?${query}`);
}

export function addTeamMember(client: Pick<ApiClient, "post">, teamId: string, userId: string): Promise<TeamMember> {
  return client.post<TeamMember>("/account/team-member", { teamId, userId });
}

/** Removes someone from the team. Naming the signed-in user leaves it. */
export function removeTeamMember(client: Pick<ApiClient, "del">, teamId: string, userId: string): Promise<void> {
  return client.del<void>(`/account/team-member?${new URLSearchParams({ teamId, userId })}`);
}

export function setTeamManager(
  client: Pick<ApiClient, "put">,
  teamId: string,
  userId: string,
  manager: boolean,
): Promise<TeamMember> {
  return client.put<TeamMember>("/account/team-manager", { teamId, userId, manager });
}

/** The translated sentence for a refused request, by its error code. */
export function teamErrorMessage(messages: Record<string, string>, error: unknown, fallback: string): string {
  return (error instanceof ApiError ? messages[error.code] : undefined) ?? fallback;
}
