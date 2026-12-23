import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { HOST_CREDENTIAL_LIMITS, type HostCredentialKind } from "@pdmux/core";
import { HostCredential, HostCredentialStateRow } from "./host-credential.entity";
import { credentialsHarness, databaseBytes, leaksOf, ORG, OTHER_ORG, refusal, SENTINEL, type CredentialsHarness } from "./host-credentials.fixture";

let h: CredentialsHarness;
beforeEach(async () => { h = await credentialsHarness(); });
afterEach(async () => { await h.close(); });

const env = (name: string, target = "GH_TOKEN", value = SENTINEL) => ({ name, kind: "env" as HostCredentialKind, target, value, targets: [{ tag: "build" }] });
const rows = () => h.db.getRepository(HostCredential);

describe("the credentials a scope keeps", () => {
  it("[TC-PDHOST-084] the database, the answers and the refusals hold no value, no part of one and not its length", async () => {
    const host = await h.host(["build"]);
    const made = await h.service.create(ORG, env("gh"), "u1");
    const changed = await h.service.update(ORG, made.id, { value: `${SENTINEL}${SENTINEL}`, targets: [{ hostId: host }] });
    const short = await h.service.create(ORG, { ...env("other", "OTHER"), value: "12345678" }, "u1");
    const list = await h.service.list(ORG);
    for (const answer of [made, changed, list]) expect(leaksOf(JSON.stringify(answer))).toEqual([]);
    // A long value and a short one are answered with the same fields and nothing that differs by length.
    const shape = (view: object): string[] => Object.keys(view).sort();
    expect(shape(short)).toEqual(shape(changed));
    expect(shape(short)).toEqual(["code", "createdAt", "hosts", "id", "kind", "name", "replaceExisting", "revision", "target", "targets", "updatedAt"]);
    for (const bad of [
      h.service.create(ORG, env("gh"), "u1"),
      h.service.create(ORG, { ...env("Bad"), value: `${SENTINEL}\0` }, "u1"),
      h.service.update(ORG, made.id, { value: SENTINEL.repeat(1000), targets: [] }),
      h.service.update(ORG, made.id, { value: SENTINEL, target: "ELSE", targets: [] }),
    ]) expect(leaksOf((await refusal(bad)).text)).toEqual([]);
    const { items } = await h.service.itemsFor(ORG, host);
    expect(items.find(({ name }) => name === "gh")?.value).toBe(`${SENTINEL}${SENTINEL}`);
    const stored = await databaseBytes(h.root);
    // The search reads the right file: the name is there.
    expect(stored.includes("GH_TOKEN")).toBe(true);
    expect(leaksOf(stored)).toEqual([]);
  });

  it("[TC-PDHOST-085] a ciphertext moved to another row, or to another organization's, does not open", async () => {
    const [mine, theirs] = [await h.host(["build"]), await h.host(["build"], OTHER_ORG)];
    const a = await h.service.create(ORG, env("a", "A"), "u1");
    const b = await h.service.create(ORG, { ...env("b", "B"), value: "another-value" }, "u1");
    const x = await h.service.create(OTHER_ORG, { ...env("x", "X"), value: "their-value-1" }, "u2");
    const { secret } = await rows().findOneByOrFail({ id: a.id });
    for (const id of [b.id, x.id]) await rows().update({ id }, { secret });
    const read = async (org: string, host: string) => (await h.service.itemsFor(org, host)).items.map(({ name, value, unreadable }) => [name, value ?? null, unreadable ?? false]);
    expect(await read(ORG, mine)).toEqual([["a", SENTINEL, false], ["b", null, true]]);
    expect(await read(OTHER_ORG, theirs)).toEqual([["x", null, true]]);
    // The same row under another organization: the scope is sealed too, not only the id.
    await rows().update({ id: a.id }, { organizationId: OTHER_ORG });
    expect((await read(OTHER_ORG, theirs)).find(([name]) => name === "a")).toEqual(["a", null, true]);
  });

  it("[TC-PDHOST-086] a value the key does not open is CREDENTIAL_UNREADABLE alone, and works again once entered again", async () => {
    const host = await h.host(["build"]);
    const secret = process.env.BETTER_AUTH_SECRET;
    const old = await h.service.create(ORG, env("old", "OLD"), "u1");
    try {
      process.env.BETTER_AUTH_SECRET = "a-different-secret-of-at-least-32-characters";
      await h.service.create(ORG, env("new", "NEW"), "u1");
      const codes = async () => Object.fromEntries((await h.service.list(ORG)).credentials.map(({ name, code }) => [name, code]));
      expect(await codes()).toEqual({ old: "CREDENTIAL_UNREADABLE", new: null });
      const { items } = await h.service.itemsFor(ORG, host);
      expect(items.map(({ name, value, unreadable }) => [name, value, unreadable])).toEqual([["new", SENTINEL, undefined], ["old", undefined, true]]);
      // Its places can still be changed without the value.
      expect((await h.service.update(ORG, old.id, { targets: [{ tag: "build" }, { tag: "more" }] })).code).toBe("CREDENTIAL_UNREADABLE");
      expect((await h.service.update(ORG, old.id, { value: "entered-again", targets: [{ tag: "build" }] })).code).toBeNull();
      expect(await codes()).toEqual({ old: null, new: null });
      expect((await h.service.itemsFor(ORG, host)).items.find(({ name }) => name === "old")?.value).toBe("entered-again");
    } finally {
      process.env.BETTER_AUTH_SECRET = secret;
    }
  });

  it("[TC-PDHOST-088] another organization's credential and host are not found", async () => {
    const [mine, theirs] = [await h.host(["build"]), await h.host(["build"], OTHER_ORG)];
    const made = await h.service.create(ORG, env("gh"), "u1");
    expect(made.hosts.map(({ hostId }) => hostId)).toEqual([mine]);
    expect(await h.service.list(OTHER_ORG)).toEqual({ credentials: [], withdrawing: [] });
    expect((await h.service.itemsFor(OTHER_ORG, theirs)).items).toEqual([]);
    expect((await h.service.itemsFor(OTHER_ORG, mine)).items).toEqual([]);
    const missing = { code: "CREDENTIAL_NOT_FOUND", status: 404 };
    expect(await refusal(h.service.update(OTHER_ORG, made.id, { targets: [] }))).toMatchObject(missing);
    expect(await refusal(h.service.remove(OTHER_ORG, made.id))).toMatchObject(missing);
    expect(await refusal(h.service.update(ORG, "not-an-id", { targets: [] }))).toMatchObject(missing);
    const noHost = { code: "HOST_NOT_FOUND", status: 404 };
    expect(await refusal(h.service.create(ORG, { ...env("b"), targets: [{ hostId: theirs }] }, "u1"))).toMatchObject(noHost);
    expect(await refusal(h.service.update(ORG, made.id, { targets: [{ hostId: theirs }] }))).toMatchObject(noHost);
    expect((await h.service.list(ORG)).credentials.map(({ name, targets }) => [name, targets])).toEqual([["gh", [{ tag: "build" }]]]);
  });

  it("[TC-PDHOST-089] nothing is stored past the limits, with a name taken or with a problem", async () => {
    await h.service.create(ORG, env("c0", "C0"), "u1");
    expect(await refusal(h.service.create(ORG, env("c0", "ELSE"), "u1"))).toMatchObject({ code: "CREDENTIAL_NAME_TAKEN", status: 409 });
    const refused = await refusal(h.service.create(ORG, env("path", "PATH"), "u1"));
    expect(refused).toMatchObject({ code: "CREDENTIAL_INVALID", status: 400 });
    expect(refused.text).toContain("CREDENTIAL_NAME_REFUSED");
    for (const target of [{}, { tag: "a", hostId: "11111111-1111-4111-8111-111111111111" }]) {
      expect((await refusal(h.service.create(ORG, { ...env("t"), targets: [target] }, "u1"))).text).toContain("CREDENTIAL_TARGETS_INVALID");
    }
    for (let index = 1; index < HOST_CREDENTIAL_LIMITS.credentials; index += 1) await h.service.create(ORG, { ...env(`c${index}`, `C${index}`), targets: [] }, "u1");
    expect(await refusal(h.service.create(ORG, { ...env("over", "OVER"), targets: [] }, "u1"))).toMatchObject({ code: "CREDENTIAL_LIMIT", status: 409 });
    expect(await rows().count()).toBe(HOST_CREDENTIAL_LIMITS.credentials);
    // Another scope has its own count.
    await h.service.create(OTHER_ORG, env("c0", "C0"), "u2");
  });

  it("[TC-PDHOST-089] a host holds sixteen, counting what it still has to remove, and a save that adds none there still works", async () => {
    const host = await h.host(["build"]);
    const made = [];
    for (let index = 0; index < 16; index += 1) made.push(await h.service.create(ORG, env(`c${index}`, `C${index}`), "u1"));
    const over = { ...env("over", "OVER"), targets: [{ hostId: host }] };
    const full = await refusal(h.service.create(ORG, over, "u1"));
    expect(full).toMatchObject({ code: "CREDENTIAL_LIMIT", status: 409 });
    expect(full.text).toContain(host);
    // One the host was sent stays in the count until it confirms the removal.
    await h.db.query(`UPDATE "host_credential_states" SET "tries" = 1 WHERE "credentialId" = ?`, [made[0]!.id]);
    await h.service.remove(ORG, made[0]!.id);
    expect((await h.service.list(ORG)).withdrawing.map(({ name, hosts }) => [name, hosts.map(({ hostId, state }) => [hostId, state])])).toEqual([["c0", [[host, "withdrawing"]]]]);
    expect((await refusal(h.service.create(ORG, over, "u1"))).code).toBe("CREDENTIAL_LIMIT");
    // One that was never sent leaves nothing behind.
    await h.service.remove(ORG, made[1]!.id);
    await h.service.create(ORG, over, "u1");
    // Seventeen, as a restored database may have it: values can still be replaced there.
    await h.db.getRepository(HostCredentialStateRow).insert({ hostId: host, credentialId: randomUUID(), credentialName: "gone", kind: "env", target: "GONE", wanted: false, state: "withdrawing", tries: 1 });
    await h.service.update(ORG, made[2]!.id, { value: "a-newer-value", targets: [{ tag: "build" }] });
  });

  it("[TC-PDHOST-090] an edit without a value keeps the value and its revision; a new value changes the revision", async () => {
    const host = await h.host(["build"]);
    const made = await h.service.create(ORG, { ...env("netrc"), kind: "file", target: "~/.netrc" }, "u1");
    expect(made.target).toBe(".netrc");
    const edited = await h.service.update(ORG, made.id, { name: "netrc", kind: "file", target: "~/.netrc", replaceExisting: true, targets: [{ hostId: host }] });
    expect(edited).toMatchObject({ revision: made.revision, replaceExisting: true, targets: [{ hostId: host }] });
    expect((await h.service.itemsFor(ORG, host)).items).toMatchObject([{ value: SENTINEL, revision: made.revision, replaceExisting: true }]);
    // Left out, the setting stays as it is.
    const replaced = await h.service.update(ORG, made.id, { value: "a-newer-value", targets: [{ hostId: host }] });
    expect(replaced.replaceExisting).toBe(true);
    expect(replaced.revision).not.toBe(made.revision);
    expect((await h.service.itemsFor(ORG, host)).items).toMatchObject([{ value: "a-newer-value", revision: replaced.revision }]);
    // The same value again is still a new one: whoever enters it means it to go out.
    expect((await h.service.update(ORG, made.id, { value: "a-newer-value", targets: [] })).revision).not.toBe(replaced.revision);
    for (const fixed of [{ name: "other" }, { kind: "env" as const }, { target: ".pgpass" }]) {
      const refused = await refusal(h.service.update(ORG, made.id, { ...fixed, targets: [] }));
      expect([refused.code, refused.text.includes("CREDENTIAL_FIXED")]).toEqual(["CREDENTIAL_INVALID", true]);
    }
  });
});
