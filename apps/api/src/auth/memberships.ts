import type { EventBus } from "@podosoft/podokit-runtime";
import type { SQL } from "bun";
import type { ServiceKey } from "../core/services";
import { readOrganizationRoles } from "./org-members";
import { readTeamAccess } from "./org-teams";

const KINDS = [
  "member-added",
  /** Removed or left. It ends the user's teams in the organization as well. */
  "member-removed",
  "member-role-changed",
  "organization-deleted",
  "team-member-added",
  "team-member-removed",
  /** Someone in the team became its manager, or an ordinary member again. */
  "team-manager-changed",
  "team-deleted",
] as const;

export type MembershipChangeKind = (typeof KINDS)[number];

export interface MembershipChange {
  kind: MembershipChangeKind;
  organizationId: string;
  /** The team of a `team-*` change. */
  teamId?: string;
  /** Whose membership changed. Not set when a whole team or organization was deleted. */
  userId?: string;
}

export type MembershipListener = (change: MembershipChange) => void | Promise<void>;

/** A team a user is in. */
export interface TeamMembership {
  teamId: string;
  name: string;
  organizationId: string;
  /** Whether the user manages the team's members. */
  manager: boolean;
}

/**
 * Who belongs to which organization and team right now. Every answer is read
 * from the database, so it already includes a change made a moment ago on
 * another replica.
 */
export interface Memberships {
  /** The user's roles in an organization, or null when they are not a member of it. */
  organizationRoles(userId: string, organizationId: string): Promise<string[] | null>;
  /** Every team the user is in, across organizations. */
  teams(userId: string): Promise<TeamMembership[]>;
  /**
   * Whether the user may add and remove the team's members: a manager of the
   * team, or an owner, admin, or manager of its organization.
   */
  canManageTeam(userId: string, teamId: string): Promise<boolean>;
  /**
   * Calls `listener` after each change, and returns a function that stops it.
   * Changes made on other replicas arrive through the events provider when one
   * is installed. Delivery is best effort: a listener that ends access, such as
   * one closing sockets, also needs a periodic check of its own.
   */
  onChange(listener: MembershipListener): () => void;
}

/** Resolve with `services.resolve(MEMBERSHIPS)`. */
export const MEMBERSHIPS = Symbol("memberships") as ServiceKey<Memberships>;

export const MEMBERSHIPS_CHANGED_TOPIC = "memberships.changed";

export interface MembershipChanges {
  subscribe(listener: MembershipListener): () => void;
  /** Delivers the changes other processes publish to this process's listeners. */
  listen(events: EventBus): Promise<void>;
  /** Tells this process's listeners, and the other processes over the events provider. Never throws or waits. */
  publish(change: MembershipChange): void;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** The change in a message from another process, or null when it is this process's own or not a change. */
function changeFrom(event: unknown, origin: string): MembershipChange | null {
  if (typeof event !== "object" || event === null) return null;
  const message = event as { origin?: unknown; change?: unknown };
  if (message.origin === origin || typeof message.change !== "object" || message.change === null) return null;
  const { kind, organizationId, teamId, userId } = message.change as Record<string, unknown>;
  const known = KINDS.find((name) => name === kind);
  if (!known || !text(organizationId)) return null;
  return { kind: known, organizationId, ...(text(teamId) ? { teamId } : {}), ...(text(userId) ? { userId } : {}) };
}

export function createMembershipChanges(): MembershipChanges {
  const origin = crypto.randomUUID();
  const listeners = new Set<MembershipListener>();
  let bus: EventBus | undefined;

  const report = (message: string, error: unknown): void =>
    console.error(`[memberships] ${message}:`, error instanceof Error ? error.message : error);

  const notify = (change: MembershipChange): void => {
    for (const listener of [...listeners]) {
      void (async () => listener(change))().catch((error: unknown) => report("a change listener failed", error));
    }
  };

  return {
    subscribe(listener) {
      // A wrapper per call, so subscribing one function twice gives two subscriptions.
      const entry: MembershipListener = (change) => listener(change);
      listeners.add(entry);
      return () => void listeners.delete(entry);
    },
    async listen(events) {
      await events.subscribe(MEMBERSHIPS_CHANGED_TOPIC, (event) => {
        const change = changeFrom(event, origin);
        if (change) notify(change);
      });
      bus = events;
    },
    publish(change) {
      notify(change);
      const events = bus;
      if (!events) return;
      void (async () => events.publish(MEMBERSHIPS_CHANGED_TOPIC, { origin, change }))()
        .catch((error: unknown) => report("could not publish a change to other replicas", error));
    },
  };
}

/** This process's changes. `auth.ts` publishes them from its organization hooks. */
export const membershipChanges = createMembershipChanges();

export function createMemberships(sql: SQL, changes: MembershipChanges): Memberships {
  return {
    organizationRoles: (userId, organizationId) => readOrganizationRoles(sql, userId, organizationId),
    // A team counts only with a membership in its organization, whatever rows are left.
    teams: async (userId) => {
      const rows = await sql<Array<Omit<TeamMembership, "manager"> & { manager: number }>>`
        SELECT t."id" AS "teamId", t."name", t."organizationId",
          CASE WHEN mgr."teamMemberId" IS NULL THEN 0 ELSE 1 END AS "manager"
        FROM "teamMember" tm
        JOIN "team" t ON t."id" = tm."teamId"
        JOIN "member" m ON m."organizationId" = t."organizationId" AND m."userId" = tm."userId"
        LEFT JOIN "team_manager" mgr ON mgr."teamMemberId" = tm."id"
        WHERE tm."userId" = ${userId}
        ORDER BY t."name", t."id"
      `;
      return rows.map((row) => ({ ...row, manager: row.manager === 1 }));
    },
    canManageTeam: async (userId, teamId) => (await readTeamAccess(sql, userId, teamId))?.canManageMembers ?? false,
    onChange: (listener) => changes.subscribe(listener),
  };
}
