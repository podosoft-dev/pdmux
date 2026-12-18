import { describe, expect, it, mock } from "bun:test";
import { AppException } from "@podosoft/podokit-contracts";
import { Elysia } from "elysia";
import type { AuthSession } from "../auth/auth.service";
import type { AppContext } from "../core/services";
import { ServiceRegistry } from "../core/services";
import { pdmuxHttpPlugin } from "../pdmux/pdmux.http";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { IDS, person, world } from "./access.spec";

interface TestApplication {
  handle(request: Request): Response | Promise<Response>;
}

/** `GET /hosts/:hostId` behind the real decision, over fake hosts, shares and memberships. */
function application(access: ReturnType<typeof world>["access"], as: AuthSession): { app: TestApplication; getView: ReturnType<typeof mock> } {
  const getView = mock(async (scope: string, hostId: string) => {
    if (scope === "personal:owner" && (hostId === IDS.shared || hostId === IDS.unshared)) return { id: hostId, label: "owner-box", services: [] };
    if (scope === "personal:viewer" && hostId === IDS.own) return { id: hostId, label: "my-box", services: [] };
    throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
  });
  const pdmux = {
    database: { assertReady: (): void => undefined },
    auth: { requireSession: mock(async () => as), requireAdmin: mock(async () => as), session: mock(async () => as) },
    audit: { recordRequest: mock(async () => undefined) },
    access,
    hosts: { getView },
  } as unknown as PdmuxServices;
  const services = new ServiceRegistry();
  services.register(PDMUX, pdmux);
  const app = new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof AppException) {
        set.status = error.statusCode;
        return { success: false, error: { code: error.code, message: error.message, statusCode: error.statusCode } };
      }
      return undefined;
    })
    .use(pdmuxHttpPlugin({ services } as AppContext));
  return { app, getView };
}

async function answer(app: TestApplication, hostId: string): Promise<{ status: number; body: string; headers: [string, string][] }> {
  const response = await app.handle(new Request(`http://localhost/hosts/${hostId}`));
  return { status: response.status, body: await response.text(), headers: [...response.headers.entries()].sort() };
}

const viewer = person("viewer") as AuthSession;

describe("GET /hosts/:hostId through the access decision", () => {
  it("[TC-PDTEAM-002] with the switch off a shared host answers exactly as a host that does not exist", async () => {
    const { app, getView } = application(world({ enabled: false }).access, viewer);
    const shared = await answer(app, IDS.shared);
    expect(shared.status).toBe(404);
    expect(shared).toEqual(await answer(app, IDS.missing));
    expect(getView).not.toHaveBeenCalled();
    // The caller's own host is unchanged by the switch.
    expect((await answer(app, IDS.own)).status).toBe(200);
  });

  it("[TC-PDTEAM-008][TC-PDTEAM-015] the same share with the switch on answers 200, read in the owner's scope", async () => {
    const { app, getView } = application(world({ enabled: true }).access, viewer);
    const shared = await answer(app, IDS.shared);
    expect(shared.status).toBe(200);
    expect(JSON.parse(shared.body)).toMatchObject({ id: IDS.shared, label: "owner-box" });
    expect(getView).toHaveBeenCalledWith("personal:owner", IDS.shared);
    expect(getView).not.toHaveBeenCalledWith("personal:viewer", IDS.shared);
  });

  it("[TC-PDTEAM-016] unshared, another team's, a left team and no such host: status, body and headers are one 404", async () => {
    const missing = await answer(application(world().access, viewer).app, IDS.missing);
    expect(missing.status).toBe(404);
    expect(await answer(application(world().access, viewer).app, IDS.unshared)).toEqual(missing);
    expect(await answer(application(world().access, person("stranger") as AuthSession).app, IDS.shared)).toEqual(missing);
    expect(await answer(application(world({ teams: { viewer: [], owner: ["t1"] } }).access, viewer).app, IDS.shared)).toEqual(missing);
  });
});
