import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createPdmuxMcpServer, type PdmuxTier } from "@pdmux/mcp";

import { AgentFilesService } from "../../agents/agent-files.service";
import type { AgentRegistryService } from "../../agents/agent-registry.service";
import { FleetSetting } from "../../fleet/fleet-setting.entity";
import { FleetSettingsService } from "../../fleet/fleet-settings.service";
import { GitBlobBufferService } from "../../git/git-blob-buffer.service";
import { GitDetailService } from "../../git/git-detail.service";
import { GitService, type AgentGitRequest } from "../../git/git.service";
import { RepoCommit } from "../../git/repo-commit.entity";
import { RepoRef } from "../../git/repo-ref.entity";
import { Repo } from "../../git/repo.entity";
import { HostGitRoot } from "../../hosts/host-git-root.entity";
import { HostService } from "../../hosts/host-service.entity";
import { Host } from "../../hosts/host.entity";
import { HostsService } from "../../hosts/hosts.service";
import { fakeAgentReleases } from "../../testing/fake-agent-releases";
import { fakeDataSource } from "../../testing/fake-data-source";
import { FakeRepository } from "../../testing/fake-repository";
import { FakeStorage } from "../../testing/fake-storage";
import { ApiFleetGateway } from "../fleet-gateway";
import { withPublicToolErrors } from "../tool-errors";
import { fakeHostFiles } from "./fake-host-files";
import { identity, ORG, OTHER_ORG, type AuditEntry, type ToolAnswer } from "./host-setup-harness";

export { ORG, OTHER_ORG };
export const SHA = "a".repeat(40);

/**
 * The fleet tools over the real host, git and agent file services, on rows kept in memory. Only the
 * agent is stood in for: it answers file frames from a folder in memory and takes git requests.
 */
export async function repoFileHarness() {
  const hostRows = new FakeRepository<Host>({ tags: [], capabilities: [], sortOrder: 0, enabled: true });
  const settings = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
  const hosts = new HostsService(hostRows.asRepository(), new FakeRepository<HostService>().asRepository(), new FakeRepository<HostGitRoot>().asRepository(), settings, fakeAgentReleases(), fakeDataSource());

  const repoRows = new FakeRepository<Repo>({ limit: 1000, pendingDetails: 0, hasWorkingDiff: false });
  const refRows = new FakeRepository<RepoRef>({ upstream: null, ahead: null, behind: null, gone: false });
  const commitRows = new FakeRepository<RepoCommit>({ parents: [], refs: [], author: "dev", date: null, subject: "", hasDetail: false, seq: null });
  const details = new GitDetailService(new FakeStorage());
  const blobs = new GitBlobBufferService();
  const git = new GitService(repoRows.asRepository(), refRows.asRepository(), commitRows.asRepository(), details, blobs, hosts);

  const online = new Set<string>();
  const host = fakeHostFiles();
  const frames: Record<string, unknown>[] = [];
  const requests: AgentGitRequest[] = [];
  /** What the agent does while a tool waits, and the waits it was given. */
  const agent: { silent: boolean; onWait: (() => Promise<void>) | null; waits: number[] } = { silent: false, onWait: null, waits: [] };
  const registry = {
    isReady: (hostId: string) => online.has(hostId),
    isConnected: (hostId: string) => online.has(hostId),
    sendToHost: (hostId: string, frame: Record<string, unknown>): boolean => {
      if (!online.has(hostId)) return false;
      frames.push(frame);
      const answer = host.answer(frame);
      if (!agent.silent) queueMicrotask(() => agentFiles.settle(answer as never, hostId));
      return true;
    },
  };
  const agentFiles = new AgentFilesService(registry as unknown as AgentRegistryService, hosts);
  git.setDetailRequestListener((hostId, _path, request) => {
    if (!online.has(hostId)) return false;
    requests.push(request);
    return true;
  });

  const audits: AuditEntry[] = [];
  const wait = async (ms: number): Promise<void> => {
    agent.waits.push(ms);
    await agent.onWait?.();
  };

  const gateway = (tier: PdmuxTier, organizationId = ORG): ApiFleetGateway =>
    new ApiFleetGateway(identity(tier, organizationId), {
      hosts, git, files: { files: agentFiles, connected: registry.isConnected, wait },
      audit: (entry: AuditEntry) => audits.push(entry),
      origin: "https://pdmux.example.test",
      scopeLabel: "lab",
    } as never);

  /** A client of the real tool server, as a token of this tier sees it. */
  async function client(tier: PdmuxTier): Promise<Client> {
    const server = createPdmuxMcpServer({ mode: "fleet", gateway: withPublicToolErrors(gateway(tier)), scopeLabel: "lab", origin: "https://pdmux.example.test", tier });
    const connected = new Client({ name: "test", version: "1" });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), connected.connect(near)]);
    return connected;
  }

  async function call(name: string, args: Record<string, unknown>, tier: PdmuxTier = "operate"): Promise<ToolAnswer> {
    const result = (await (await client(tier)).callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = result.content.map((part) => part.text).join("\n");
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // A refusal is words, not JSON.
    }
    return { failed: result.isError === true, text, json };
  }

  async function addHost(label: string, organizationId = ORG, capabilities: string[] = ["files"]): Promise<string> {
    const created = await hosts.create(organizationId, { label });
    await hostRows.save({ ...created, capabilities } as Host);
    online.add(created.id);
    return created.id;
  }

  const hostId = await addHost("dev");
  const otherHostId = await addHost("elsewhere", OTHER_ORG);
  const repo = await repoRows.save({ id: crypto.randomUUID(), hostId, path: "/home/dev/app", name: "app" } as Repo);
  const otherRepo = await repoRows.save({ id: crypto.randomUUID(), hostId: otherHostId, path: "/srv/app", name: "other" } as Repo);

  return { hosts, hostRows, repoRows, refRows, commitRows, details, blobs, online, host, frames, requests, agent, audits, gateway, client, call, addHost, hostId, otherHostId, repoId: repo.id, otherRepoId: otherRepo.id };
}

export type RepoFileHarness = Awaited<ReturnType<typeof repoFileHarness>>;
