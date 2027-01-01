import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AppException } from "@podosoft/podokit-contracts";
import type { DataSource } from "typeorm";
import type { AuthSession } from "../auth/auth.service";
import { createAppDataSource, createDataSourceOptions } from "../database/app-data-source";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import { DesktopRecord } from "./desktop-record.entity";
import { DesktopService } from "./desktop.service";

/**
 * The desktop's sync with team sharing on: the sync list is the one scope the session acts in, as before, so a host
 * shared to the person's team is never exported to the desktop as a local host, never claimed, and never changed.
 */

const SHARED = "00000000-0000-4000-8000-0000000000a1";
const MINE = "00000000-0000-4000-8000-0000000000a2";
const ORG_BOX = "00000000-0000-4000-8000-0000000000a3";
/** Each scope's hosts; the owner's host is shared to the member's team (the decision's rows are not the desktop's). */
const HOSTS: Record<string, { id: string; label: string; enabled: boolean; sortOrder: number }[]> = {
  "personal:owner": [{ id: SHARED, label: "owner-box", enabled: true, sortOrder: 0 }],
  "personal:member": [{ id: MINE, label: "my-box", enabled: true, sortOrder: 0 }],
  "org-1": [{ id: ORG_BOX, label: "org-box", enabled: true, sortOrder: 0 }],
};

let source: DataSource;
let writes: string[];
let service: DesktopService;

const member = (activeOrganizationId?: string): AuthSession =>
  ({ user: { id: "member", role: "admin" }, session: activeOrganizationId ? { activeOrganizationId } : {} }) as unknown as AuthSession;
const listed = (scope: string) => HOSTS[scope] ?? [];
const found = (scope: string, id: string) => {
  const host = listed(scope).find((row) => row.id === id);
  if (!host) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
  return host;
};

beforeEach(async () => {
  source = createAppDataSource(createDataSourceOptions({ DATABASE_PROVIDER: "sqlite", DATABASE_URL: "sqlite://:memory:" }));
  await source.initialize();
  writes = [];
  const pdmux = {
    hosts: {
      list: async (scope: string) => listed(scope),
      get: async (scope: string, id: string) => found(scope, id),
      update: async (scope: string, id: string) => { writes.push(`update ${scope} ${id}`); return found(scope, id); },
      remove: async (scope: string, id: string) => { writes.push(`remove ${scope} ${id}`); return found(scope, id); },
      create: async (scope: string) => { writes.push(`create ${scope}`); return { id: crypto.randomUUID() }; },
    },
    hostServices: { list: async () => [] },
    hostGitRoots: { list: async () => [] },
    prefs: { readAccount: async () => ({ layouts: [], hostPrefs: {} }) },
  } as unknown as PdmuxServices;
  service = new DesktopService(pdmux, source.getRepository(DesktopRecord));
});
afterEach(async () => { if (source.isInitialized) await source.destroy(); });

const sync = (session: AuthSession, changes: unknown[] = []) =>
  service.sync(session, { version: 1, deviceId: "11111111-1111-4111-8111-111111111111", name: "Desktop", changes });
const hostIdsOf = (result: Awaited<ReturnType<typeof sync>>): string[] =>
  result.records.filter((record) => record.kind === "host").map((record) => record.key.slice(record.key.lastIndexOf(":") + 1));

describe("the desktop's sync with a host shared to the person's team", () => {
  it("[TC-PDTEAM-071] a sync exports no shared host, cannot claim or delete it, and leaves its row as it was", async () => {
    expect(hostIdsOf(await sync(member()))).toEqual([MINE]);
    // Claiming the shared host as the server's own record, then deleting it: both refused, nothing written.
    const refusal = async (value: unknown): Promise<unknown> => sync(member(), [{ key: `host:server:${SHARED}`, kind: "host", origin: "server", value, base: null }])
      .then(() => null, (error: unknown) => (error instanceof AppException ? [error.statusCode, error.code] : error));
    expect(await refusal({ label: "taken", enabled: false, sortOrder: 0 })).toEqual([403, "DESKTOP_RECORD_INVALID"]);
    expect(await refusal(null)).toEqual([403, "DESKTOP_RECORD_INVALID"]);
    expect(writes).toEqual([]);
    expect(hostIdsOf(await sync(member()))).toEqual([MINE]);
    expect(await source.getRepository(DesktopRecord).find({ where: { hostId: SHARED } })).toEqual([]);
  });

  it("[TC-PDTEAM-072] switching to an organization on the desktop lists that organization's hosts and still no shared host", async () => {
    expect(hostIdsOf(await sync(member("org-1")))).toEqual([ORG_BOX]);
    expect(hostIdsOf(await sync(member()))).toEqual([MINE]);
    expect(writes).toEqual([]);
  });
});
