import { describe, expect, it } from "bun:test";
import { AppException } from "../common/app-exception";
import { dto } from "../common/dto";
import { FleetSetting } from "../fleet/fleet-setting.entity";
import { FleetSettingsService } from "../fleet/fleet-settings.service";
import { fakeAgentReleases } from "../testing/fake-agent-releases";
import { fakeDataSource } from "../testing/fake-data-source";
import { FakeRepository } from "../testing/fake-repository";
import { CreateHostDto } from "./dto/create-host.dto";
import { CreateHostGitRootDto, UpdateHostGitRootDto } from "./dto/host-git-root.dto";
import { CreateHostServiceDto, UpdateHostServiceDto } from "./dto/host-service.dto";
import { UpdateHostDto } from "./dto/update-host.dto";
import { HostGitRootsService } from "./host-git-roots.service";
import { HostGitRoot } from "./host-git-root.entity";
import { HostServicesService } from "./host-services.service";
import { HostService } from "./host-service.entity";
import { Host } from "./host.entity";
import { HostsService } from "./hosts.service";

const ORG = "org-a";

function build() {
  const hostRepo = new FakeRepository<Host>({ tags: [], capabilities: [], sortOrder: 0, enabled: true });
  const serviceRepo = new FakeRepository<HostService>({ sortOrder: 0, probe: "tcp", path: "/", enabled: true });
  const rootRepo = new FakeRepository<HostGitRoot>({ sortOrder: 0, enabled: true });
  const settings = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
  const hosts = new HostsService(hostRepo.asRepository(), serviceRepo.asRepository(), rootRepo.asRepository(), settings, fakeAgentReleases(), fakeDataSource());
  return { hosts, services: new HostServicesService(serviceRepo.asRepository(), hosts), roots: new HostGitRootsService(rootRepo.asRepository(), hosts), hostRepo, serviceRepo, rootRepo };
}

async function refusal(promise: Promise<unknown>): Promise<AppException> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppException) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

const NUL = "a\u0000b";
const LONE = "a\ud800b";

describe("[TC-PDHOST-055] text a person types with a NUL or a lone surrogate is refused, never changed and never a 500", () => {
  for (const [word, bad] of [["NUL", NUL], ["lone surrogate", LONE]] as const) {
    it(`refuses a ${word} in a host, a service and a git root with 400 TEXT_NOT_STORABLE`, async (): Promise<void> => {
      const { hosts, services, roots, hostRepo, serviceRepo, rootRepo } = build();
      // The route's own validation lets it through: the refusal has to be where the value enters the service.
      expect(() => dto(CreateHostDto, { label: bad })).not.toThrow();
      expect(() => dto(CreateHostServiceDto, { label: bad, port: 80 })).not.toThrow();
      expect(() => dto(CreateHostGitRootDto, { path: `/${bad}` })).not.toThrow();
      for (const field of ["label", "address", "description"] as const) {
        const refused = await refusal(hosts.create(ORG, dto(CreateHostDto, { label: "ok", [field]: bad })));
        expect([refused.code, refused.statusCode]).toEqual(["TEXT_NOT_STORABLE", 400]);
        expect(refused.message).toContain(field);
      }
      expect((await refusal(hosts.create(ORG, dto(CreateHostDto, { label: "ok", tags: ["fine", bad] })))).code).toBe("TEXT_NOT_STORABLE");
      expect(hostRepo.rows).toHaveLength(0);
      const host = await hosts.create(ORG, dto(CreateHostDto, { label: "build" }));
      expect((await refusal(hosts.update(ORG, host.id, dto(UpdateHostDto, { label: bad })))).code).toBe("TEXT_NOT_STORABLE");
      expect((await refusal(hosts.update(ORG, host.id, dto(UpdateHostDto, { description: bad })))).code).toBe("TEXT_NOT_STORABLE");
      // The route already refuses a NUL in an account label (400 VALIDATION_ERROR: the label is dropped by its own check);
      // a lone surrogate gets through it, so the service has to.
      if (bad === NUL) expect(() => dto(UpdateHostDto, { accountLabels: { claude: bad } })).toThrow();
      else expect((await refusal(hosts.update(ORG, host.id, dto(UpdateHostDto, { accountLabels: { claude: bad } })))).code).toBe("TEXT_NOT_STORABLE");
      expect((await hosts.get(ORG, host.id)).label).toBe("build");
      expect((await refusal(services.create(ORG, host.id, dto(CreateHostServiceDto, { label: bad, port: 80 })))).code).toBe("TEXT_NOT_STORABLE");
      expect((await refusal(services.create(ORG, host.id, dto(CreateHostServiceDto, { label: "web", port: 80, path: `/${bad}` })))).code).toBe("TEXT_NOT_STORABLE");
      expect(serviceRepo.rows).toHaveLength(0);
      const service = await services.create(ORG, host.id, dto(CreateHostServiceDto, { label: "web", port: 80 }));
      expect((await refusal(services.update(ORG, host.id, service.id, dto(UpdateHostServiceDto, { label: bad })))).code).toBe("TEXT_NOT_STORABLE");
      expect((await refusal(roots.create(ORG, host.id, dto(CreateHostGitRootDto, { path: `/${bad}` })))).code).toBe("TEXT_NOT_STORABLE");
      expect(rootRepo.rows).toHaveLength(0);
      const root = await roots.create(ORG, host.id, dto(CreateHostGitRootDto, { path: "/srv/app" }));
      expect((await refusal(roots.update(ORG, host.id, root.id, dto(UpdateHostGitRootDto, { path: `/${bad}` })))).code).toBe("TEXT_NOT_STORABLE");
    });
  }

  it("keeps an emoji, a combining mark and ordinary text as typed", async (): Promise<void> => {
    const { hosts } = build();
    const host = await hosts.create(ORG, dto(CreateHostDto, { label: "build \u{1F600} é", description: "tab\tand newline\n", tags: ["\u{1F600}"] }));
    expect([host.label, host.description, host.tags]).toEqual(["build \u{1F600} é", "tab\tand newline\n", ["\u{1F600}"]]);
  });
});
