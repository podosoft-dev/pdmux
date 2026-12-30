import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:tls";
import type { AddressInfo } from "node:net";
import { AppException } from "../common/app-exception";
import { createEgressSender, type AddressResolver, type EgressSender } from "../http-connections/http-egress";
import { ProxmoxClient } from "./proxmox/proxmox.client";
import { fetchWithin, scopeReachesInside } from "./provider-reach";
import { providerInput, vmHarness } from "./testing/vm-harness";
import type { HostEvents } from "../pdmux/host-events";
import { VmOperationsService } from "./vm-operations.service";
import { defaultDriverFactory, VmProvidersService } from "./vm-providers.service";

/** Where a VM provider may be: a provider that listens inside this machine, and who gets a connection to it. */

const NAME = "pve.example.test";
const PUBLIC = "93.184.216.34";
let folder: string;
let ca: string;
let otherCa: string;
let inside: Server;
let port: number;
/** Every connection, a failed handshake included, and what was asked over them. */
let connections = 0;
let asked: string[] = [];
let answer = JSON.stringify({ data: { version: "9.2.21" } });
let encoding = "";

function certificate(name: string, names: string): { key: string; cert: string } {
  const [key, cert] = [join(folder, `${name}.key`), join(folder, `${name}.pem`)];
  const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", `/CN=${name}`, "-addext", `subjectAltName=${names}`, "-keyout", key, "-out", cert], { stderr: "pipe" });
  if (made.exitCode !== 0) throw new Error(made.stderr.toString());
  return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
}

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "provider-reach-"));
  const own = certificate("own", `DNS:${NAME},DNS:localhost,IP:127.0.0.1`);
  ca = own.cert;
  otherCa = certificate("other", `DNS:${NAME}`).cert;
  inside = createServer(own, (socket) => {
    socket.on("error", () => undefined);
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk.toString();
      if (!text.includes("\r\n\r\n")) return;
      asked.push(text);
      text = "";
      socket.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n${encoding}content-length: ${Buffer.byteLength(answer)}\r\nconnection: close\r\n\r\n${answer}`);
    });
  });
  inside.on("connection", () => { connections += 1; });
  inside.on("tlsClientError", () => undefined);
  await new Promise<void>((ready) => { inside.listen(0, "127.0.0.1", ready); });
  port = (inside.address() as AddressInfo).port;
});
afterAll(() => {
  inside.close();
  rmSync(folder, { recursive: true, force: true });
});
beforeEach(() => { connections = 0; asked = []; encoding = ""; answer = JSON.stringify({ data: { version: "9.2.21" } }); });

async function code(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(() => null, (cause: unknown) => cause);
  if (error instanceof AppException) return error.code;
  throw error ?? new Error("expected a refusal");
}

/** The service as the server builds it, with one administrator. */
function service() {
  const harness = vmHarness();
  const admins = new Set(["boss"]);
  const providers = new VmProvidersService(harness.providerRows.asRepository(), harness.machineRows.asRepository(), defaultDriverFactory,
    (organizationId) => scopeReachesInside(organizationId, async (userId) => admins.has(userId)));
  const operations = new VmOperationsService(harness.machineRows.asRepository(), providers, { publish: () => undefined } as unknown as HostEvents);
  return { providers, admins, operations, machines: harness.machineRows, rows: harness.providerRows.rows };
}
const at = (host: string) => providerInput({ baseUrl: `https://${host}:${port}`, caCertificate: ca });
const PRIVATE = "VM_PROVIDER_ADDRESS_PRIVATE";

describe("a VM provider inside the server's network", () => {
  it("[TC-PDVM-051] is refused to a person who is no administrator, however the address is written, before a connection", async () => {
    const { providers, rows } = service();
    for (const host of ["127.0.0.1", "localhost", "127.1", "2130706433", "0x7f.0.0.1", "0177.0.0.1"]) {
      expect([host, await code(providers.create("personal:member", at(host)))]).toEqual([host, PRIVATE]);
      expect([host, await code(providers.tried("personal:member", at(host)))]).toEqual([host, PRIVATE]);
    }
    expect([rows.length, connections]).toEqual([0, 0]);
  });

  it("[TC-PDVM-051] is not reached through one that is stored either: a change, a test, its catalogue, its machines, another secret", async () => {
    const { providers, admins } = service();
    admins.add("member");
    const { id } = await providers.create("personal:member", at("127.0.0.1"));
    expect(connections).toBe(1);
    admins.delete("member");
    const scope = "personal:member";
    const driver = providers.driver(await providers.row(scope, id));
    const ref = { node: "n1", vmid: 500 };
    expect(await code(providers.update(scope, id, { baseUrl: `https://localhost:${port}`, tokenSecret: "another" }))).toBe(PRIVATE);
    expect((await providers.test(scope, id)).lastErrorCode).toBe(PRIVATE);
    expect(await code(providers.discover(scope, id))).toBe(PRIVATE);
    expect(await code(driver.list())).toBe(PRIVATE);
    expect(await code(driver.status(ref))).toBe(PRIVATE);
    expect(await code(driver.power(ref, "start"))).toBe(PRIVATE);
    expect(await code(providers.triedSecret(scope, id, "another", () => null))).toBe(PRIVATE);
    expect([(await providers.row(scope, id)).config.baseUrl, connections]).toEqual([`https://127.0.0.1:${port}`, 1]);
  });

  it("[TC-PDVM-053] the card of a provider that stopped answering says why, and no longer once it answers again", async () => {
    const { providers, admins, operations, machines } = service();
    const { id } = await providers.create("personal:boss", at("127.0.0.1"));
    await machines.save(machines.create({ organizationId: "personal:boss", hostId: "h1", providerId: id, externalId: "500", location: "n1", name: "box", origin: "linked", observedState: "running" } as never) as never);
    const reconcile = async () => {
      await operations.reconcileProvider(await providers.row("personal:boss", id));
      return [(await providers.list("personal:boss"))[0]?.lastErrorCode, machines.rows[0]?.observedState];
    };
    admins.clear();
    expect(await reconcile()).toEqual([PRIVATE, "running"]);
    admins.add("boss");
    answer = JSON.stringify({ data: [{ type: "qemu", vmid: 500, node: "n1", status: "stopped" }] });
    expect(await reconcile()).toEqual([null, "stopped"]);
  });

  it("[TC-PDVM-051] answers an administrator and an organization as before", async () => {
    const { providers } = service();
    for (const scope of ["personal:boss", "org-1"]) {
      const { id } = await providers.create(scope, at("localhost"));
      expect((await providers.test(scope, id)).lastErrorCode).toBeNull();
    }
    expect([connections, asked.length]).toEqual([4, 4]);
  });

  it("[TC-PDVM-051] is refused where nobody said who may", async () => {
    const harness = vmHarness();
    const providers = new VmProvidersService(harness.providerRows.asRepository(), harness.machineRows.asRepository());
    expect(await code(providers.create("org-1", at("127.0.0.1")))).toBe(PRIVATE);
    expect(connections).toBe(0);
  });
});

describe("what a provider's address is checked against", () => {
  /** What the check is told, and a delivery of what passed it to the server of this file. */
  function outside(resolve: AddressResolver): EgressSender {
    const check = createEgressSender(resolve);
    const local = createEgressSender(async () => [{ address: "127.0.0.1", family: 4 }]);
    return async (request) => {
      const addresses = await resolve(request.url.hostname);
      return addresses.every(({ address }) => address === PUBLIC) ? local({ ...request, allowPrivate: true }) : check(request);
    };
  }
  const clientAt = (host: string, trusted: string | null, send: EgressSender, mayReachInside = async () => false) =>
    new ProxmoxClient({ baseUrl: `https://${host}:${port}`, tokenId: "a@b!c", secret: "kept", caCertificate: trusted }, fetchWithin(mayReachInside, send) as typeof fetch);
  const isPublic: AddressResolver = async () => [{ address: PUBLIC, family: 4 }];

  it("[TC-PDVM-052] is what its name answers now, each time, with every address of it", async () => {
    let answers = [PUBLIC];
    const client = clientAt(NAME, ca, outside(async () => answers.map((address) => ({ address, family: 4 as const }))));
    expect(await client.get<{ version: string }>("/version")).toEqual({ version: "9.2.21" });
    for (const now of [["127.0.0.1"], [PUBLIC, "10.0.0.5"], ["100.64.0.1"], ["169.254.169.254"]]) {
      answers = now;
      expect([now, await code(client.get("/version"))]).toEqual([now, PRIVATE]);
    }
    expect(connections).toBe(1);
  });

  it("[TC-PDVM-052] follows whether the person is an administrator now", async () => {
    let admin = true;
    const client = clientAt("localhost", ca, createEgressSender(), async () => admin);
    await client.get("/version");
    admin = false;
    expect(await code(client.get("/version"))).toBe(PRIVATE);
    admin = true;
    await client.get("/version");
    expect(connections).toBe(2);
  });

  it("[TC-PDVM-052] keeps the certificate check: the stored CA alone is trusted, and the name has to match", async () => {
    const send = outside(isPublic);
    for (const [host, trusted] of [[NAME, null], [NAME, otherCa], ["other.example.test", ca]] as const) {
      expect([host, await code(clientAt(host, trusted, send).get("/version"))]).toEqual([host, "VM_PROVIDER_TLS_FAILED"]);
    }
    expect(asked).toEqual([]);
  });

  it("[TC-PDVM-052] sends what fetch sends, and takes a long answer", async () => {
    answer = JSON.stringify({ data: "x".repeat(3 * 1024 * 1024) });
    expect((await clientAt(NAME, ca, outside(isPublic)).get<string>("/nodes", { full: true })).length).toBe(3 * 1024 * 1024);
    // Cut short it would read as an answer with nothing in it.
    answer = `${JSON.stringify({ data: "all of it" })}${" ".repeat(17 * 1024 * 1024)}`;
    expect(await code(clientAt(NAME, ca, outside(isPublic)).get("/nodes"))).toBe("VM_PROVIDER_UNAVAILABLE");
    asked.pop();
    answer = JSON.stringify({ data: "UPID" });
    expect(await clientAt(NAME, ca, outside(isPublic)).post<string>("/nodes/n1/qemu/500/status/start", { skiplock: false })).toBe("UPID");
    const [read, written] = asked.map((text) => text.toLowerCase());
    expect(read).toStartWith("get /api2/json/nodes?full=1 http/1.1\r\n");
    expect(read).toContain("authorization: pveapitoken=a@b!c=kept\r\n");
    expect(written).toStartWith("post /api2/json/nodes/n1/qemu/500/status/start http/1.1\r\n");
    expect(written).toContain("content-type: application/x-www-form-urlencoded\r\n");
    expect(written).toContain("content-length: 10\r\n");
  });

  it("[TC-PDVM-052] asks for a plain answer, and takes no other for an empty one", async () => {
    encoding = "content-encoding: gzip\r\n";
    expect(await code(clientAt(NAME, ca, outside(isPublic)).get("/cluster/resources"))).toBe("VM_PROVIDER_UNAVAILABLE");
    expect(asked[0]?.toLowerCase()).toContain("accept-encoding: identity\r\n");
  });

  it("[TC-PDVM-052] says of a name with no address that the provider was not reached", async () => {
    const client = clientAt("tls.timeout.example.test", ca, createEgressSender(async () => { throw new Error("no such name"); }));
    expect(await code(client.get("/version"))).toBe("VM_PROVIDER_UNAVAILABLE");
  });
});
