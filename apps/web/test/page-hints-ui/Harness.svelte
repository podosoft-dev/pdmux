<script lang="ts">
  /** The pages and windows whose explanations sit behind a circled i, each as the app mounts it. `?part=` picks one. */
  import SettingsDialog from "../../src/lib/settings/settings-dialog.svelte";
  import AiProgramDialog from "../../src/lib/settings/ai-program-dialog.svelte";
  import HttpConnectionDialog from "../../src/lib/settings/http-connection-dialog.svelte";
  import { provideSettings, type SettingsTab } from "../../src/lib/settings/settings-state.svelte";
  import { FLEET_SETTING_FALLBACK } from "../../src/lib/dashboard/fleet-settings";
  import { blankSpec } from "../../src/lib/workflows/programs";
  import CloudflareCard from "../../src/lib/dashboard/components/cloudflare-integration-card.svelte";
  import NotifyEvents from "../../src/lib/notifications/notify-events.svelte";
  import VmPowerMenu from "../../src/lib/vm/vm-power-menu.svelte";
  import VmPowerConfirm from "../../src/lib/vm/vm-power-confirm.svelte";
  import VmProvidersCard from "../../src/lib/vm/vm-providers-card.svelte";
  import { provideVmPower, VmPowerController } from "../../src/lib/vm/power-controller.svelte";
  import HostDetail from "../../src/lib/hosts/host-detail.svelte";
  import AdminControls from "./AdminControls.svelte";
  import DesktopLoginDialog from "../../src/lib/desktop/login-dialog.svelte";
  import { provideSignIn } from "../desktop-sign-in";
  import DesktopUserMenu from "../../src/lib/desktop/user-menu.svelte";
  import PhoneHome from "../../src/lib/dashboard/overview/phone-home.svelte";
  import HostsPage from "../../src/lib/hosts/hosts-page.svelte";
  import HostEditPanel from "../../src/lib/hosts/host-edit-panel.svelte";
  import { provideHostRows, type ShellHostRow } from "../../src/lib/dashboard/host-rows.svelte";
  import { agentRowsFor, usageByHost } from "../../src/lib/dashboard/map";
  import { provideHostEditor } from "../../src/lib/hosts/host-editor.svelte";
  import TeamShares from "../../src/lib/team-shares/team-shares.svelte";
  import AuditPage from "../../src/routes/(admin)/admin/audit/+page.svelte";
  import HomeSeen from "../../src/lib/claims/components/home-seen.svelte";
  import SessionRenameDialog from "../../src/lib/dashboard/components/session-rename-dialog.svelte";
  import PresentationDialog from "../../src/lib/dashboard/components/terminal-presentation-dialog.svelte";
  import FileTransferPanel from "../../src/lib/dashboard/components/file-transfer-panel.svelte";
  import { FileTransferController } from "../../src/lib/dashboard/file-transfers/controller.svelte";
  import CommitDock from "../../src/lib/dashboard/components/commit-dock.svelte";
  import { GitDock } from "../../src/lib/dashboard/git-dock.svelte";
  import ShellRail from "../../src/lib/dashboard/components/shell-rail.svelte";
  import PhoneTerminalHead from "../../src/lib/dashboard/components/phone-terminal-head.svelte";
  import { Toaster } from "../../src/lib/components/ui/sonner/index.js";
  import * as Tooltip from "../../src/lib/components/ui/tooltip/index.js";
  import { getI18n } from "../../src/lib/i18n/index.js";
  import type { HostSettingsData } from "../../src/lib/settings/types";
  import IdentityIconSettings from "../../src/lib/admin/identity-icon-settings.svelte";
  import { identityPictureMap } from "../../src/lib/dashboard/identity-pictures";
  import { setIdentityPictures } from "@pdmux/ui";
  import { page } from "./page";
  import HomePictures from "./HomePictures.svelte";
  import UnsharedPane from "./UnsharedPane.svelte";
  import { host, HOST, hosts, NOW, PROVIDERS } from "./shell";

  const query = new URLSearchParams(location.search);
  const part = query.get("part") ?? "settings";
  const pictures = identityPictureMap(JSON.parse(query.get("pictures") ?? "[]"));
  setIdentityPictures(() => pictures);
  const i18n = getI18n();
  const none = (): void => undefined;

  const settings = provideSettings();
  const tab = (query.get("tab") ?? "fleet") as SettingsTab;
  if (part === "settings") settings.show(tab);
  const shellData = { fleet: FLEET_SETTING_FALLBACK, fleetOk: true, canManage: !query.has("member"), desktopStatus: { local: query.has("desktop"), connected: false } };

  const power = provideVmPower(new VmPowerController({ refresh: async () => undefined, messages: () => i18n.t, canManage: () => true }));
  const usage = usageByHost(hosts, NOW);
  provideHostRows(() => hosts.map((view) => ({ view, host: { id: view.id, name: view.label }, agents: agentRowsFor(view, usage.get(view.id), PROVIDERS, NOW), resources: { cpuPct: 22, memPct: 41, diskPct: 63, load1: 1.2, cores: 8, uptimeSec: 86400 }, history: null, services: [], prefs: {}, collapsed: false, panes: [], activity: null }) as unknown as ShellHostRow));
  const editor = provideHostEditor();
  const desktop = provideSignIn();
  if (part === "edit") editor.edit(HOST);
  if (part === "add") editor.add();

  const data = {
    host,
    services: [],
    gitRoots: [
      { id: "g1", hostId: HOST, path: "/srv/checkout-api", enabled: true, sortOrder: 0, createdAt: new Date().toISOString() },
      { id: "g2", hostId: HOST, path: "/srv/old/very/long/path/that/no/longer/exists", enabled: true, sortOrder: 1, createdAt: "2026-12-01T00:00:00Z" },
    ],
    repos: [],
    tokens: [],
    exposures: [],
    cloudflare: null,
    fleetGitRoots: [],
    gitIntervalSec: 120,
    canManage: true,
  } as unknown as HostSettingsData;

  const side = (id: string, name: string): object => ({ hostId: id, host: name, name: "checkout-api", branch: "main" });
  const seen = { overlaps: [{ repo: "github.com/example/checkout-api", a: side("h1", "build-01"), b: side("h2", "laptop-lee"), sameBranch: true, files: ["src/cart.ts", "src/coupon.ts"], count: 2, countAtLeast: false }], more: false, freshSec: 900 } as never;

  const transfers = new FileTransferController();
  const slot = { id: "s1", kind: "attach", hostId: HOST, backend: "tmux", tmuxId: "$3", session: "checkout-api" } as never;
  const dock = new GitDock();
  if (part === "commits") void dock.openHost(HOST);
  let open = $state(true);
  // The page the rail marks as the one a person is on: the longest name is drawn on its ground.
  if (part === "rail") page.url = new URL("/workflows", location.href);
  const presets = [{ name: "Default" }, { name: "Review" }] as never;
