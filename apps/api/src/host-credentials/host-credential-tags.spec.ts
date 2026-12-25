import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { HOST_CREDENTIAL_LIMITS, type HostCredentialKind } from "@pdmux/core";
import { granterOf, JUDGED_EARLIER, NOBODY } from "../fleet/credential-grant";
import { credentialsHarness, ORG, OTHER_ORG, refusal, type CredentialsHarness } from "./host-credentials.fixture";

/** What a host's tags do to the credentials it should have, through the service that writes them. */

let h: CredentialsHarness;
beforeEach(async () => { h = await credentialsHarness(); });
afterEach(async () => { await h.close(); });

const PERSON = { granter: JUDGED_EARLIER };
const make = (name: string, target: string, targets: { tag?: string; hostId?: string }[], kind: HostCredentialKind = "env") =>
  h.service.create(ORG, { name, kind, target, value: `value of ${name}`, targets }, "u1");
/** `host credential state`, in order. */
const states = async (): Promise<string[]> => (await h.states()).map((row) => `${row.hostId} ${row.credentialName} ${row.state}`).sort();
const delivered = async (host: string): Promise<string[]> => (await h.service.itemsFor(ORG, host)).items.map(({ name }) => name).sort();

describe("credentials that follow a tag", () => {
  it("[TC-PDHOST-092] reach every host of the tag, and one that gets the tag later", async () => {
    const [first, second, plain] = [await h.host(["build"]), await h.host(["build"]), await h.host(["other"])];
    await make("gh", "GH_TOKEN", [{ tag: "build" }]);
    expect(await states()).toEqual([`${first} gh waiting`, `${second} gh waiting`].sort());
    expect(h.told).toEqual([[first, second].sort()]);
    await h.hosts.update(ORG, plain, { tags: ["other", "build"] }, PERSON);
    const made = await h.hosts.create(ORG, { label: "later", tags: ["build"] }, PERSON);
    await Bun.sleep(0);
    expect(h.told.slice(1)).toEqual([[plain], [made.id]]);
    for (const host of [first, second, plain, made.id]) expect(await delivered(host)).toEqual(["gh"]);
    expect(await states()).toHaveLength(4);
    // A write that changes no tag tells nobody.
    await h.hosts.update(ORG, plain, { description: "rack 3" });
    await h.hosts.setEnabled(ORG, plain, false);
    await Bun.sleep(0);
    expect(h.told).toHaveLength(3);
  });

  it("[TC-PDHOST-092] do not reach a computer a desktop app shares, which cannot be assigned one either", async () => {
    const host = await h.host(["build"]);
    h.shared.add(host);
    expect((await make("gh", "GH_TOKEN", [{ tag: "build" }])).hosts).toEqual([]);
    expect(await delivered(host)).toEqual([]);
    expect((await refusal(make("b", "B", [{ hostId: host }]))).text).toContain("CREDENTIAL_HOST_DESKTOP");
  });

  it("[TC-PDHOST-093] one assigned to the host wins; two tags with the same variable are shown as a conflict and neither is sent", async () => {
    const [both, one, direct] = [await h.host(["x", "y"]), await h.host(["x"]), await h.host(["x"])];
    const a = await make("a", "A", [{ tag: "x" }]);
    const b = await make("b", "A", [{ tag: "y" }]);
    await make("c", "A", [{ hostId: direct }]);
    expect(await states()).toEqual([`${both} a conflict`, `${both} b conflict`, `${one} a waiting`, `${direct} c waiting`].sort());
    expect([await delivered(both), await delivered(one), await delivered(direct)]).toEqual([[], ["a"], ["c"]]);
    // What the host may already have of them is named, so it is not taken away.
    expect((await h.service.itemsFor(ORG, both)).held.map(({ id }) => id).sort()).toEqual([a.id, b.id].sort());
    const list = (await h.service.list(ORG)).credentials;
    expect(list.find(({ name }) => name === "a")?.hosts.map(({ hostId, state, code }) => [hostId, state, code])).toEqual([
      [both, "conflict", "CREDENTIAL_CONFLICT"], [one, "waiting", null], [direct, "overridden", null],
    ]);
    // Settled by taking one tag off, by somebody who may hand the other credential out.
    expect(await refusal(h.hosts.update(ORG, both, { tags: ["x"] }))).toMatchObject({ code: "TAG_GRANTS_CREDENTIALS", status: 403 });
    expect(await delivered(both)).toEqual([]);
    await h.hosts.update(ORG, both, { tags: ["x"] }, PERSON);
    expect(await delivered(both)).toEqual(["a"]);
    expect((await states()).filter((row) => row.startsWith(both))).toEqual([`${both} a waiting`]);
  });

  it("[TC-PDHOST-094] a caller who does not say who is asking cannot add such a tag, on a new host or an old one", async () => {
    const plain = await h.host(["other"]);
    await make("gh", "GH_TOKEN", [{ tag: "build" }]);
    const refused = { code: "TAG_GRANTS_CREDENTIALS", status: 403 };
    for (const write of [{}, { granter: NOBODY }]) {
      expect(await refusal(h.hosts.create(ORG, { label: "new", tags: ["a", "build"] }, write))).toMatchObject(refused);
      expect(await refusal(h.hosts.update(ORG, plain, { label: "renamed", tags: ["build"] }, write))).toMatchObject(refused);
    }
    expect((await h.hosts.reported(ORG)).map(({ label, tags }) => [label, tags])).toEqual([["host-1", ["other"]]]);
    // A tag of the same name in another scope carries nothing there.
    await h.hosts.create(OTHER_ORG, { label: "new", tags: ["build"] });
    // A host that has the tag may be written with it, in any order.
    const tagged = await h.host(["build", "a"]);
    await h.hosts.update(ORG, tagged, { tags: ["a", "build", "b"] });
  });

  it("[TC-PDHOST-094] a session may grant in its person's own scope and, as an administrator, in the organization it has open", () => {
    const session = (role: string | null, open: string | null, apiKey: { keyId: string; tier: "admin" } | null = null) => ({ user: { id: "u1", role }, session: { activeOrganizationId: open }, apiKey });
    const may = (who: Parameters<typeof granterOf>[0]): boolean[] => [ORG, OTHER_ORG, "personal:u1", "personal:u2"].map((scope) => granterOf(who).mayGrant(scope));
    expect(may(session("admin", ORG))).toEqual([true, false, true, false]);
    expect(may(session("user", ORG))).toEqual([false, false, true, false]);
    expect(may(session(null, null))).toEqual([false, false, true, false]);
    expect(may(session("admin", ORG, { keyId: "k", tier: "admin" }))).toEqual([false, false, false, false]);
    expect(may({})).toEqual([false, false, false, false]);
  });

  it("[TC-PDHOST-094] a tag that would take a host past its limit is refused to an administrator too", async () => {
    const host = await h.host();
    for (let index = 0; index < HOST_CREDENTIAL_LIMITS.perHost; index += 1) await make(`c${index}`, `C${index}`, [{ tag: "x" }]);
    await make("more", "MORE", [{ tag: "y" }]);
    await h.hosts.update(ORG, host, { tags: ["x"] }, PERSON);
    expect((await refusal(h.hosts.update(ORG, host, { tags: ["x", "y"] }, PERSON))).code).toBe("CREDENTIAL_LIMIT");
    expect((await refusal(h.hosts.create(ORG, { label: "new", tags: ["x", "y"] }, PERSON))).code).toBe("CREDENTIAL_LIMIT");
  });

  it("[TC-PDHOST-094] a tag being given a credential while a key puts it on a host: one of the two sees the other", async () => {
    const host = await h.host();
    const [made, tagged] = await Promise.allSettled([make("gh", "GH_TOKEN", [{ tag: "build" }]), h.hosts.update(ORG, host, { tags: ["build"] })]);
    expect(made.status).toBe("fulfilled");
    expect(tagged.status).toBe("rejected");
    // The other way round the host had the tag first, which the administrator's own save then covers.
    const [later, other] = await Promise.all([h.hosts.update(ORG, host, { tags: ["ops"] }), make("ops", "OPS", [{ tag: "ops" }])]);
    expect([later.tags, other.hosts.map(({ hostId }) => hostId)]).toEqual([["ops"], [host]]);
  });

  it("[TC-PDHOST-097] taking the tag off needs nobody's leave and withdraws what was sent", async () => {
    const [sent, unsent] = [await h.host(["build"]), await h.host(["build"])];
    const { id } = await make("gh", "GH_TOKEN", [{ tag: "build" }]);
    await h.db.query(`UPDATE "host_credential_states" SET "tries" = 3, "appliedRevision" = "wantedRevision", "state" = 'applied' WHERE "hostId" = ?`, [sent]);
    const tags: unknown[] = [];
    for (const host of [sent, unsent]) await h.hosts.update(ORG, host, { tags: [] }, { tagsChanged: (change) => { tags.push(change); } });
    expect(tags).toEqual([{ before: ["build"], after: [] }, { before: ["build"], after: [] }]);
    const rows = await h.states();
    expect(rows).toMatchObject([{ hostId: sent, credentialId: id, wanted: false, wantedRevision: null, state: "withdrawing", tries: 1 }]);
    expect(rows[0]?.appliedRevision).toBeTruthy();
    expect((await h.service.list(ORG)).credentials[0]?.hosts).toMatchObject([{ hostId: sent, state: "withdrawing", applied: "current" }]);
    // A code for it is anybody's again, but until it confirms, it cannot leave the scope.
    expect([await h.service.receives(ORG, sent), await h.service.receives(ORG, sent, true), await h.service.receives(ORG, unsent, true)]).toEqual([false, true, false]);
    // Put back before the host confirmed: wanted again.
    await h.hosts.update(ORG, sent, { tags: ["build"] }, PERSON);
    expect(await h.states()).toMatchObject([{ hostId: sent, wanted: true, state: "waiting" }]);
  });

  it("[TC-PDHOST-098] the preview names the hosts and outcomes a save then has, and changes nothing", async () => {
    const [both, one, direct, none] = [await h.host(["x", "y"]), await h.host(["x"]), await h.host(["x"]), await h.host()];
    await make("a", "A", [{ tag: "y" }]);
    await make("c", "A", [{ hostId: direct }]);
    const cases: { targets: { tag?: string; hostId?: string }[]; expected: string[] }[] = [
      { targets: [{ tag: "x" }], expected: [`${both} conflict`, `${one} deliver`, `${direct} overridden`] },
      { targets: [{ tag: "x" }, { hostId: both }], expected: [`${both} deliver`, `${one} deliver`, `${direct} overridden`] },
      { targets: [{ hostId: direct }, { hostId: none }], expected: [`${direct} conflict`, `${none} deliver`] },
      { targets: [{ tag: "nowhere" }], expected: [] },
    ];
    for (const [index, { targets, expected }] of cases.entries()) {
      const before = await states();
      const preview = await h.service.preview(ORG, { kind: "env", target: "A", targets });
      expect(preview.hosts.map(({ hostId, outcome }) => `${hostId} ${outcome}`)).toEqual(expected);
      expect(await states()).toEqual(before);
      const made = await make(`p${index}`, "A", targets);
      const sent = [];
      for (const host of [both, one, direct, none]) if ((await delivered(host)).includes(made.name)) sent.push(host);
      expect(sent).toEqual(preview.hosts.filter(({ outcome }) => outcome === "deliver").map(({ hostId }) => hostId));
      // Asked again for the stored one, by its id alone, it answers the same.
      expect(await h.service.preview(ORG, { id: made.id, targets })).toEqual(preview);
      await h.service.remove(ORG, made.id);
    }
    // Without a kind it is only the hosts, clashing with nothing.
    expect((await h.service.preview(ORG, { targets: [{ tag: "x" }] })).hosts.map(({ outcome }) => outcome)).toEqual(["deliver", "deliver", "deliver"]);
    expect((await refusal(h.service.preview(ORG, { targets: [{ hostId: await h.host([], OTHER_ORG) }] }))).code).toBe("HOST_NOT_FOUND");
  });

  it("[TC-PDHOST-098] the preview says which hosts are full, and the save is refused for those", async () => {
    const host = await h.host(["x"]);
    for (let index = 0; index < HOST_CREDENTIAL_LIMITS.perHost; index += 1) await make(`c${index}`, `C${index}`, [{ hostId: host }]);
    const other = await h.host(["x"]);
    expect((await h.service.preview(ORG, { kind: "env", target: "MORE", targets: [{ tag: "x" }] })).hosts.map(({ hostId, full }) => [hostId, full])).toEqual([[host, true], [other, false]]);
    const refused = await refusal(make("more", "MORE", [{ tag: "x" }]));
    expect([refused.code, refused.text.includes(host), refused.text.includes(other)]).toEqual(["CREDENTIAL_LIMIT", true, false]);
  });
});
