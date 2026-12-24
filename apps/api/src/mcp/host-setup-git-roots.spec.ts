import { beforeEach, describe, expect, it } from "bun:test";

import { hostSetupHarness, ORG, type HostSetupHarness } from "./testing/host-setup-harness";

describe("MCP repository folders", () => {
  let harness: HostSetupHarness;
  let hostId: string;

  beforeEach(async () => {
    harness = hostSetupHarness();
    hostId = await harness.addHost("Build 01");
  });

  const roots = () => harness.gitRoots.list(ORG, hostId);
  const paths = async () => (await roots()).map((root) => root.path);
  const add = (path: string) => harness.call("host_git_root_add", { hostId, path });

  it("[TC-PDMCP-362] lists a host's folders in order at the read tier", async () => {
    await add("/srv/one");
    await add("/srv/two");

    const answer = await harness.call("host_git_roots", { hostId }, "read");

    expect(answer.json).toMatchObject([{ path: "/srv/one", enabled: true }, { path: "/srv/two", enabled: true }]);
  });

  it("[TC-PDMCP-363] accepts absolute paths only", async () => {
    for (const path of ["work", "./work", "~/work"]) {
      expect((await add(path)).failed).toBe(true);
    }
    expect(await paths()).toEqual([]);

    expect((await add("C:\\work")).failed).toBe(false);
  });

  it("[TC-PDMCP-364] refuses a path twice and more folders than a host may have", async () => {
    await add("/srv/0");
    expect((await add("/srv/0")).text).toContain("HOST_GIT_ROOT_PATH_TAKEN");

    for (let index = 1; index < 32; index += 1) await add(`/srv/${index}`);
    expect((await add("/srv/32")).text).toContain("HOST_GIT_ROOT_LIMIT");
    expect(await roots()).toHaveLength(32);
  });

  it("[TC-PDMCP-365] changes a folder's path, switch and place, and sends the host its config", async () => {
    await add("/srv/one");
    await add("/srv/two");
    const [, two] = await roots();
    harness.pushed.length = 0;

    await harness.call("host_git_root_update", { hostId, rootId: two!.id, path: "/srv/second", enabled: false });

    expect((await roots())[1]).toMatchObject({ id: two!.id, path: "/srv/second", enabled: false });
    expect(harness.pushed).toEqual([`roots ${hostId}`]);

    const [one] = await roots();
    await harness.call("host_git_root_update", { hostId, rootId: one!.id, sortOrder: 9 });
    expect(await paths()).toEqual(["/srv/second", "/srv/one"]);
  });

  it("[TC-PDMCP-366] says which folder a delete takes, and that the last one returns the host to the fleet's list", async () => {
    await add("/srv/one");
    await add("/srv/two");
    const [one] = await roots();

    const first = await harness.call("host_git_root_delete", { hostId, rootId: one!.id });
    expect(first.json).toMatchObject({ pdmux: "dry-run", willDestroy: [{ type: "host-git-root", label: "/srv/one" }], retryWith: { hostId, rootId: one!.id, confirm: true } });
    expect(first.text).not.toContain("fleet's list");
    expect(await paths()).toEqual(["/srv/one", "/srv/two"]);

    await harness.gitRoots.remove(ORG, hostId, (await roots())[1]!.id);
    const last = await harness.call("host_git_root_delete", { hostId, rootId: one!.id });
    expect(last.text).toContain("fleet's list");
    expect(await paths()).toEqual(["/srv/one"]);
  });

  it("[TC-PDMCP-367] removes only that folder once confirmed, and sends the host its config", async () => {
    await add("/srv/one");
    await add("/srv/two");
    const [one] = await roots();
    harness.pushed.length = 0;

    const answer = await harness.call("host_git_root_delete", { hostId, rootId: one!.id, confirm: true });

    expect(answer.failed).toBe(false);
    expect(await paths()).toEqual(["/srv/two"]);
    expect(harness.pushed).toEqual([`roots ${hostId}`]);
  });

  it("[TC-PDMCP-368] does not reach a folder through another host", async () => {
    await add("/srv/one");
    const [one] = await roots();
    const other = await harness.addHost("Build 02");

    for (const [name, more] of [["host_git_root_update", { path: "/x" }], ["host_git_root_delete", {}], ["host_git_root_delete", { confirm: true }]] as const) {
      const answer = await harness.call(name, { hostId: other, rootId: one!.id, ...more });
      expect(answer.text).toContain("HOST_GIT_ROOT_NOT_FOUND");
    }
    expect(await paths()).toEqual(["/srv/one"]);
  });
});
