import { ApiError } from "@podosoft/podokit-api-client";
import {
  HOST_SHARE_LEVELS,
  WORKFLOW_SHARE_LEVELS,
  type ShareLevel,
  type ShareRecord,
  type ShareResourceType,
  type SharedSession,
} from "@pdmux/protocol/shares";

/** One share as `/shares` answers it: the record and the names to show with it. */
export type ShareView = ShareRecord & { label: string | null; teamName: string | null; grantedByName: string | null };

/** The caller's personal hosts and workflows, from `GET /shares/resources`. */
export type ShareableResources = { hosts: { id: string; label: string }[]; workflows: { id: string; name: string }[] };

/** What the level picker offers: not shared, or a level. */
export type ShareChoice = "none" | ShareLevel;

/** One of my own resources in the Sharing tab, with what I share it at with this team. */
export type MyResourceRow = {
  key: string;
  resourceType: ShareResourceType;
  hostId: string | null;
  sessionKey: string | null;
  workflowId: string | null;
  name: string;
  /** My share of it with this team; null when it is not shared. */
  share: ShareView | null;
};

/** The request one choice in the level picker sends. */
export type ShareRequest =
  | { method: "post"; path: "/shares"; body: Record<string, unknown> }
  | { method: "patch"; path: string; body: Record<string, unknown> }
  | { method: "del"; path: string };

/** Why the API refused a share, as a key of the `teamShares.errors` copy. */
export type ShareErrorKey = "confirmationRequired" | "ownerOnly" | "levelTooLow" | "viewUnsupported" | "invalid" | "failed";

const ERROR_KEYS: Readonly<Record<string, ShareErrorKey>> = {
  SHARE_CONFIRMATION_REQUIRED: "confirmationRequired",
  SHARE_OWNER_ONLY: "ownerOnly",
  SHARE_LEVEL_TOO_LOW: "levelTooLow",
  TERMINAL_VIEW_UNSUPPORTED: "viewUnsupported",
  VALIDATION_ERROR: "invalid",
};

export function shareErrorKey(error: unknown): ShareErrorKey {
  return error instanceof ApiError ? ERROR_KEYS[error.code] ?? "failed" : "failed";
}

/** The levels a resource can be shared at, after "not shared". A workflow is viewed or run; the others viewed or operated. */
export function levelChoices(resourceType: ShareResourceType): ShareChoice[] {
  return ["none", ...(resourceType === "workflow" ? WORKFLOW_SHARE_LEVELS : HOST_SHARE_LEVELS)];
}

/** Operating a host or a session gives that OS account's shell, so it is confirmed every time it is chosen. */
export function needsConfirmation(resourceType: ShareResourceType, choice: ShareChoice): boolean {
  return choice === "operate" && resourceType !== "workflow";
}

function sameResource(share: ShareView, row: Pick<MyResourceRow, "resourceType" | "hostId" | "sessionKey" | "workflowId">): boolean {
  if (share.resourceType !== row.resourceType) return false;
  if (row.resourceType === "workflow") return share.workflowId === row.workflowId;
  if (share.hostId !== row.hostId) return false;
  return row.resourceType === "host" || share.sessionKey === row.sessionKey;
}

/** A native session on one of my hosts: the only kind of session a share can name on its own (tmux ids change on restart). */
export type NativeSession = { hostId: string; sessionKey: string; name: string };

type ListedHost = { id: string; label: string; sessions?: readonly { name: string; backend?: string; sessionId?: string }[] };

/**
 * The native sessions running now on my own hosts, from the host list (`GET /hosts`). `GET
 * /shares/resources` names my hosts but not their sessions, so this is where a session to share comes from.
 */
export function nativeSessions(hosts: readonly ListedHost[], resources: ShareableResources): NativeSession[] {
  const own = new Set(resources.hosts.map((host) => host.id));
  return hosts
    .filter((host) => own.has(host.id))
    .flatMap((host) =>
      (host.sessions ?? [])
        .filter((session): session is { name: string; backend: string; sessionId: string } => session.backend === "native" && typeof session.sessionId === "string" && session.sessionId !== "")
        .map((session) => ({ hostId: host.id, sessionKey: session.sessionId, name: `${host.label} · ${session.name}` })),
    );
}

/**
 * The names of the native sessions I can see, by `hostId:sessionKey`: the ones my host list reports (mine,
 * and hosts a team shares with me whole), then the ones a team shares with me on their own.
 */
