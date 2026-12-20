/** What a pane in its own window knows of the two switches above a session's own: the server's, and the organization's pause. */
import { describe, expect, it } from "vitest";
import { load } from "../src/routes/terminal/+page.server";

const HOST = "22222222-3333-4444-8555-666666666666";
const MINE = [{ id: HOST, label: "box", sharing: { origin: "organization" } }];

async function gates(answers: { hosts?: unknown; flags?: unknown; fleet?: unknown }): Promise<unknown> {
  const given: Record<string, unknown> = { "/api/hosts": answers.hosts, "/api/account/capabilities": answers.flags, "/api/fleet/settings": answers.fleet, [`/api/hosts/${HOST}`]: { id: HOST, label: "box" } };
  const fetch = async (input: RequestInfo | URL): Promise<Response> => (given[String(input)] === undefined ? new Response("", { status: 404 }) : Response.json(given[String(input)]));
  const event = { locals: { user: { id: "viewer" }, backendAvailable: true }, url: new URL(`http://localhost/terminal?host=${HOST}&kind=attach&session=app`), fetch };
  return ((await load(event as unknown as Parameters<typeof load>[0])) as unknown as { gates: unknown }).gates;
}

describe("[TC-PDWEB-543] a pane in its own window knows what stops automated input", () => {
  it("reads the server's switch and the organization's pause", async () => {
    expect(await gates({ hosts: MINE, flags: { appFlags: { automationEnabled: false } }, fleet: { automationPaused: true } })).toEqual({ enabled: false, paused: true });
    expect(await gates({ hosts: MINE, flags: { appFlags: { automationEnabled: true } }, fleet: { automationPaused: false } })).toEqual({ enabled: true, paused: false });
  });

  it("says nothing of what was not answered, nor of the pause for a host that another organization's team shares", async () => {
    expect(await gates({ hosts: MINE })).toEqual({});
    const team = [{ id: HOST, label: "box", sharing: { origin: "team", share: { teamId: "t1", teamName: "Red", level: "operate" } } }];
    expect(await gates({ hosts: team, flags: { appFlags: { automationEnabled: true } }, fleet: { automationPaused: true } })).toEqual({ enabled: true });
    expect(await gates({ flags: { appFlags: { automationEnabled: true } }, fleet: { automationPaused: true } })).toEqual({ enabled: true });
  });
});
