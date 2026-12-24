import { describe, expect, it } from "bun:test";
import { agentHelloSchema, heartbeatSchema } from "@pdmux/protocol";
import { FleetSetting } from "../fleet/fleet-setting.entity";
import { FleetSettingsService } from "../fleet/fleet-settings.service";
import { fakeAgentReleases } from "../testing/fake-agent-releases";
import { fakeDataSource } from "../testing/fake-data-source";
import { FakeRepository } from "../testing/fake-repository";
import { HostGitRoot } from "./host-git-root.entity";
import { HostService } from "./host-service.entity";
import { Host } from "./host.entity";
import { HostsService } from "./hosts.service";

const ORG = "org-a";

function build(): HostsService {
  return new HostsService(
    new FakeRepository<Host>({ tags: [], capabilities: [], sortOrder: 0, enabled: true }).asRepository(),
    new FakeRepository<HostService>().asRepository(),
    new FakeRepository<HostGitRoot>().asRepository(),
    new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository()),
    fakeAgentReleases([]),
    fakeDataSource({}),
  );
}

const marked = [{ id: "claude", version: "2.1.340", offPath: true }, { id: "codex", version: "0.175.0" }];
const found = [{ id: "claude", version: "2.1.340" }, { id: "codex", version: "0.175.0" }];

describe("[TC-PDAGENT-605] a CLI that a shell does not find stays said in the host's view", () => {
  it("[TC-PDAGENT-605] is stored from a hello and from a heartbeat, and a later look takes it away", async () => {
    const service = build();
    const host = await service.create(ORG, { label: "lab" });
    const view = async () => (await service.getView(ORG, host.id)).aiPrograms?.programs;

    const hello = agentHelloSchema.parse({
      protocolVersion: 1, agentVersion: "0.1.42", hostname: "h", os: "linux", arch: "amd64",
      aiPrograms: { checkedAt: 1, programs: marked },
    });
    await service.applyHello(host.id, hello);
    expect(await view()).toStrictEqual(marked);

    await service.applyHeartbeat(host.id, heartbeatSchema.parse({ ts: 2, aiPrograms: { checkedAt: 2, programs: found } }));
    expect(await view()).toStrictEqual(found);

    await service.applyHeartbeat(host.id, heartbeatSchema.parse({ ts: 3, aiPrograms: { checkedAt: 3, programs: marked } }));
    expect(await view()).toStrictEqual(marked);
  });
});
