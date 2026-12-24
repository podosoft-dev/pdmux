import { X509Certificate } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { certificateFingerprint } from "../src/lib/vm/certificate";

/** Self-signed; its key was never kept. */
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

afterEach(() => { vi.unstubAllGlobals(); });

describe("[TC-PDMCP-343] the fingerprint of a pasted CA certificate", () => {
  it("is the server's, however the lines are broken", async () => {
    const { fingerprint256 } = new X509Certificate(CA);
    for (const pem of [CA, `\n${CA.replaceAll("\n", "\r\n")}\r\n`]) expect(await certificateFingerprint(pem)).toBe(fingerprint256);
  });

  it("is not told for anything but one certificate, nor where the browser has no digest", async () => {
    for (const text of ["", "text", `${CA}\n${CA}`, `more ${CA}`, "-----BEGIN CERTIFICATE-----\n=\n-----END CERTIFICATE-----"]) expect([text, await certificateFingerprint(text)]).toEqual([text, null]);
    vi.stubGlobal("crypto", {});
    expect(await certificateFingerprint(CA)).toBeNull();
  });
});
