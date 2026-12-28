import { describe, expect, it } from "vitest";

import { identityPictureMap } from "../src/lib/dashboard/identity-pictures";
import { load } from "../src/routes/(shell)/+layout.server";

const HOST = { id: "h1", label: "build-01" };

async function read(icons: () => Response): Promise<{ identityIcons: unknown; hosts: unknown }> {
  const fetch = async (path: string): Promise<Response> => {
    if (path === "/api/identity-icons") return icons();
    return Response.json(path === "/api/hosts" ? [HOST] : {});
  };
  return (await load({
    locals: { user: { id: "u1", twoFactorEnabled: true }, backendAvailable: true },
    url: new URL("http://localhost/"),
    fetch,
    request: new Request("http://localhost/"),
    cookies: { get: () => undefined },
  } as never)) as never;
}

describe("the icon list the shell loads", () => {
  it("[TC-PDHOST-148] is passed on as it was read", async () => {
    const ref = { key: "ubuntu", theme: "light", imageId: "u1" };
    expect((await read(() => Response.json({ icons: [ref] }))).identityIcons).toEqual([ref]);
  });

  it.each([
    ["the server refuses", () => new Response("", { status: 503 })],
    ["the request fails", () => { throw new TypeError("fetch failed"); }],
    ["the answer is no JSON", () => new Response("<html>")],
    ["the answer has no list", () => Response.json({})],
  ])("[TC-PDHOST-148] is empty, and the page still loads, when %s", async (_name, icons: () => Response) => {
    const data = await read(icons);
    expect(data.identityIcons).toEqual([]);
    expect(data.hosts).toEqual([HOST]);
  });
});

describe("the icon list in the desktop app", () => {
  const LOCAL = { key: "ubuntu", theme: "light", imageId: "local" };
  const REMOTE = { key: "ubuntu", theme: "light", imageId: "remote" };

  async function open(status: unknown, server: () => Response): Promise<{ identityIcons: unknown; identityIconSource: string; hosts: unknown }> {
    const fetch = async (path: string): Promise<Response> => {
      if (path === "/api/desktop/status") return Response.json(status);
      if (path === "/api/identity-icons") return Response.json({ icons: [LOCAL] });
      if (path === "/api/desktop/server/identity-icons") return server();
      return Response.json(path === "/api/hosts" ? [HOST] : {});
    };
    return (await load({
      locals: { user: { id: "u1", twoFactorEnabled: true }, backendAvailable: true },
      url: new URL("http://localhost/"),
      fetch,
      request: new Request("http://localhost/"),
      cookies: { get: () => undefined },
    } as never)) as never;
  }

  it("[TC-PDHOST-153] is the server's while the app is signed in to one, with its pictures read the same way", async () => {
    const data = await open({ local: true, connected: true }, () => Response.json({ icons: [REMOTE] }));
    expect(data.identityIcons).toEqual([REMOTE]);
    expect(identityPictureMap([REMOTE] as never, data.identityIconSource as never).get("ubuntu")).toEqual({ light: "/api/desktop/server/identity-icons/ubuntu/light/remote" });
  });

  it.each([
    ["the app is signed in to no server", { local: true, connected: false }],
    ["this is a server", { local: false }],
  ])("[TC-PDHOST-153] is this computer's own when %s", async (_name, status) => {
    const data = await open(status, () => { throw new Error("asked"); });
    expect(data.identityIcons).toEqual([LOCAL]);
    expect(identityPictureMap([LOCAL] as never, data.identityIconSource as never).get("ubuntu")).toEqual({ light: "/api/identity-icons/ubuntu/light/local" });
  });

  it.each([
    ["is away", () => new Response("", { status: 503 })],
    ["knows no pictures", () => new Response("", { status: 404 })],
  ])("[TC-PDHOST-154] is empty, not this computer's, when the server %s", async (_name, server: () => Response) => {
    const data = await open({ local: true, connected: true }, server);
    expect(data.identityIcons).toEqual([]);
    expect(data.hosts).toEqual([HOST]);
  });
});
