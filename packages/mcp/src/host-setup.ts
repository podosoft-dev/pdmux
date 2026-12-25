import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { destructive, destructiveAsShown, type ToolResult } from "./confirm.js";
import { SHOWN } from "./credential-tools.js";
import type { DestroyPlan } from "./gateway.js";

/**
 * The services, public hostnames, repository folders and settings of one host, and the order of
 * the hosts, for a fleet token. Its own file and its own gateway: these are the routes of the
 * host page, and every change here is an administrator's, as it is over REST.
 */

export type ServiceProbe = "tcp" | "http" | "none";

export interface HostServiceInput {
  label?: string;
  port?: number;
  probe?: ServiceProbe;
  path?: string;
  urlTemplate?: string | null;
  enabled?: boolean;
}

export interface ExposureInput {
  hostname: string;
  mode: "access" | "public";
  originScheme: "http" | "https";
  noTlsVerify?: boolean;
}

export interface GitRootInput {
  path?: string;
  enabled?: boolean;
  sortOrder?: number;
}

export interface HostIconInput {
  iconMode: "auto" | "preset" | "upload";
  iconKey?: string;
  iconImage?: string;
}

export interface VmLinkInput {
  providerId: string;
  node: string;
  vmid: number;
}

export type CollectWhat = "heartbeat" | "repos" | "remote";

/**
 * ⚠ A `…Plan` METHOD ONLY READS. It is what a call without `confirm` gets, so it answers with
 * the same refusals the change would and reaches no mutator.
 */
export interface PdmuxHostSetupGateway {
  exposures(hostId: string): Promise<unknown>;
  gitRoots(hostId: string): Promise<unknown>;
  serviceCreate(hostId: string, input: HostServiceInput): Promise<unknown>;
  serviceUpdate(hostId: string, serviceId: string, patch: HostServiceInput): Promise<unknown>;
  serviceDeletePlan(hostId: string, serviceId: string): Promise<DestroyPlan>;
  serviceDelete(hostId: string, serviceId: string): Promise<unknown>;
  serviceReorder(hostId: string, serviceIds: string[]): Promise<unknown>;
  /** `null` unless the hostname would be open to anyone: then there is nothing to confirm. */
  exposureCreatePlan(hostId: string, serviceId: string, input: ExposureInput): Promise<DestroyPlan | null>;
  exposureCreate(hostId: string, serviceId: string, input: ExposureInput, confirmed: boolean): Promise<unknown>;
  exposureUpdatePlan(hostId: string, serviceId: string, exposureId: string, input: ExposureInput): Promise<DestroyPlan | null>;
  exposureUpdate(hostId: string, serviceId: string, exposureId: string, input: ExposureInput, confirmed: boolean): Promise<unknown>;
  exposureDeletePlan(hostId: string, serviceId: string, exposureId: string): Promise<DestroyPlan>;
  exposureDelete(hostId: string, serviceId: string, exposureId: string): Promise<unknown>;
  gitRootAdd(hostId: string, input: GitRootInput): Promise<unknown>;
  gitRootUpdate(hostId: string, rootId: string, patch: GitRootInput): Promise<unknown>;
  gitRootDeletePlan(hostId: string, rootId: string): Promise<DestroyPlan>;
  gitRootDelete(hostId: string, rootId: string): Promise<unknown>;
  collect(hostId: string, what: CollectWhat): Promise<unknown>;
  /** `null` when no code can still be used. */
  enrollmentRevokePlan(hostId: string): Promise<DestroyPlan | null>;
  enrollmentRevoke(hostId: string, enrollmentId: string): Promise<unknown>;
  hostReorder(hostIds: string[]): Promise<unknown>;
  hostIconSet(hostId: string, input: HostIconInput): Promise<unknown>;
  vmLink(hostId: string, input: VmLinkInput): Promise<unknown>;
  vmUnlinkPlan(hostId: string): Promise<DestroyPlan>;
  vmUnlink(hostId: string): Promise<unknown>;
  vmEnrollPlan(hostId: string): Promise<DestroyPlan>;
  vmEnroll(hostId: string, shown?: string): Promise<unknown>;
}

export const HOST_SETUP_READ_TOOLS = ["host_exposures", "host_git_roots"] as const;

