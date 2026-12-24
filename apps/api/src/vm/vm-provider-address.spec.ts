import { describe, expect, it } from "bun:test";
import { AppException } from "../common/app-exception";
import { ORG, providerInput, vmHarness } from "./testing/vm-harness";
import { VmProvidersService } from "./vm-providers.service";

/** A provider's stored token secret goes only to the address it was entered for. */

const HOME = "https://pve.example.test:8006";
const AWAY = "https://elsewhere.example.test:8006";
/** Two self-signed certificates; their keys were never kept. */
const CA = `-----BEGIN CERTIFICATE-----
MIIBjTCCATOgAwIBAgIUPlmVZfR1AbRH5o8quOfr7aHBfcswCgYIKoZIzj0EAwIw
GzEZMBcGA1UEAwwQY2ExLmV4YW1wbGUudGVzdDAgFw0yNjEyMjQyMDM4NDdaGA8y
MTI2MTEzMDIwMzg0N1owGzEZMBcGA1UEAwwQY2ExLmV4YW1wbGUudGVzdDBZMBMG
ByqGSM49AgEGCCqGSM49AwEHA0IABGYOdWlgv6una8oMH2+BocCHseVbwErLaD6s
A1JqV841gM6TLMyi0tn2HkE9abrEQAKEGNByXqwBesK9ZV07suOjUzBRMB0GA1Ud
DgQWBBTVxxdVCDlCCx9vMKK9eHDfNz0RVTAfBgNVHSMEGDAWgBTVxxdVCDlCCx9v
MKK9eHDfNz0RVTAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCICW7
OGcK6dXgGO+crw0jM44kJ89/+6pX6miVWe1KahmhAiEA/kkPmuQHgXg31+iNKg8w
0rgMJepkqB/RykG0M9Hb3NA=
-----END CERTIFICATE-----`;
const OTHER_CA = `-----BEGIN CERTIFICATE-----
MIIBjTCCATOgAwIBAgIUVqkmJ4oU+PAY/bkKR3nCBsKpyZIwCgYIKoZIzj0EAwIw
GzEZMBcGA1UEAwwQY2EyLmV4YW1wbGUudGVzdDAgFw0yNjEyMjQyMDM4NDdaGA8y
MTI2MTEzMDIwMzg0N1owGzEZMBcGA1UEAwwQY2EyLmV4YW1wbGUudGVzdDBZMBMG
ByqGSM49AgEGCCqGSM49AwEHA0IABKRLPI2kmTBdZrWzRecqFJ2uJomykrhUsKH/
jwErb6wPOnQ6Q2bFpNAWqYcT9nrAU9LbsEa4a8S0dilSvp93UwujUzBRMB0GA1Ud
DgQWBBRqh+rhDlnSzqQi3s8RNQXoRXfcyDAfBgNVHSMEGDAWgBRqh+rhDlnSzqQi
3s8RNQXoRXfcyDAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIEC0
oORDm9T3xl/wuBEmsGKvk98dKs4m6yhn6FBDAFMCAiEA1qhN29VolTBxlE1jqAyl
Mx6pmIpEqoNmDIs2QbKTI+U=
-----END CERTIFICATE-----`;

async function refusal(promise: Promise<unknown>): Promise<AppException> {
  const error = await promise.then(() => null, (cause: unknown) => cause);
  if (error instanceof AppException) return error;
  throw error ?? new Error("expected a refusal");
}

/** The service with every driver it made written down: the address and the secret it was given. */
async function setup(caCertificate: string | null = null) {
  const harness = vmHarness();
  // As a database does: what was read stays as it was read.
  const rows = harness.providerRows.asRepository();
  const findOne = rows.findOne.bind(rows);
  rows.findOne = async (options) => structuredClone(await findOne(options));
  const called: [string, string][] = [];
  let during: (() => Promise<void>) | null = null;
  const providers = new VmProvidersService(rows, harness.machineRows.asRepository(), (_kind, config, secret) => {
    called.push([config.baseUrl, secret]);
    const driver = Object.create(harness.driver) as typeof harness.driver;
    driver.test = async () => {
      const work = during;
      during = null;
      await work?.();
      return { version: "test" };
    };
    return driver;
  });
  const { id } = await providers.create(ORG, providerInput({ tokenSecret: "for-home", caCertificate }));
  called.length = 0;
  const stored = async (): Promise<[string, string] | undefined> => {
    providers.driver(await providers.row(ORG, id));
    return called.pop();
  };
  return { providers, id, called, stored, row: () => structuredClone(harness.providerRows.rows[0]), whileTesting: (work: () => Promise<unknown>) => { during = async () => { await work(); }; } };
}

