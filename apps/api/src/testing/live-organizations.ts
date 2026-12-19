import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { LIVE_ADMIN, until, type LiveApi, type LiveTerminal, type Who } from "./live-api";

/** A host with an agent, in an organization of its own or (without one) among the person's own. */
export interface Place { org: string; host: string; seen: string[] }

/** What the tests of leaving an organization do on a live API. */
export interface LiveOrganizations {
  owner: Who;
  ok(who: Who, method: string, path: string, body?: unknown): Promise<Record<string, unknown>>;
  open(who: Who, organizationId: string | null): Promise<unknown>;
  types(terminal: LiveTerminal, at: Place, text: string): Promise<boolean>;
  place(who: Who, inOrganization: boolean): Promise<Place>;
  /** Somebody new, a member of `org` with it open. */
  member(org: string): Promise<{ id: string; email: string; who: Who }>;
  remove(org: string, email: string): Promise<unknown>;
  setRole(org: string, userId: string, role: string): Promise<void>;
  /** Opens a terminal, opens a pane in it and types, and waits until that reached the host. */
  working(who: Who, at: Place): Promise<LiveTerminal>;
  /**
   * Puts the organization back into every session of the user, as a cleanup that failed or a write
   * that raced it would leave them. No route does this.
   */
  staleSession(userId: string, org: string): void;
}

/** People, organizations and terminals on a live API, for tests of what someone keeps when they leave. */
export async function liveOrganizations(api: LiveApi): Promise<LiveOrganizations> {
  let count = 0;
  let panes = 0;
  const owner = (await api.signIn(LIVE_ADMIN)).who;
  const ok = async (who: Who, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> => {
    const answer = await api.ask(who, method, path, body);
    if (answer.status >= 300 || answer.status === 0) throw new Error(`${method} ${path}: ${answer.status} ${answer.code}`);
    return answer.body;
  };
  const open = (who: Who, organizationId: string | null): Promise<unknown> =>
    ok(who, "POST", "/api/auth/organization/set-active", { organizationId });
  const types = async (terminal: LiveTerminal, at: Place, text: string): Promise<boolean> => {
    const termId = `t${++panes}`;
    const data = `${text}-${termId}`;
    terminal.send({ type: "open", termId, target: { kind: "session", session: "main", cols: 80, rows: 24 } });
    terminal.send({ type: "input", termId, data });
    return until(() => at.seen.includes(`input ${data}`), 1_000);
  };
  return {
    owner, ok, open, types,
    async place(who: Who, inOrganization: boolean): Promise<Place> {
      const name = `leave-${++count}`;
      const org = inOrganization ? String((await ok(owner, "POST", "/api/auth/organization/create", { name, slug: name })).id) : "";
      if (inOrganization) await open(who, org);
      const host = String((await ok(who, "POST", "/hosts", { label: name })).id);
      const token = (await ok(who, "POST", `/hosts/${host}/tokens`, { name })).token;
      return { org, host, seen: (await api.connectAgent(String(token))).seen };
    },
    async member(org: string): Promise<{ id: string; email: string; who: Who }> {
      const email = `leaver-${++count}@example.com`;
      const person = { ...(await api.signIn(email)), email };
      await ok(owner, "POST", "/account/org-member", { organizationId: org, userId: person.id, role: "member" });
      await open(person.who, org);
      return person;
    },
    remove: (org: string, email: string): Promise<unknown> =>
      ok(owner, "POST", "/api/auth/organization/remove-member", { organizationId: org, memberIdOrEmail: email }),
    async setRole(org: string, userId: string, role: string): Promise<void> {
      const full = await ok(owner, "GET", `/api/auth/organization/get-full-organization?organizationId=${org}`);
      const members = Array.isArray(full.members) ? full.members as Array<{ id: string; userId: string }> : [];
      const memberId = members.find((member) => member.userId === userId)?.id;
      if (!memberId) throw new Error(`no member ${userId} in ${org}`);
      await ok(owner, "POST", "/api/auth/organization/update-member-role", { organizationId: org, memberId, role });
    },
    async working(who: Who, at: Place): Promise<LiveTerminal> {
      const terminal = await api.openTerminal(who, at.host);
      expect(terminal.opened).toBe(true);
      expect(await types(terminal, at, "first")).toBe(true);
      return terminal;
    },
    staleSession(userId: string, org: string): void {
      const db = new Database(api.databaseFile);
      try {
        // The server writes this file while the test runs. Without a busy timeout this connection gives up
        // at the first lock it meets (SQLITE_BUSY) instead of waiting the moment the server holds it.
        // One autocommit statement takes its write lock first, so the timeout covers it.
        db.run("PRAGMA busy_timeout = 5000");
        const { changes } = db.query(`UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?`).run(org, userId);
        expect(changes).toBeGreaterThan(0);
      } finally { db.close(); }
    },
  };
}
