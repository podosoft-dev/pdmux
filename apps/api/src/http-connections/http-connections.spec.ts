import { afterEach, describe, expect, it } from "bun:test";
import { AppException } from "../common/app-exception";
import { FakeRepository } from "../testing/fake-repository";
import type { HttpConnectionDto } from "./dto/http-connection.dto";
import { HttpConnection } from "./http-connection.entity";
import { checkedAddresses, createEgressSender, EgressError, isNonPublicAddress } from "./http-egress";
import { HttpConnectionsService } from "./http-connections.service";

const ORG = "org-a";
/** A server administrator signed in as a person. */
const PERSON = { user: { id: "u-1", role: "admin" } };

function input(overrides: Partial<HttpConnectionDto> = {}): HttpConnectionDto {
  return {
    name: "tracker",
    baseUrl: "https://tracker.example/api/",
    methods: ["GET", "POST"],
    headers: [{ name: "Authorization", value: "Bearer s3cret" }],
    ...overrides,
  } as HttpConnectionDto;
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof AppException) return error.code;
    throw error;
  }
  return "none";
}

describe("[TC-PDFLOW-030] HTTP connections are defined once and their secrets never come back", () => {
  it("creates, lists, edits and removes a connection; values are encrypted and never listed", async () => {
    const repository = new FakeRepository<HttpConnection>();
    const connections = new HttpConnectionsService(repository.asRepository());
    const created = await connections.create(ORG, input(), PERSON);
    expect(created).toMatchObject({ name: "tracker", baseUrl: "https://tracker.example/api", origin: "https://tracker.example", methods: ["GET", "POST"], headerNames: ["Authorization"], internal: false });
    expect(JSON.stringify(created)).not.toContain("s3cret");
    expect(JSON.stringify(await connections.list(ORG))).not.toContain("s3cret");
    // Stored encrypted: the row holds no plain value either.
    const row = (await repository.asRepository().find())[0];
    expect(row?.headerSecret).toBeString();
    expect(row?.headerSecret).not.toContain("s3cret");
    expect(await connections.list("org-b")).toEqual([]);
    expect(await connections.resolveById(ORG, created.id)).toMatchObject({ id: created.id, name: "tracker" });
    expect(await codeOf(connections.resolveById("org-b", created.id))).toBe("CONNECTION_NOT_FOUND");

    // An edit that names the header without a value keeps it, at the same address; a new header needs one.
    const edited = await connections.update(ORG, created.id, input({ methods: ["GET"], headers: [{ name: "Authorization" }, { name: "X-Team", value: "ops" }] }), PERSON);
    expect(edited).toMatchObject({ baseUrl: "https://tracker.example/api", methods: ["GET"], headerNames: ["Authorization", "X-Team"] });
    expect((await connections.resolve(ORG, "tracker"))?.headers).toEqual({ Authorization: "Bearer s3cret", "X-Team": "ops" });
    expect(await codeOf(connections.update(ORG, created.id, input({ headers: [{ name: "X-New" }] }), PERSON))).toBe("CONNECTION_INVALID");
    // The name is what workflows call it by.
    expect(await codeOf(connections.update(ORG, created.id, input({ name: "tracker2" }), PERSON))).toBe("CONNECTION_NAME_IMMUTABLE");
    expect(await codeOf(connections.create(ORG, input(), PERSON))).toBe("CONNECTION_NAME_TAKEN");
    expect(await codeOf(connections.update("org-b", created.id, input(), PERSON))).toBe("CONNECTION_NOT_FOUND");
    expect(await connections.resolve("org-b", "tracker")).toBeNull();

    expect(await connections.remove(ORG, created.id)).toEqual({ id: created.id, name: "tracker" });
    expect(await connections.resolve(ORG, "tracker")).toBeNull();
  });

  it("refuses what the settings form refuses, with the same codes", async () => {
    const connections = new HttpConnectionsService(new FakeRepository<HttpConnection>().asRepository());
    const problems = async (overrides: Partial<HttpConnectionDto>): Promise<unknown> => {
      try {
        await connections.create(ORG, input(overrides), PERSON);
      } catch (error: unknown) {
        if (error instanceof AppException) return (error.details as { problems: unknown }).problems;
        throw error;
      }
      return [];
    };
    expect(await problems({ baseUrl: "http://tracker.example" })).toEqual([{ field: "baseUrl", code: "CONNECTION_URL_INSECURE" }]);
    expect(await problems({ baseUrl: "http://10.0.0.5:8080", internal: true })).toEqual([]);
    expect(await problems({ headers: [{ name: "Host", value: "x" }] })).toEqual([{ field: "headers", code: "CONNECTION_HEADER_RESERVED" }]);
  });
});