export const HOST_SETUP_ADMIN_TOOLS = [
  "host_service_create",
  "host_service_update",
  "host_service_delete",
  "host_service_reorder",
  "host_exposure_create",
  "host_exposure_update",
  "host_exposure_delete",
  "host_git_root_add",
  "host_git_root_update",
  "host_git_root_delete",
  "host_collect",
  "host_enrollment_revoke",
  "host_reorder",
  "host_icon_set",
  "vm_link",
  "vm_unlink",
  "vm_enroll",
] as const;

/** How `server.ts` shapes an answer and a refusal, so these tools answer as the others do. */
export interface ToolShapes {
  call(body: () => Promise<unknown>): Promise<ToolResult>;
  guard(body: () => Promise<ToolResult>): Promise<ToolResult>;
}

const HOST_ID = z.string().uuid().describe("Which host, from hosts_list. Never guessed — call hosts_list first.");
const SERVICE_ID = z.string().uuid().describe("The service's id, from host_services");
const EXPOSURE_ID = z.string().uuid().describe("The exposure's id, from host_exposures");
const ROOT_ID = z.string().uuid().describe("The repository folder's id, from host_git_roots");
const CONFIRM = z.boolean().optional().describe("Only after the person agreed to what a call without it listed");

const SERVICE_FIELDS = {
  probe: z.enum(["tcp", "http", "none"]).optional().describe("How the agent checks it. tcp when not given"),
  path: z.string().max(512).optional().describe("The path an http check asks for, and the end of the link. / when not given"),
  urlTemplate: z
    .string()
    .max(512)
    .nullable()
    .optional()
    .describe("The link the dashboard shows, with {address}, {port} and {path}. null removes it"),
  enabled: z.boolean().optional().describe("false stops the check and hides the service from the host card"),
};

const EXPOSURE_FIELDS = {
  hostname: z.string().min(1).max(253).describe("Below the base domain of the Cloudflare connection"),
  mode: z.enum(["access", "public"]).describe("access: behind the Access policy of the connection. public: anyone on the Internet, without signing in"),
  originScheme: z.enum(["http", "https"]).describe("How the connector on the host reaches the service"),
  noTlsVerify: z.boolean().optional().describe("Accept a certificate that does not check out; https origins only"),
};

const PUBLIC_NOTE = "mode public makes the service reachable by anyone on the Internet, so it answers a call without confirm: true by saying so and changes nothing.";