</script>

<Tooltip.Provider>
  <main class="bg-background text-foreground min-h-dvh min-w-0" data-testid="part">
    {#if part === "settings"}
      <SettingsDialog data={shellData} />
    {:else if part === "controls"}
      <AdminControls />
    {:else if part === "program"}
      <AiProgramDialog bind:open initial={blankSpec("")} rowId={null} onSaved={none} />
    {:else if part === "connection"}
      <HttpConnectionDialog bind:open row={null} onSaved={none} />
    {:else if part === "cloudflare"}
      <div class="p-4"><CloudflareCard canManage /></div>
    {:else if part === "events"}
      <div class="p-4"><NotifyEvents /></div>
    {:else if part === "power"}
      <div class="flex justify-end p-4"><VmPowerMenu {host} canManage now={NOW} /></div>
      <VmPowerConfirm {power} panesOn={() => 1} />
    {:else if part === "providers"}
      <div class="p-4"><VmProvidersCard canManage /></div>
    {:else if part === "host"}
      <HostDetail {data} />
    {:else if part === "hosts"}
      <HostsPage data={shellData as never} />
    {:else if part === "hosts-screen"}
      <!-- As the shell holds it: the height is the screen's, and the page scrolls inside. -->
      <div class="h-dvh"><HostsPage data={shellData as never} /></div>
    {:else if part === "host-screen"}
      <div class="h-dvh"><HostDetail {data} /></div>
    {:else if part === "desktop-menu"}
      <!-- Where the two stand: at the foot of the rail, and at the head of the phone's home. -->
      <div class="flex h-dvh items-end p-2 max-[599px]:items-start max-[599px]:justify-end"><DesktopUserMenu variant={innerWidth < 600 ? "head" : "rail"} /></div>
    {:else if part === "phone-home"}
      <div class="flex h-dvh flex-col">
        <PhoneHome items={[]} groups={{ needs: [], working: [], done: [], idle: [] } as never} rows={[]} issues={[]} now={NOW} user={{ id: "u1", name: "Robin Example", email: "robin@example.test" } as never} canManage desktopStatus={shellData.desktopStatus} workflows={false} hostsRead claims={[]} onClaimsReleased={none} onOpenSession={none} onOpenTerminals={none}>
          {#snippet needsBody()}<p class="px-4 pb-2 text-sm">-</p>{/snippet}
        </PhoneHome>
      </div>
    {:else if part === "edit" || part === "add"}
      <HostEditPanel {editor} />
    {:else if part === "unshared-pane"}
      <UnsharedPane />
    {:else if part === "home"}
      <HomePictures />
    {:else if part === "icons"}
      <div class="p-4"><IdentityIconSettings /></div>
    {:else if part === "audit"}
      <div class="p-4"><AuditPage /></div>
    {:else if part === "shares"}
      <div class="p-4"><TeamShares team={{ id: "t1", name: "Platform" }} userId="u1" /></div>
    {:else if part === "seen"}
      <div class="p-4"><HomeSeen {seen} variant={innerWidth < 600 ? "rows" : "card"} /></div>
    {:else if part === "rename"}
      <SessionRenameDialog bind:open {slot} onRenamed={async () => undefined} />
    {:else if part === "presentation"}
      <PresentationDialog bind:open value={null} onSave={none} />
    {:else if part === "transfers"}
      <div class="p-4"><FileTransferPanel {transfers} hostLabel={() => "build-01"} legacyUpload={{ name: "site.zip", sent: 40, total: 100, error: null } as never} /></div>
    {:else if part === "commits"}
      <div class="flex h-dvh max-w-xl flex-col"><CommitDock {dock} hosts={[host]} refsOpen /></div>
    {:else if part === "rail"}
      <div class="flex h-dvh"><ShellRail user={{ id: "u1", name: "Robin Example", email: "robin@example.test" } as never} canManage desktopStatus={shellData.desktopStatus} workflows waiting={12} /></div>
    {:else if part === "layouts"}
      <PhoneTerminalHead current={null} sessions={[]} view="terminal" onView={none} onPick={none} onAdd={none} layouts={{ presets, active: "Default", onSwitch: none }} />
    {/if}
  </main>
</Tooltip.Provider>
{#if desktop}<DesktopLoginDialog session={desktop} />{/if}
<Toaster />