describe("[TC-PDFLOW-032] a connection says which tracker it reaches", () => {
  it("keeps the kind, the Jira deployment and site, and gives them to the engine with the secrets", async () => {
    const repository = new FakeRepository<HttpConnection>();
    const connections = new HttpConnectionsService(repository.asRepository());
    const plain = await connections.create(ORG, input({ baseUrl: "https://api.github.com" }), PERSON);
    expect(plain).toMatchObject({ kind: "http", deployment: null, siteUrl: null });
    const jira = await connections.create(ORG, input({ name: "jira", baseUrl: "https://api.atlassian.com/ex/jira/c-1", methods: ["GET", "POST", "PUT"], kind: "jira", deployment: "cloud", siteUrl: "https://acme.atlassian.net/" }), PERSON);
    expect(jira).toMatchObject({ kind: "jira", deployment: "cloud", siteUrl: "https://acme.atlassian.net" });
    expect(await connections.resolve(ORG, "jira")).toMatchObject({ kind: "jira", deployment: "cloud", siteUrl: "https://acme.atlassian.net", headers: { Authorization: "Bearer s3cret" } });
    // A tracker needs every method its nodes use; settings of another kind are refused, not kept.
    expect(await codeOf(connections.create(ORG, input({ name: "gh", baseUrl: "https://api.github.com", kind: "github" }), PERSON))).toBe("CONNECTION_INVALID");
    expect(await codeOf(connections.create(ORG, input({ name: "gh", deployment: "cloud" }), PERSON))).toBe("CONNECTION_INVALID");
    // A plain connection becomes the tracker it always pointed at, keeping its saved header.
    const github = await connections.update(ORG, plain.id, input({ baseUrl: "https://api.github.com", methods: ["GET", "POST", "PATCH", "DELETE"], kind: "github", headers: [{ name: "Authorization" }] }), PERSON);
    expect(github).toMatchObject({ kind: "github", deployment: null, siteUrl: null });
    expect((await connections.resolve(ORG, "tracker"))?.headers).toEqual({ Authorization: "Bearer s3cret" });
  });

  it("keeps the kind, deployment and site when a replacement leaves them out", async () => {
    // A client from before kinds (a script that sets one header) sends the rest back as it read
    // it, without `kind`. Measured: that turned a Jira connection into a plain one.
    const repository = new FakeRepository<HttpConnection>();
    const connections = new HttpConnectionsService(repository.asRepository());
    const fields = { baseUrl: "https://api.atlassian.com/ex/jira/c-1", methods: ["GET", "POST", "PUT"] };
    const jira = await connections.create(ORG, input({ name: "jira", ...fields, kind: "jira", deployment: "cloud", siteUrl: "https://acme.atlassian.net" }), PERSON);
    const kept = await connections.update(ORG, jira.id, input({ name: "jira", ...fields, headers: [{ name: "Authorization", value: "Basic bmV3" }] }), PERSON);
    expect(kept).toMatchObject({ kind: "jira", deployment: "cloud", siteUrl: "https://acme.atlassian.net" });
    expect(await connections.resolve(ORG, "jira")).toMatchObject({ kind: "jira", headers: { Authorization: "Basic bmV3" } });
    // A tracker's rules still hold for what is kept: Jira without PUT is refused, not saved as it.
    expect(await codeOf(connections.update(ORG, jira.id, input({ name: "jira", ...fields, methods: ["GET", "POST"] }), PERSON))).toBe("CONNECTION_INVALID");
    // Saying the kind still changes it, and drops the other kind's settings.
    const plain = await connections.update(ORG, jira.id, input({ name: "jira", ...fields, kind: "http" }), PERSON);
    expect(plain).toMatchObject({ kind: "http", deployment: null, siteUrl: null });
  });
});