export function registerHostSetupTools(
  server: McpServer,
  gateway: () => PdmuxHostSetupGateway,
  admin: boolean,
  shapes: ToolShapes,
): void {
  const { call, guard } = shapes;
  server.registerTool(
    "host_exposures",
    {
      description: "The public hostnames of a host's services (Cloudflare Tunnel): hostname, mode (access or public), status and the connector's state. Read-only.",
      inputSchema: { hostId: HOST_ID },
    },
    ({ hostId }) => call(() => gateway().exposures(hostId)),
  );
  server.registerTool(
    "host_git_roots",
    {
      description: "The folders the agent of a host searches for git repositories, in order. An empty list means the host follows the fleet's list. Read-only.",
      inputSchema: { hostId: HOST_ID },
    },
    ({ hostId }) => call(() => gateway().gitRoots(hostId)),
  );
  if (!admin) return;

  server.registerTool(
    "host_service_create",
    {
      description: "Register a service of a host by its port. The agent starts checking it, and the host card links to it. Admin tier.",
      inputSchema: {
        hostId: HOST_ID,
        label: z.string().min(1).max(64).describe("Unique on this host"),
        port: z.number().int().min(1).max(65_535),
        ...SERVICE_FIELDS,
      },
    },
    ({ hostId, ...input }) => call(() => gateway().serviceCreate(hostId, input)),
  );
  server.registerTool(
    "host_service_update",
    {
      description: "Change a service of a host; only what you give is changed. A new port moves its public hostname too. Admin tier.",
      inputSchema: {
        hostId: HOST_ID,
        serviceId: SERVICE_ID,
        label: z.string().min(1).max(64).optional(),
        port: z.number().int().min(1).max(65_535).optional(),
        ...SERVICE_FIELDS,
      },
    },
    ({ hostId, serviceId, ...patch }) => call(() => gateway().serviceUpdate(hostId, serviceId, patch)),
  );
  server.registerTool(
    "host_service_delete",
    {
      description: "Delete a service of a host, and its public hostname with it. A call without confirm: true says what would go and changes nothing. Admin tier.",
      inputSchema: { hostId: HOST_ID, serviceId: SERVICE_ID, confirm: CONFIRM },
    },
    ({ hostId, serviceId, confirm }) =>
      guard(() => destructive("host_service_delete", { confirm }, () => gateway().serviceDeletePlan(hostId, serviceId), () => gateway().serviceDelete(hostId, serviceId))),
  );
  server.registerTool(
    "host_service_reorder",
    {
      description: "Put the services of a host in this order. Admin tier.",
      inputSchema: { hostId: HOST_ID, serviceIds: z.array(z.string().uuid()).min(1).max(200) },
    },
    ({ hostId, serviceIds }) => call(() => gateway().serviceReorder(hostId, serviceIds)),
  );

  server.registerTool(
    "host_exposure_create",
    {
      description: `Give a service of a host a public hostname through a Cloudflare Tunnel. ${PUBLIC_NOTE} Admin tier.`,
      inputSchema: { hostId: HOST_ID, serviceId: SERVICE_ID, ...EXPOSURE_FIELDS, confirm: CONFIRM },
    },
    ({ hostId, serviceId, confirm, ...input }) =>
      guard(() =>
        destructive(
          "host_exposure_create",
          { confirm },
          () => gateway().exposureCreatePlan(hostId, serviceId, input),
          () => gateway().exposureCreate(hostId, serviceId, input, confirm === true),
        )),
  );
  server.registerTool(
    "host_exposure_update",
    {
      description: `Change the public hostname of a service: give all of its settings, as host_exposures shows them. ${PUBLIC_NOTE} Admin tier.`,
      inputSchema: { hostId: HOST_ID, serviceId: SERVICE_ID, exposureId: EXPOSURE_ID, ...EXPOSURE_FIELDS, confirm: CONFIRM },
    },
    ({ hostId, serviceId, exposureId, confirm, ...input }) =>
      guard(() =>
        destructive(
          "host_exposure_update",
          { confirm },
          () => gateway().exposureUpdatePlan(hostId, serviceId, exposureId, input),
          () => gateway().exposureUpdate(hostId, serviceId, exposureId, input, confirm === true),
        )),
  );
  server.registerTool(
    "host_exposure_delete",
    {
      description: "Remove the public hostname of a service: its DNS record, tunnel route and Access application. The service stays. A call without confirm: true says what would go and changes nothing. Admin tier.",
      inputSchema: { hostId: HOST_ID, serviceId: SERVICE_ID, exposureId: EXPOSURE_ID, confirm: CONFIRM },
    },
    ({ hostId, serviceId, exposureId, confirm }) =>
      guard(() =>
        destructive(
          "host_exposure_delete",
          { confirm },
          () => gateway().exposureDeletePlan(hostId, serviceId, exposureId),
          () => gateway().exposureDelete(hostId, serviceId, exposureId),
        )),
  );

  server.registerTool(
    "host_git_root_add",
    {
      description: "Add a folder the agent of a host searches for git repositories. A host with a list of its own no longer follows the fleet's. Admin tier.",
      inputSchema: {
        hostId: HOST_ID,
        path: z.string().min(1).max(1024).describe("Absolute, as the host writes it: /srv/work or C:\\work"),
        enabled: z.boolean().optional(),
      },
    },
    ({ hostId, ...input }) => call(() => gateway().gitRootAdd(hostId, input)),
  );
  server.registerTool(
    "host_git_root_update",
    {
      description: "Change a repository folder of a host: its path, whether it is searched, or its sortOrder (folders are searched from the lowest). Admin tier.",
      inputSchema: {
        hostId: HOST_ID,
        rootId: ROOT_ID,
        path: z.string().min(1).max(1024).optional(),
        enabled: z.boolean().optional(),
        sortOrder: z.number().int().min(0).optional(),
      },
    },
    ({ hostId, rootId, ...patch }) => call(() => gateway().gitRootUpdate(hostId, rootId, patch)),
  );
  server.registerTool(
    "host_git_root_delete",
    {
      description: "Delete a repository folder of a host. Nothing on the machine is touched. A call without confirm: true says what would go and changes nothing. Admin tier.",
      inputSchema: { hostId: HOST_ID, rootId: ROOT_ID, confirm: CONFIRM },
    },
    ({ hostId, rootId, confirm }) =>
      guard(() => destructive("host_git_root_delete", { confirm }, () => gateway().gitRootDeletePlan(hostId, rootId), () => gateway().gitRootDelete(hostId, rootId))),
  );

  server.registerTool(
    "host_collect",
    {
      description: "Ask the connected agent of a host to report now: heartbeat (metrics, sessions, services), repos (its repositories) or remote (check their remotes). It answers once the request is sent, not once the report arrived. Admin tier.",
      inputSchema: { hostId: HOST_ID, what: z.enum(["heartbeat", "repos", "remote"]) },
    },
    ({ hostId, what }) => call(() => gateway().collect(hostId, what)),
  );
  server.registerTool(
    "host_enrollment_revoke",
    {
      description: "Withdraw the enrollment code of a host that can still be used, so an install command with it no longer works. A call without confirm: true names the code and changes nothing; call again with what its retryWith holds. Admin tier.",
      inputSchema: {
        hostId: HOST_ID,
        enrollmentId: z.string().uuid().optional().describe("From retryWith of the call without confirm"),
        confirm: CONFIRM,
      },
    },
    ({ hostId, enrollmentId, confirm }) => {
      // Only the code the person was shown: without its id a confirmed call is still only asked.
      const confirmed = confirm === true && enrollmentId !== undefined;
      return guard(() =>
        destructive(
          "host_enrollment_revoke",
          { confirm: confirmed },
          () => gateway().enrollmentRevokePlan(hostId),
          async () =>
            confirmed
              ? await gateway().enrollmentRevoke(hostId, enrollmentId)
              : { revoked: false, note: "No enrollment code of this host can still be used." },
        ));
    },
  );
  server.registerTool(
    "host_reorder",
    {
      description: "Put the hosts in this order, as the dashboard lists them. Give the ids from hosts_list. Admin tier.",
      inputSchema: { hostIds: z.array(z.string().uuid()).min(1).max(500) },
    },
    ({ hostIds }) => call(() => gateway().hostReorder(hostIds)),
  );
  server.registerTool(
    "host_icon_set",
    {
      description:
        "Set the icon of a host. iconMode auto picks it from the operating system. preset takes iconKey, one of: linux, macos, windows, ubuntu, debian, fedora, centos, rocky, almalinux, arch, alpine, opensuse, rhel, linuxmint, raspbian, server, desktop, laptop, mini-pc, nas, raspberry-pi, vm, container, cloud, database, network. upload takes iconImage, a data:image/png;base64 URL of at most 128 by 128 pixels. Admin tier.",
      inputSchema: {
        hostId: HOST_ID,
        iconMode: z.enum(["auto", "preset", "upload"]),
        iconKey: z.string().max(64).optional(),
        iconImage: z.string().max(131_200).optional(),
      },
    },
    ({ hostId, ...input }) => call(() => gateway().hostIconSet(hostId, input)),
  );

  server.registerTool(
    "vm_link",
    {
      description: "Attach a machine that already exists at a VM provider to a host, so vm_status and vm_power work on it. Nothing on the machine changes. Ask the person for the node and the vmid; do not guess them. Admin tier.",
      inputSchema: {
        hostId: HOST_ID,
        providerId: z.string().min(1).max(64).describe("From vm_status without a hostId"),
        node: z.string().min(1).max(64).describe("The provider's node the machine is on"),
        vmid: z.number().int().min(100).max(999_999_999),
      },
    },
    ({ hostId, ...input }) => call(() => gateway().vmLink(hostId, input)),
  );
  server.registerTool(
    "vm_unlink",
    {
      description: "Detach the machine of a host. The machine is not deleted, and one pdmux created cannot be detached (use vm_delete). A call without confirm: true says what would go and changes nothing. Admin tier.",
      inputSchema: { hostId: HOST_ID, confirm: CONFIRM },
    },
    ({ hostId, confirm }) => guard(() => destructive("vm_unlink", { confirm }, () => gateway().vmUnlinkPlan(hostId), () => gateway().vmUnlink(hostId))),
  );
  server.registerTool(
    "vm_enroll",
    {
      description: "For a machine pdmux created whose agent never registered: put a new code into it from outside. The machine is RESTARTED, so a call without confirm: true says so and changes nothing. A host that receives stored credentials is refused (HOST_HOLDS_CREDENTIALS) to a key without the extra permission hosts:credentials; with it, the call without confirm names them. It answers when the change is accepted; follow it with vm_status. Admin tier.",
      inputSchema: { hostId: HOST_ID, confirm: CONFIRM, shown: SHOWN },
    },
    ({ hostId, confirm, shown }) => guard(() => destructiveAsShown("vm_enroll", { confirm }, () => gateway().vmEnrollPlan(hostId), () => gateway().vmEnroll(hostId, shown))),
  );
}