export function sessionNames(
  hosts: readonly ListedHost[],
  shared: readonly Pick<SharedSession, "hostId" | "sessionKey" | "name">[],
): Map<string, string> {
  const names = new Map<string, string>();
  for (const host of hosts) {
    for (const session of host.sessions ?? []) {
      if (session.backend === "native" && session.sessionId) names.set(`${host.id}:${session.sessionId}`, session.name);
    }
  }
  for (const session of shared) {
    if (session.name && !names.has(`${session.hostId}:${session.sessionKey}`)) names.set(`${session.hostId}:${session.sessionKey}`, session.name);
  }
  return names;
}

/**
 * A shared resource as the Sharing tab's tables show it. A session is its name, or `fallback` with the
 * first 8 characters of its id when no list names it (it ended, or its host is away), with its host's
 * name under it; never the whole id. Hosts and workflows are their own name.
 */
export function shareResourceText(
  share: { resourceType: ShareResourceType; hostId: string | null; sessionKey: string | null; label: string | null },
  names: ReadonlyMap<string, string>,
  fallback: (idPrefix: string) => string,
): { name: string; detail: string | null } {
  if (share.resourceType !== "session" || !share.sessionKey) return { name: share.label ?? "", detail: null };
  const name = names.get(`${share.hostId ?? ""}:${share.sessionKey}`) ?? fallback(share.sessionKey.slice(0, 8));
  return { name, detail: share.label };
}

/**
 * My hosts, my native sessions (running now, and any I already share with this team that are not
 * running), and my workflows, each with my share of it with this team.
 */
export function myResourceRows(resources: ShareableResources, mine: readonly ShareView[], teamId: string, running: readonly NativeSession[] = []): MyResourceRow[] {
  const ours = mine.filter((share) => share.teamId === teamId);
  const shareOf = (row: Omit<MyResourceRow, "share" | "key" | "name">) => ours.find((share) => sameResource(share, row)) ?? null;
  const hosts = resources.hosts.map(({ id, label }): MyResourceRow => {
    const target = { resourceType: "host" as const, hostId: id, sessionKey: null, workflowId: null };
    return { key: `host:${id}`, name: label, ...target, share: shareOf(target) };
  });
  const listed = running.map(({ hostId, sessionKey, name }): MyResourceRow => {
    const target = { resourceType: "session" as const, hostId, sessionKey, workflowId: null };
    return { key: `session:${hostId}:${sessionKey}`, name, ...target, share: shareOf(target) };
  });
  const listedKeys = new Set(listed.map((row) => row.key));
  const sharedOnly = ours
    .filter((share) => share.resourceType === "session" && share.hostId && share.sessionKey)
    .map((share): MyResourceRow => ({
      key: `session:${share.hostId}:${share.sessionKey}`,
      resourceType: "session",
      hostId: share.hostId,
      sessionKey: share.sessionKey,
      workflowId: null,
      name: share.label ?? share.sessionKey ?? "",
      share,
    }))
    .filter((row) => !listedKeys.has(row.key));
  const workflows = resources.workflows.map(({ id, name }): MyResourceRow => {
    const target = { resourceType: "workflow" as const, hostId: null, sessionKey: null, workflowId: id };
    return { key: `workflow:${id}`, name, ...target, share: shareOf(target) };
  });
  return [...hosts, ...listed, ...sharedOnly, ...workflows];
}

export function currentChoice(row: Pick<MyResourceRow, "share">): ShareChoice {
  return row.share?.level ?? "none";
}

/**
 * What choosing a level sends: nothing when it is the level already saved, a revoke for "not shared",
 * a new share or a level change otherwise. `confirmed` is the person's answer to the operate confirm.
 */
export function shareRequest(row: MyResourceRow, teamId: string, choice: ShareChoice, confirmed = false): ShareRequest | null {
  if (choice === currentChoice(row)) return null;
  const confirm = needsConfirmation(row.resourceType, choice) ? { confirmOperate: confirmed } : {};
  if (choice === "none") return row.share ? { method: "del", path: `/shares/${row.share.id}` } : null;
  if (row.share) return { method: "patch", path: `/shares/${row.share.id}`, body: { level: choice, ...confirm } };
  const target =
    row.resourceType === "workflow"
      ? { resourceType: "workflow", workflowId: row.workflowId }
      : row.resourceType === "session"
        ? { resourceType: "session", hostId: row.hostId, sessionKey: row.sessionKey }
        : { resourceType: "host", hostId: row.hostId };
  return { method: "post", path: "/shares", body: { ...target, teamId, level: choice, ...confirm } };
}

/** The owner of a share may revoke it; so may a manager of the team it is shared with. */
export function canRevoke(share: Pick<ShareView, "grantedBy">, userId: string, canManage: boolean): boolean {
  return share.grantedBy === userId || canManage;
}