it("[TC-PDMCP-534] an IPv6 address that carries an IPv4 one is not public, in the old compatible form either", () => {
  for (const address of ["::7f00:1", "::a9fe:a9fe", "::10.0.0.7", "::5db8:d822", "::ffff:a9fe:a9fe", "64:ff9b::7f00:1", "2002:7f00:1::1", "fec0::1"]) {
    expect([address, isNonPublicAddress(address)]).toEqual([address, true]);
  }
  expect(isNonPublicAddress("0:0:0:1::7f00:1")).toBe(false);
});

it("[TC-PDMCP-534] an address of the NAT64 prefix is judged by the IPv4 one in it, and is the one the request goes to", async () => {
  for (const address of ["64:ff9b::7f00:1", "64:ff9b::10.0.0.7", "64:ff9b::a9fe:a9fe", "64:ff9b::c0a8:101", "64:ff9b::6440:1", "64:ff9b::", "64:ff9b:1::5db8:d822", "64:ff9b:1::a00:7"]) {
    expect([address, isNonPublicAddress(address)]).toEqual([address, true]);
  }
  for (const address of ["64:ff9b::5db8:d822", "64:ff9b::93.184.216.34", "64:FF9B:0:0:0:0:5DB8:D822"]) {
    expect([address, isNonPublicAddress(address)]).toEqual([address, false]);
  }
  const behindDns64 = { address: "64:ff9b::5db8:d822", family: 6 as const };
  expect(await checkedAddresses("tracker.example", false, async () => [behindDns64])).toEqual([behindDns64]);
  const mixed = checkedAddresses("tracker.example", false, async () => [behindDns64, { address: "64:ff9b::a00:7", family: 6 }]);
  expect(await mixed.catch((error: unknown) => error)).toMatchObject({ code: "HTTP_PRIVATE_ADDRESS" });
});

describe("[TC-PDFLOW-030] a request reaches only the public internet, unless its connection is internal", () => {
  const servers: Array<{ stop: (closeActive?: boolean) => void }> = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.stop(true);
  });

  it("counts loopback, private, link-local, mapped and reserved addresses as not public", () => {
    for (const address of ["127.0.0.1", "10.1.2.3", "172.25.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "198.18.0.1", "224.0.0.1", "::1", "::", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::a00:1", "2002:a00:1::", "2001:db8::1", "not-an-ip"]) {
      expect([address, isNonPublicAddress(address)]).toEqual([address, true]);
    }
    for (const address of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111", "2a00:1450:4001::200e"]) {
      expect([address, isNonPublicAddress(address)]).toEqual([address, false]);
    }
  });

  it("refuses a private answer before connecting, and an internal connection's timeout says what may have been sent", async () => {
    let hits = 0;
    const slow = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async () => { hits += 1; await Bun.sleep(2_000); return new Response("late"); } });
    servers.push(slow);
    const send = createEgressSender(async () => [{ address: "127.0.0.1", family: 4 }]);
    const request = { url: new URL(`http://tracker.invalid:${slow.port}/x`), method: "GET", headers: {}, timeoutMs: 300, maxBytes: 1024 };
    const refused = await send({ ...request, allowPrivate: false }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(EgressError);
    expect(refused).toMatchObject({ code: "HTTP_PRIVATE_ADDRESS", sent: false });
    expect(hits).toBe(0);
    const timedOut = await send({ ...request, allowPrivate: true }).catch((error: unknown) => error);
    expect(timedOut).toMatchObject({ code: "HTTP_TIMEOUT", sent: true });
    expect(hits).toBe(1);
    const refusedPort = await send({ ...request, url: new URL("http://tracker.invalid:1/x"), allowPrivate: true }).catch((error: unknown) => error);
    expect(refusedPort).toMatchObject({ code: "HTTP_CONNECT_FAILED", sent: false });
  });
});
