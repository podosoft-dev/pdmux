import { describe, expect, it } from "vitest";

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