describe("a VM provider's address and its stored secret", () => {
  it("[TC-PDMCP-202] another address without the secret is refused before anything is sent there, and the row stays as it was", async () => {
    const { providers, id, called, row } = await setup();
    const before = row();
    for (const baseUrl of [AWAY, "https://pve.example.test", "https://pve.example.test:8006/other"]) {
      for (const patch of [{ baseUrl }, { baseUrl, tokenSecret: "" }, { baseUrl, tokenId: "another@pve!token" }]) {
        const error = await refusal(providers.update(ORG, id, patch));
        expect([baseUrl, error.statusCode, error.code]).toEqual([baseUrl, 400, "VM_PROVIDER_SECRET_REQUIRED"]);
      }
    }
    expect(called).toEqual([]);
    expect(row()).toEqual(before);
  });

  it("[TC-PDMCP-202] the same address keeps the secret however it is written, and a new secret moves it", async () => {
    const { providers, id, called, stored } = await setup();
    await providers.update(ORG, id, { baseUrl: "https://PVE.example.test:8006/", defaultCores: 8 });
    expect((await stored())?.[1]).toBe("for-home");
    called.length = 0;
    await providers.update(ORG, id, { baseUrl: AWAY, tokenSecret: "for-away" });
    expect(called).toEqual([[AWAY, "for-away"]]);
    expect(await stored()).toEqual([AWAY, "for-away"]);
  });

  it("[TC-PDMCP-343] another CA, one more or none needs the secret again at the same address, and nothing is sent before", async () => {
    for (const [had, changes] of [[CA, [OTHER_CA, `${CA}\n${OTHER_CA}`, null]], [null, [CA]]] as const) {
      const { providers, id, called, row } = await setup(had);
      const before = row();
      for (const caCertificate of changes) {
        for (const patch of [{ caCertificate }, { caCertificate, baseUrl: HOME, tokenSecret: "" }]) {
          const error = await refusal(providers.update(ORG, id, patch));
          expect([caCertificate, error.statusCode, error.code]).toEqual([caCertificate, 400, "VM_PROVIDER_SECRET_REQUIRED"]);
        }
      }
      expect(called).toEqual([]);
      expect(row()).toEqual(before);
    }
  });

  it("[TC-PDMCP-343] the same CA sent again keeps the secret, and a new secret goes with another one", async () => {
    const { providers, id, called, stored } = await setup(CA);
    for (const caCertificate of [CA, `${CA.replaceAll("\n", "\r\n")}\r\n`]) await providers.update(ORG, id, { caCertificate });
    expect(await stored()).toEqual([HOME, "for-home"]);
    called.length = 0;
    await providers.update(ORG, id, { caCertificate: null, tokenSecret: "again" });
    expect([called, (await providers.row(ORG, id)).config.caCertificate]).toEqual([[[HOME, "again"]], null]);
  });

  it("[TC-PDMCP-204] a test of the provider writes its answer alone over a change made meanwhile", async () => {
    const { providers, id, stored, whileTesting } = await setup();
    whileTesting(() => providers.update(ORG, id, { baseUrl: AWAY, tokenSecret: "for-away" }));
    expect((await providers.test(ORG, id)).baseUrl).toBe(AWAY);
    expect(await stored()).toEqual([AWAY, "for-away"]);
  });

  it("[TC-PDMCP-204] a save that waited for the provider writes nothing over a change made meanwhile", async () => {
    const { providers, id, stored, whileTesting } = await setup();
    whileTesting(() => providers.update(ORG, id, { baseUrl: AWAY, tokenSecret: "for-away" }));
    const late = await refusal(providers.update(ORG, id, { tokenId: "another@pve!token" }));
    expect([late.statusCode, late.code]).toEqual([409, "VM_PROVIDER_CHANGED"]);
    expect(await stored()).toEqual([AWAY, "for-away"]);

    // The other way round: a new secret is saved for the old address while the move is being tried.
    await providers.update(ORG, id, { baseUrl: HOME, tokenSecret: "for-home" });
    whileTesting(() => providers.update(ORG, id, { tokenSecret: "new-for-home" }));
    expect((await refusal(providers.update(ORG, id, { baseUrl: AWAY, tokenSecret: "for-away" }))).code).toBe("VM_PROVIDER_CHANGED");
    expect(await stored()).toEqual([HOME, "new-for-home"]);
  });
});
