<script lang="ts">
  import HostIdentity from "#lib/dashboard/components/host-identity.svelte";
  import ActivityIcon from "@lucide/svelte/icons/activity";
  import CalendarIcon from "@lucide/svelte/icons/calendar";
  import CircleDotIcon from "@lucide/svelte/icons/circle-dot";
  import CpuIcon from "@lucide/svelte/icons/cpu";
  import EyeIcon from "@lucide/svelte/icons/eye";
  import LinkIcon from "@lucide/svelte/icons/link";
  import NetworkIcon from "@lucide/svelte/icons/network";
  import TypeIcon from "@lucide/svelte/icons/type";
  import PlugIcon from "@lucide/svelte/icons/plug";
  import KeyRoundIcon from "@lucide/svelte/icons/key-round";
  import ArrowRightLeftIcon from "@lucide/svelte/icons/arrow-right-left";
  import PowerIcon from "@lucide/svelte/icons/power";
  import PencilIcon from "@lucide/svelte/icons/pencil";
  import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
  import ArrowDownIcon from "@lucide/svelte/icons/arrow-down";
  import Trash2Icon from "@lucide/svelte/icons/trash-2";
  import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
  import BanIcon from "@lucide/svelte/icons/ban";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import VmHostCard from "#lib/vm/vm-host-card.svelte";
  import HostUsageCard from "#lib/dashboard/components/host-usage-card.svelte";
  import PageHeader from "#lib/components/page-header.svelte";
  import StatusChip from "#lib/components/status-chip.svelte";
  import { useHostEditor } from "./host-editor.svelte.js";
  import InfoHint, { focusPastHint } from "#lib/dashboard/components/info-hint.svelte";
  /**
   * One host: the ports it exposes and the tokens its agent uses.
   *
   * THE TOKEN IS SHOWN ONCE. The server stores a hash, so there is no "show it
   * again" — the dialog therefore hands over the finished install command rather
   * than a bare secret to copy into a manual somewhere.
   *
   * It renders in the shell's right-hand area, so navigation stays in the sidebar (and
   * the sidebar's nav), not a row of buttons that would repeat what the chrome says.
   */
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import * as Collapsible from "#lib/components/ui/collapsible/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import DialogClose from "#lib/popups/dialog-close.svelte";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import * as Table from "#lib/components/ui/table/index.js";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import DataTable, { type DataTableColumn, type SortState } from "#lib/components/data-table.svelte";
  import HostAgentAccess from "#lib/dashboard/components/host-agent-access.svelte";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import CloudIcon from "@lucide/svelte/icons/cloud";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import { goto } from "$app/navigation";
  import { untrack } from "svelte";
  import { toast } from "svelte-sonner";
  import { writeClipboard } from "@pdmux/ui";
  import { discoveredPorts, filterPorts, suggestServiceLabel, type DiscoveredPort } from "@pdmux/core";
  import { fmt, formatDateTime, getI18n } from "#lib/i18n/index.js";
  import { agentUpdateApi, cloudflareApi, errorCode, gitApi, hostsApi, servicesApi, tokensApi } from "#lib/dashboard/api.js";
  import { paneSlots, updateFailure, updateInFlight, updateNotice } from "#lib/dashboard/agent-update.js";
  import { disconnectedWords } from "#lib/dashboard/disconnected.js";
  import { updateOffered } from "./host-filters.js";
  import AgentUpdateDialog from "#lib/dashboard/components/agent-update-dialog.svelte";
  import AgentVersionCell from "#lib/dashboard/components/agent-version-cell.svelte";
  import ConfirmDialog from "#lib/dashboard/components/confirm-dialog.svelte";
  import HostHooksCard from "#lib/dashboard/components/host-hooks-card.svelte";
  import HostServiceCard from "#lib/dashboard/components/host-service-card.svelte";
  import HostAiProgramsCard from "#lib/dashboard/components/host-ai-programs-card.svelte";
  import HostGitRootsCard from "#lib/dashboard/components/host-git-roots-card.svelte";
  import { hostLinkSentence, hostStandingWords } from "./standing-words.js";
  import { desktopLink, hostAddress, hostState, serviceUrl } from "#lib/dashboard/map.js";
  import { isTeamEntry, mayManage, sharingOf } from "#lib/team-shares/list-origin.js";
  import { agentUpdateMessage, causeMessage } from "#lib/dashboard/wording.js";
  import { hostErrorMessage, moveErrorMessage } from "./host-error-words";
  import { sayLeftBehind } from "#lib/host-credentials/left-behind.js";
  import HostDeleteNote from "#lib/host-credentials/host-delete-note.svelte";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import type {
    AgentTokenView,
    HostGitRootView,
    HostServiceView,
    MintedAgentToken,
    ProbeKind,
    RepoRow,
    CloudflareIntegrationView,
    ServiceExposureView,
  } from "#lib/dashboard/types.js";

  import type { HostSettingsData } from "#lib/settings/types.js";
  let { data }: { data: HostSettingsData } = $props();
  const i18n = getI18n();
  const shell = useShellState();
  const editor = useHostEditor();

  /**
   * The loader's row is the FIRST paint; the shell's feed is every one after it.
   *
   * This page used to read loader data only, so an agent that connected while it
   * was open left the version and the install status frozen until a manual reload.
   * Reading the same feed the cards read costs no extra request — it is already
   * polling — and it is what makes "waiting for the agent… → online" work here too.
   */
  const host = $derived(shell.feed.hosts.find((row) => row.id === data.host.id) ?? data.host);
  /**
   * The header's status line.
   *
   * `hostState` is the card's own derivation, reused rather than re-derived —
   * two places computing "is this host up" is how they end up disagreeing. It
   * already folds in the disabled case, which is why there are three dots and
   * not two.
   */
  /**
   * ⚠ A desktop-shared host whose app is away is read-only: the app holds its settings, and
   * a write would be answered 503. The page says so in one line (`host-settings-locked`).
   */
  const origin = $derived(host.origin);
  /**
   * With team sharing on, my own host is mine to manage while an organization is active, the
   * organization's by role, and a host a team shares with me never (`mayManage`).
   */
  const owner = $derived(mayManage(sharingOf(host), data.canManage));
  /**
   * Somebody else's host, reached through a team share at any level: the coding CLI section (its keys, the
   * MCP add command and the host guidance) is the owner's, so it is not drawn.
   */
  const teamEntry = $derived(isTeamEntry(sharingOf(host)));
  const canManage = $derived(owner && origin?.readOnly !== true);
  const settingsLocked = $derived(owner && origin?.readOnly === true);
  const link = $derived(desktopLink(host));
  const linkSentence = $derived(hostLinkSentence(host, i18n.t));
  /** The direct connection section: its state, and the one action a fleet manager has. */
  const directState = $derived(origin?.direct === true ? "connected" : (origin?.link ?? "none") === "none" ? "none" : origin?.link === "blocked" ? "blocked" : "ready");
  const directSentence = $derived(
    link === "appBlocked" ? i18n.t.hostsPage.link.sectionBlockedApp : { connected: i18n.t.hostsPage.link.sectionConnected, ready: i18n.t.hostsPage.link.sectionReady, none: i18n.t.hostsPage.link.sectionNone, blocked: i18n.t.hostsPage.link.sectionBlocked }[directState],
  );
  /** Absent in the desktop app's own runtime, which has no server-side link to manage. */
  const linkManaged = $derived(origin?.link !== undefined);
  let blockOpen = $state(false);
  let linkBusy = $state(false);
  async function setDirect(allowed: boolean): Promise<boolean> {
    linkBusy = true;
    try {
      await hostsApi.setDesktopLink(host.id, allowed);
      await shell.feed.refresh();
      return true;
    } catch (cause) {
      toast.error(errorCode(cause) === "FLEET_ADMIN_REQUIRED" ? i18n.t.dash.error.forbidden : i18n.t.hostsPage.link.failed);
      return false;
    } finally {
      linkBusy = false;
    }
  }
  const stateLabel = $derived(hostStandingWords(host, shell.feed.now, i18n.t));
  // A host that never connected is not "last seen a long time ago" — it has no
  // last time at all, and a date formatter would print the epoch for it.
  const lastSeenText = $derived(
    host.lastSeenAt ? formatDateTime(host.lastSeenAt) : i18n.t.dash.hosts.neverSeen,
  );
  /** A failed or rolled-back update that still stands, for its own line under the facts. */
  const failure = $derived(updateFailure(host, i18n.t.dash.agent));
  /** No agent has ever connected from this host. */
  const never = $derived(host.lastSeenAt === null);
  const hasAgent = $derived(!never && Boolean(host.agentVersion));
  /** Muted unless it needs somebody: a host that was connected and stopped answering. */
  const stateKind = $derived(hostState(host) === "online" ? "success" : hostState(host) === "offline" && !never ? "warning" : "idle");
  /**
   * ⚠ NO BARE DATE (2026-12 review): for a connected host it was just "now", and nothing said
   * what it was. A connected host shows no time (the chip says connected); a disconnected one says
   * how long, in the list's words, with the full date as the title; a never-connected one has none.
   */
  type Fact = { key: string; text: string; title?: string; hint?: boolean };
  const facts = $derived<Fact[]>(
    ([
      never || host.online || link === "waiting" || link === "blocked"
        ? null
        : {
            key: "seen",
            text: disconnectedWords(host.lastSeenAt, shell.feed.now, {
              disconnected: i18n.t.shellNav.list.disconnected,
              never: i18n.t.shellNav.list.neverConnected,
              days: i18n.t.shellNav.list.days,
              hours: i18n.t.pdmux.pane.activity.hours,
              minutes: i18n.t.pdmux.pane.activity.minutes,
            }),
            title: lastSeenText,
          },
      hostAddress(host) ? { key: "address", text: hostAddress(host) ?? "", hint: true } : null,
      host.os ? { key: "os", text: `${host.os}${host.arch ? `/${host.arch}` : ""}` } : null,
    ] as (Fact | null)[]).filter((fact): fact is Fact => fact !== null),
  );

  /**
   * The connection card's disclosure.
   *
   * ⚠ CLOSED BY DEFAULT ON PURPOSE, and the summary beside the title is what
   * makes that honest — "N keys" is the one fact somebody scanning the page
   * wants from this block, and it is visible without opening anything. The
   * heading and its description stay put too: this is a fold, not a removal.
   */
  let connectionOpen = $state(false);
  let keyCount = $state<number | null>(null);
  const connectionSummary = $derived(
    keyCount === null
      ? ""
      : keyCount > 0
        ? fmt(i18n.t.dash.mcp.summaryKeys, { count: keyCount })
        : i18n.t.dash.mcp.summaryNone,
  );

  let services = $state<HostServiceView[]>(untrack(() => data.services));
  let exposures = $state<ServiceExposureView[]>(untrack(() => data.exposures));
  let cloudflare = $state<CloudflareIntegrationView | null>(untrack(() => data.cloudflare));
  let gitRoots = $state<HostGitRootView[]>(untrack(() => data.gitRoots));
  /**
   * Collected repositories, kept in state because a git-root edit changes them.
   *
   * ⚠ THE AGENT DOES NOT ANSWER INSTANTLY. Adding a path pushes a new config
   * (`notifyChanged`) and the agent then runs a git pass, so the row's
   * `gitRoots.repos` count is a few seconds behind the write. Re-reading on change is
   * what turns a form field into a setting somebody can see took effect.
   */
  let repos = $state<RepoRow[]>(untrack(() => data.repos));

  async function reloadRepos(): Promise<void> {
    try {
      repos = await gitApi.repos(host.id);
    } catch {
      // Leave the previous list: an empty one would read as "the path found
      // nothing", which is a claim this failure cannot support.
    }
  }
  let tokens = $state<AgentTokenView[]>(untrack(() => data.tokens));
  let serviceSort = $state<SortState | null>(null);
  let tokenSort = $state<SortState | null>(null);
  let servicePage = $state(1);
  let tokenPage = $state(1);

  function message(cause: unknown): string {
    return hostErrorMessage(cause, i18n.t);
  }

  // --- services -------------------------------------------------------------
  const probes: ProbeKind[] = ["tcp", "http", "none"];
  /**
   * ⚠ `none` IS AN ENGLISH WORD, unlike `tcp` and `http` which are protocol
   * names. Rendering the raw value left one untranslated word sitting in the
   * middle of a Korean table, and in the form's own dropdown.
   */
  const probeLabel = (kind: ProbeKind): string => i18n.t.dash.services.probeKind[kind];
  let serviceOpen = $state(false);
  let editingService = $state<HostServiceView | null>(null);
  let serviceForm = $state({ label: "", port: "", probe: "tcp" as ProbeKind, path: "/", urlTemplate: "" });
  let savingService = $state(false);

  const serviceColumns = $derived<DataTableColumn<HostServiceView>[]>([
    { key: "label", icon: TypeIcon, label: i18n.t.dash.services.label, sortable: true },
    { key: "port", icon: PlugIcon, label: i18n.t.dash.services.port, sortable: true },
    { key: "probe", icon: ActivityIcon, label: i18n.t.dash.services.probe, hideBelow: "sm" },
    { key: "status", icon: CircleDotIcon, label: i18n.t.dash.services.status, hideBelow: "md" },
    {
      key: "exposure",
      icon: EyeIcon,
      label: i18n.t.dash.cloudflare.exposure,
      value: (service) => exposureFor(service)?.status ?? "off",
    },
    { key: "url", icon: LinkIcon, label: i18n.t.dash.services.url, hideBelow: "md", value: (service) => serviceHref(service) },
    { key: "actions", label: "" },
  ]);

  function exposureFor(service: HostServiceView): ServiceExposureView | null {
    return exposures.find((candidate) => candidate.serviceId === service.id) ?? null;
  }

  function serviceHref(service: HostServiceView): string {
    const exposure = exposureFor(service);
    if (exposure && (exposure.status === "protected" || exposure.status === "public")) return exposure.url;
    return serviceUrl(host, service);
  }

  function exposureStatus(exposure: ServiceExposureView | null): string {
    if (!exposure) return i18n.t.dash.cloudflare.notExposed;
    if (exposure.status === "error") return i18n.t.dash.cloudflare.cleanupRequired;
    if (!exposure.connector || exposure.connector.state === "off") return i18n.t.dash.cloudflare.waitingConnector;
    if (exposure.connector?.state === "installing") return i18n.t.dash.cloudflare.installing;
    if (exposure.connector?.state === "connecting") return i18n.t.dash.cloudflare.connectingAgent;
    if (exposure.connector?.state === "failed") return i18n.t.dash.cloudflare.failed;
    return exposure.mode === "access" ? i18n.t.dash.cloudflare.protected : i18n.t.dash.cloudflare.public;
  }

  function hostnameSlug(value: string, fallback: string): string {
    const clean = value.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
    return clean || fallback;
  }

  let exposureOpen = $state(false);
  let exposureService = $state<HostServiceView | null>(null);
  let exposureForm = $state({
    hostname: "",
    mode: "access" as "access" | "public",
    originScheme: "http" as "http" | "https",
    noTlsVerify: false,
    confirmPublic: false,
  });
  let savingExposure = $state(false);
  let exposureDeleteOpen = $state(false);
  const editingExposure = $derived(exposureService ? exposureFor(exposureService) : null);
  const exposureTitle = $derived(editingExposure ? i18n.t.dash.cloudflare.editExposure : i18n.t.dash.cloudflare.expose);

  function openExposure(service: HostServiceView): void {
    const current = exposureFor(service);
    exposureService = service;
    exposureForm = {
      hostname: current?.hostname ?? (cloudflare
        ? `${hostnameSlug(service.label, service.id.slice(0, 8))}-${hostnameSlug(host.label, host.id.slice(0, 8))}.${cloudflare.baseDomain}`
        : ""),
      mode: current?.mode ?? "access",
      originScheme: current?.originScheme ?? "http",
      noTlsVerify: current?.noTlsVerify ?? false,
      confirmPublic: false,
    };
    exposureOpen = true;
  }

  async function reloadExposures(): Promise<void> {
    exposures = await cloudflareApi.exposures(host.id);
    await shell.feed.refresh();
  }

  async function submitExposure(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const service = exposureService;
    if (!service || !cloudflare) return;
    savingExposure = true;
    try {
      const current = exposureFor(service);
      const input = {
        hostname: exposureForm.hostname.trim().toLowerCase(),
        mode: exposureForm.mode,
        originScheme: exposureForm.originScheme,
        noTlsVerify: exposureForm.originScheme === "https" && exposureForm.noTlsVerify,
        confirmPublic: exposureForm.mode === "public" && exposureForm.confirmPublic,
      };
      if (current) await cloudflareApi.updateExposure(host.id, service.id, current.id, input);
      else await cloudflareApi.expose(host.id, service.id, input);
      await reloadExposures();
      exposureOpen = false;
      toast.success(i18n.t.dash.cloudflare.exposureSaved);
    } catch (cause: unknown) {
      const code = errorCode(cause);
      toast.error(code === "PUBLIC_EXPOSURE_CONFIRMATION_REQUIRED"
        ? i18n.t.dash.cloudflare.publicConfirmation
        : message(cause));
    } finally {
      savingExposure = false;
    }
  }

  async function removeExposure(): Promise<void> {
    const service = exposureService;
    const current = service ? exposureFor(service) : null;
    if (!service || !current) return;
    await cloudflareApi.removeExposure(host.id, service.id, current.id);
    await reloadExposures();
    exposureOpen = false;
  }

  function openServiceCreate(): void {
    editingService = null;
    serviceForm = { label: "", port: "", probe: "tcp", path: "/", urlTemplate: "" };
    // Reopening must not resume where the last visit left off — a dialog that
    // opens on page 3 of a list looks like it is missing its first rows.
    showFolded = false;
    portQuery = "";
    portPage = 1;
    serviceOpen = true;
  }

  function openServiceEdit(service: HostServiceView): void {
    editingService = service;
    serviceForm = {
      label: service.label,
      port: String(service.port),
      probe: service.probe,
      path: service.path,
      urlTemplate: service.urlTemplate ?? "",
    };
    serviceOpen = true;
  }

  async function submitService(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const port = Number(serviceForm.port);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      toast.error(i18n.t.dash.error.portRange);
      return;
    }
    savingService = true;
    const input = {
      label: serviceForm.label.trim(),
      port,
      probe: serviceForm.probe,
      path: serviceForm.path.trim() || "/",
      urlTemplate: serviceForm.urlTemplate.trim() || null,
    };
    try {
      if (editingService) await servicesApi.update(host.id, editingService.id, input);
      else await servicesApi.create(host.id, input);
      serviceOpen = false;
      services = await servicesApi.list(host.id);
    } catch (cause: unknown) {
      toast.error(message(cause));
    } finally {
      savingService = false;
    }
  }

  let serviceDeleteOpen = $state(false);
  let deletingService = $state<HostServiceView | null>(null);

  async function confirmServiceDelete(): Promise<void> {
    const service = deletingService;
    if (!service) return;
    try {
      await servicesApi.remove(host.id, service.id);
      services = await servicesApi.list(host.id);
    } catch (cause: unknown) {
      toast.error(message(cause));
    }
  }

  async function moveService(service: HostServiceView, delta: number): Promise<void> {
    const ordered = [...services].sort((a, b) => a.sortOrder - b.sortOrder);
    const from = ordered.findIndex((row) => row.id === service.id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= ordered.length) return;
    const moved = ordered[from];
    const target = ordered[to];
    if (!moved || !target) return;
    ordered[from] = target;
    ordered[to] = moved;
    try {
      services = await servicesApi.reorder(host.id, ordered.map((row) => row.id));
    } catch (cause: unknown) {
      toast.error(message(cause));
    }
  }

  // --- discovered ports -----------------------------------------------------

  /**
   * Ports the agent found listening, minus the ones already registered above.
   *
   * ⚠ FROM `host`, NOT FROM `data` — this is the shell's polling feed, so a dev
   * server started while the page is open appears on the next beat. The services
   * list beside it is the loader's snapshot plus explicit refetches, which is why
   * the two are read from different places.
   */
  const ports = $derived(
    discoveredPorts(
      host.listeners,
      services.map((service) => service.port),
    ),
  );

  /**
   * ⚠ THIS IS WHAT KEEPS AN EMPTY TABLE HONEST. A host with no way to enumerate
   * its ports sends the same empty array as a host with nothing listening, and
   * the agent's diagnostic is the only thing that separates them. Without this
   * the screen would state the stronger of the two claims for free.
   */
  const portsUnavailable = $derived(
    host.diagnostics.some((entry) => entry.code === "listeners.unavailable"),
  );

  let showFolded = $state(false);
  const foldedLabel = $derived(showFolded ? i18n.t.dash.ports.hideFolded : fmt(i18n.t.dash.ports.showFolded, { count: ports.folded.length }));
  let portQuery = $state("");
  let portSort = $state<SortState | null>(null);
  let portPage = $state(1);

  const searching = $derived(portQuery.trim().length > 0);

  /**
   * The picker's rows.
   *
   * ⚠ SEARCH LOOKS AT THE FOLDED PORTS TOO, AND THAT IS NOT A DETAIL. Folding is
   * a guess about what to show FIRST; it never claimed those ports were absent.
   * A search restricted to the visible half answers "no results" for a port the
   * person can see with `lsof` — which reads as a broken tool and sends them back
   * to ssh, the exact outcome this dialog exists to prevent. The rows keep their
   * fold badge so the answer also explains why it was not there already.
   *
   * ⚠ APPENDED RATHER THAN A SECOND TABLE while browsing, because this list is
   * paginated: two tables in one dialog means two page counters and a reader who
   * has to notice there is a second thing to page through. Browsing keeps the
   * unfolded ports first so page one stays the useful one; a search sorts by port,
   * because at that point the reader has told us what they are looking for.
   */
  const pickerRows = $derived(
    searching
      ? filterPorts([...ports.shown, ...ports.folded].sort((a, b) => a.port - b.port), portQuery)
      : showFolded
        ? [...ports.shown, ...ports.folded]
        : ports.shown,
  );

  /**
   * ⚠ FIVE, BECAUSE THE LIST LIVES IN A DIALOG. A developer's machine listens on
   * dozens of ports (measured: sixty on one Mac), and a dialog that grows with
   * them pushes its own Create button off the screen.
   */
  const PORTS_PER_PAGE = 5;

  /** On a phone the window has room for a port and the button that picks it: the rest stands under the port's number. */
  const portColumns = $derived<DataTableColumn<DiscoveredPort>[]>([
    { key: "port", icon: PlugIcon, label: i18n.t.dash.services.port, sortable: true },
    { key: "process", icon: CpuIcon, label: i18n.t.dash.ports.process, sortable: true, hideBelow: "sm" },
    { key: "reach", icon: NetworkIcon, label: i18n.t.dash.ports.reach, hideBelow: "sm" },
    { key: "actions", label: "" },
  ]);

  function foldLabel(reason: DiscoveredPort["folded"]): string {
    if (reason === "ephemeral") return i18n.t.dash.ports.fold.ephemeral;
    if (reason === "system-port") return i18n.t.dash.ports.fold["system-port"];
    if (reason === "system-process") return i18n.t.dash.ports.fold["system-process"];
    return "";
  }

  /**
   * Fill the open form from a discovered port.
   *
   * Deliberately not a one-click create: the label is a suggestion, the probe kind
   * is a real choice, and a service row is something the agent then probes on every
   * beat. Filling the same form the manual path uses means picking a port adds no
   * second creation path to keep in step with the first.
   */
  function pickPort(entry: DiscoveredPort): void {
    serviceForm = {
      ...serviceForm,
      label: suggestServiceLabel(
        entry,
        services.map((service) => service.label),
      ),
      port: String(entry.port),
    };
  }

  /**
   * Turn a registered service off (or back on).
   *
   * ⚠ OPTIMISTIC, THEN RECONCILED. A toggle that only moves after a round trip
   * reads as broken on a slow link, so the row flips first — and a failure puts
   * it back rather than leaving the screen disagreeing with the server.
   */
  async function toggleService(service: HostServiceView): Promise<void> {
    const next = !service.enabled;
    services = services.map((row) => (row.id === service.id ? { ...row, enabled: next } : row));
    try {
      await servicesApi.update(host.id, service.id, { enabled: next });
      services = await servicesApi.list(host.id);
    } catch (cause: unknown) {
      services = services.map((row) => (row.id === service.id ? { ...row, enabled: !next } : row));
      toast.error(message(cause));
    }
  }

  // --- tokens ---------------------------------------------------------------

  /**
   * Three states, not two.
   *
   * "expired" is deliberately its own badge rather than being folded into
   * "revoked": nobody took this token away, it ran out — and that difference is the
   * whole of what an operator has to do next (mint a new one vs. find out who
   * revoked it). It is derived here rather than sent by the server because the
   * server has no reason to hold an opinion that goes stale every second.
   */
  function tokenState(token: AgentTokenView): "revoked" | "expired" | "active" {
    if (token.revokedAt) return "revoked";
    if (token.expiresAt && new Date(token.expiresAt).getTime() <= Date.now()) return "expired";
    return "active";
  }

  function tokenStateLabel(token: AgentTokenView): string {
    const state = tokenState(token);
    if (state === "revoked") return i18n.t.dash.tokens.revoked;
    if (state === "expired") return i18n.t.dash.tokens.expired;
    return i18n.t.dash.tokens.active;
  }

  const tokenColumns = $derived<DataTableColumn<AgentTokenView>[]>([
    { key: "name", icon: TypeIcon, label: i18n.t.dash.tokens.name, sortable: true },
    { key: "createdAt", icon: CalendarIcon, label: i18n.t.dash.tokens.created, sortable: true },
    { key: "lastUsedAt", icon: CalendarIcon, label: i18n.t.dash.tokens.lastUsed, sortable: true },
    { key: "expiresAt", icon: CalendarIcon, label: i18n.t.dash.tokens.expires, sortable: true },
    { key: "state", icon: CircleDotIcon, label: i18n.t.dash.tokens.state, value: tokenState },
    { key: "actions", label: "" },
  ]);

  let mintOpen = $state(false);
  let mintName = $state("");
  /**
   * The select's value, as a string because that is what `Select.Root` binds.
   * `"never"` is the default and is the ONLY value that sends no field at all.
   */
  let mintExpiry = $state("never");
  const EXPIRY_CHOICES = ["never", "7", "30", "90", "180", "365"];
  let minted = $state<MintedAgentToken | null>(null);
  let copied = $state(false);

  function expiryLabel(value: string): string {
    return value === "never"
      ? i18n.t.dash.tokens.expiryNever
      : fmt(i18n.t.dash.tokens.expiryDays, { days: value });
  }

  /**
   * What the operator runs on the machine.
   *
   * The origin is this app's own, which is what a deployment puts in front of both
   * the browser and the agents; a development stack that splits them still shows a
   * working shape, with only the port to change.
   */
  const installCommand = $derived(
    minted ? `pdmux-agent install --server ${originUrl()} --token ${minted.token}` : "",
  );

  function originUrl(): string {
    return typeof window === "undefined" ? "" : window.location.origin;
  }

  async function mint(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    try {
      minted = await tokensApi.mint(
        host.id,
        mintName.trim() || host.label,
        mintExpiry === "never" ? undefined : Number(mintExpiry),
      );
      mintOpen = false;
      mintName = "";
      mintExpiry = "never";
      copied = false;
      tokens = await tokensApi.list(host.id);
    } catch (cause: unknown) {
      toast.error(message(cause));
    }
  }

  async function rotate(token: AgentTokenView): Promise<void> {
    try {
      minted = await tokensApi.rotate(host.id, token.id);
      copied = false;
      tokens = await tokensApi.list(host.id);
    } catch (cause: unknown) {
      toast.error(message(cause));
    }
  }

  let revokeOpen = $state(false);
  let revoking = $state<AgentTokenView | null>(null);

  async function confirmRevoke(): Promise<void> {
    const token = revoking;
    if (!token) return;
    try {
      await tokensApi.revoke(host.id, token.id);
      tokens = await tokensApi.list(host.id);
    } catch (cause: unknown) {
      toast.error(message(cause));
    }
  }

  async function copyCommand(): Promise<void> {
    // `writeClipboard` rather than `navigator.clipboard`: the latter does not exist
    // on a plain-http origin, which is the self-hosted deployment where "copy the
    // token you will never see again" matters most — and it failed there silently.
    await writeClipboard(installCommand);
    copied = true;
  }

  // --- enrollment + agent update -------------------------------------------
  let updateOpen = $state(false);
  const openPanes = $derived(paneSlots(shell.layout.slots));

  // Was a second copy of this map, and it had already lost the `NO_CANARY` branch the
  // host list had — the drift `wording.ts` exists to stop.
  const updateMessage = (cause: unknown): string => agentUpdateMessage(cause, i18n.t);

  async function runUpdate(): Promise<void> {
    try {
      await agentUpdateApi.host(host.id, { version: host.latestAgentVersion });
      // The feed carries every phase after this, so there is nothing to poll here.
      await shell.feed.refresh();
    } catch (cause: unknown) {
      toast.error(updateMessage(cause));
    }
  }

  /**
   * Handing this host to another account.
   *
   * ⚠ THE DIALOG'S JOB IS TO SAY WHAT DOES **NOT** HAPPEN. "Move" reads like it
   * might disturb the machine, and the thing an operator actually fears — having to
   * reinstall the agent, or losing history — is exactly what does not occur. What
   * does happen is that the host leaves this account's list, which is easy to
   * under-read and is therefore said plainly.
   */
  let moveOpen = $state(false);
  let moveEmail = $state("");
  let moveError = $state<string | null>(null);
  let moving = $state(false);

  let removeOpen = $state(false);

  /**
   * Disable or re-enable the host.
   *
   * ⚠ IT DROPS THE AGENT'S SOCKET. The server refuses a disabled host at the upgrade
   * and closes the one it already holds, so this is not a display flag — the machine
   * goes dark until it is enabled again. Reversible by pressing it again, which is
   * why it has no typing gate while delete does.
   */
  async function toggleEnabled(): Promise<void> {
    try {
      await hostsApi.setEnabled(host.id, !host.enabled);
      // The row this page renders comes from the shell's feed, and the feed polls —
      // so nothing is invalidated here; the next tick carries the new value.
    } catch (cause) {
      toast.error(causeMessage(cause, i18n.t));
    }
  }

  async function removeHost(): Promise<void> {
    try {
      /**
       * ⚠ THROUGH THE SHELL, NOT `hostsApi.remove` DIRECTLY. Deleting the row is only
       * half of it: any terminal pane pointed at this host has to be demoted to an
       * empty cell and the layout written back, or a slot outlives its host and sits in
       * the grid claiming a connection the server will now refuse. `shell.removeHost`
       * is the one path that does both, and calling the API here instead left exactly
       * that pane behind — caught by TC-PDUI-166, which was written for it.
       */
      sayLeftBehind(await shell.removeHost(host.id), i18n.t);
      // The page is named after a row that no longer exists.
      await goto("/hosts");
    } catch (cause) {
      toast.error(causeMessage(cause, i18n.t));
    }
  }

  async function moveHost(): Promise<void> {
    moving = true;
    moveError = null;
    try {
      await hostsApi.move(host.id, moveEmail.trim());
      // It is not ours any more, so there is nothing left to render here.
      await goto("/hosts");
    } catch (cause) {
      moveError = moveErrorMessage(cause, i18n.t);
    } finally {
      moving = false;
    }
  }
</script>

{#snippet portReach(entry: DiscoveredPort)}
  {#if entry.folded}
    <Badge variant="secondary">{foldLabel(entry.folded)}</Badge>
  {:else if entry.loopbackOnly}
    <!-- Not decoration: a port bound only to loopback is very often
         unauthenticated precisely because its author reasoned nothing
         off the machine could reach it. -->
    <Badge variant="secondary">{i18n.t.dash.ports.loopback}</Badge>
  {:else}
    <Badge variant="outline">{i18n.t.dash.ports.exposed}</Badge>
  {/if}
{/snippet}


<!-- The shell owns the viewport, so this page owns its own scrolling (ARCHITECTURE §7). -->
<div class="flex h-full min-h-0 flex-col gap-6 overflow-y-auto p-4 min-[900px]:p-6" data-testid="host-page" data-pdmux-region="page">

  <div class="flex flex-col gap-1" data-testid="host-header">
    <PageHeader title={host.label} back={{ href: "/hosts", label: i18n.t.dash.hosts.title }}>
      {#snippet status()}
        <HostIdentity {host} />
        <StatusChip kind={stateKind}><span data-testid="host-state">{stateLabel}</span></StatusChip>
      {/snippet}
      {#snippet actions()}
        {#if canManage}
          <!-- A host with no agent yet needs the install command, so it is the primary action. -->
          <Button class="tap-target" variant={never ? "default" : "outline"} onclick={() => editor?.install(host.id)} data-testid="host-install">{i18n.t.dash.enroll.menu}</Button>
          <!-- `ahead` is absent by design: that host runs a build newer than anything
               published, and "update" there is a downgrade nobody asked for. An update needs an
               agent that has connected (`updateOffered`). -->
          {#if updateOffered(host)}
            <Button class="tap-target"
              variant={host.agentVersionState === "incompatible" ? "destructive" : "default"}
              disabled={updateInFlight(host.lastUpdate)}
              onclick={() => (updateOpen = true)}
              data-testid="host-update"
            >
              {i18n.t.dash.agent.update}
            </Button>
          {/if}
        {/if}
      {/snippet}
    </PageHeader>
    <!--
      ⚠ THE STATE OF THE HOST WAS NOT ON THE PAGE NAMED AFTER IT. One wrapping line, all of it
      from values the page already has; `hostState` is the derivation the column uses, so the two
      cannot disagree.
    -->
    <!-- Only the facts there are: the state is the header's chip, and an empty fact is left out
         rather than drawn as a dash (`ui-changes.md`, hide what has no data). -->
    {#if facts.length > 0 || hasAgent}
      <!-- ⚠ A SEPARATOR NEVER BEGINS A LINE (2026-12 review: on a phone a wrapped line held only
           the dot, the version on the next). Each dot belongs to the fact before it, inside that
           fact's unbreakable box, so a wrap can only fall after it. -->
      <div class="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-ui" data-testid="host-facts">
        {#each facts as fact, index (fact.key)}
          <span class="flex min-w-0 items-center gap-2">
            <span class="truncate" title={fact.title} data-testid={fact.key === "seen" ? "host-last-seen" : fact.key === "address" ? "host-address" : undefined}>{fact.text}</span>
            {#if fact.hint}<InfoHint label={i18n.t.hostsPage.link.addressLabel} text={i18n.t.hostsPage.link.addressHint} />{/if}
            {#if index < facts.length - 1 || hasAgent}<span aria-hidden="true">·</span>{/if}
          </span>
        {/each}
        {#if hasAgent}
          <AgentVersionCell {host} failure="none" />
        {/if}
      </div>
    {/if}
    <!-- How a desktop-shared host is reached, and why its settings are locked when the app is away. -->
    {#if linkSentence}
      <p class="text-muted-foreground text-ui" data-testid="host-link" data-pdmux-link={link}>{linkSentence}</p>
    {/if}
    {#if settingsLocked}
      <p class="text-muted-foreground text-ui" data-testid="host-settings-locked">{i18n.t.hostsPage.link.settingsLocked}</p>
    {/if}
    <!-- A failed update is a sentence of its own, under the facts, not glued to their end. -->
    {#if failure}
      <p class="text-status-danger flex items-start gap-1.5 text-ui" role="status" data-testid="host-update-failure">
        <TriangleAlertIcon class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span>
          {failure.word}:
          <span data-pdmux-update-reason={failure.code ?? undefined}>{failure.sentence}</span>
        </span>
      </p>
    {/if}
  </div>

  <!--
    ⚠ EVERY CARD ON THIS PAGE CARRIES `shrink-0`, AND IT IS NOT COSMETIC. This
    container is a flex column, which shrinks its children by default, and the
    shadcn `Card` is `overflow-hidden` — so a card taller than the space left
    does not push the column into scrolling, it silently CLIPS its own content.
    Measured on the fleet settings screen: scrollHeight 434 against clientHeight
    160, one field of four reachable.
  -->
  <!-- Everything the terminal column's foot panel showed lives here: the machine's load with its
       history and the AI usage (this card), the agent version (the facts line above), the power
       state (the VM card below). The column keeps two bars per host. -->
  {#if never}
    <!-- Four dashes said nothing; one sentence says what is missing. -->
    <!-- The sentence only: the header's Install command is the way forward, once per screen. -->
    <Card.Root class="shrink-0" data-testid="host-no-agent">
      <Card.Content>
        <p class="text-muted-foreground text-ui">{i18n.t.hostsPage.noAgent}</p>
      </Card.Content>
    </Card.Root>
  {:else}
    <HostUsageCard hostId={host.id} />
  {/if}

  <VmHostCard {host} canManage={canManage} now={shell.feed.now} onChanged={() => shell.feed.refresh()} onDeleted={() => goto("/hosts")} />

  <!-- Only when the agent's own service can cut the terminals off and the agent could not fix it. -->
  <HostServiceCard diagnostics={host.diagnostics} update={updateNotice(host)} />

  <Card.Root class="shrink-0" data-testid="host-services">
    <Card.Header>
      <Card.Title class="flex items-center gap-1">{i18n.t.dash.services.title}<InfoHint label={i18n.t.dash.services.title} text={i18n.t.dash.services.subtitle} /></Card.Title>
      {#if canManage}
        <Card.Action>
          <Button class="tap-target" variant="outline" onclick={openServiceCreate} data-testid="service-add">
            <PlusIcon class="size-4" />{i18n.t.dash.services.add}
          </Button>
        </Card.Action>
      {/if}
    </Card.Header>
    <Card.Content>
    <DataTable
      columns={serviceColumns}
      rows={services}
      getKey={(service) => service.id}
      empty={i18n.t.dash.services.empty}
      bind:sort={serviceSort}
      bind:page={servicePage}
      perPage={0}
      label={i18n.t.dash.services.title}
    >
      {#snippet row(service, { cellClass })}
        <Table.Cell class="font-medium">{service.label}</Table.Cell>
        <Table.Cell class="tabular-nums">{service.port}</Table.Cell>
        <Table.Cell class={cellClass("probe")}>{probeLabel(service.probe)}</Table.Cell>
        <Table.Cell class={cellClass("status")}>
          <!-- ⚠ "off" WINS OVER EVERY PROBE STATE, and it has to. Nothing is
               probing a disabled service, so its last known status is a memory —
               painting it "down" would send somebody after a service that is
               exactly where they parked it. -->
          {#if !service.enabled}
            <Badge variant="secondary" data-testid={`service-off-${service.label}`}>
              {i18n.t.dash.services.off}
            </Badge>
          {:else if service.status === "up"}
            <Badge variant="outline" class="text-status-success">{i18n.t.dash.services.up}</Badge>
          {:else if service.status === "down"}
            <Badge variant="destructive">{i18n.t.dash.services.down}</Badge>
          {:else}
            <Badge variant="secondary">{i18n.t.dash.services.unknown}</Badge>
          {/if}
        </Table.Cell>
        {@const exposure = exposureFor(service)}
        <Table.Cell>
          <Badge
            variant={exposure?.mode === "public" || exposure?.status === "error"
              ? "destructive"
              : exposure ? "outline" : "secondary"}
            data-testid={`service-exposure-${service.label}`}
          >{exposureStatus(exposure)}</Badge>
        </Table.Cell>
        <Table.Cell class={`${cellClass("url") ?? ""} text-muted-foreground max-w-[24rem] truncate`}>
          {serviceHref(service)}
        </Table.Cell>
        <!-- ⚠ THE WHOLE CELL IS GATED, NOT JUST THE ADD BUTTON. Only `service-add`
             checked this, so a read-only member still saw Edit, Turn off and
             Delete on every row and learned they were forbidden by pressing one
             and reading a 403. `/hosts` already wraps its actions cell this way. -->
        <Table.Cell>
          {#if canManage}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger>
              {#snippet child({ props })}
                <Button class="tap-target" {...props} variant="ghost" size="icon" data-testid={`service-menu-${service.label}`}>
                  <EllipsisIcon class="size-4" />
                </Button>
              {/snippet}
            </DropdownMenu.Trigger>
            <DropdownMenu.Content align="end">
              <DropdownMenu.Item
                onSelect={() => void toggleService(service)}
                data-testid={`service-toggle-${service.label}`}
              >
                <PopupIcon icon={PowerIcon} />{service.enabled ? i18n.t.dash.services.turnOff : i18n.t.dash.services.turnOn}
              </DropdownMenu.Item>
              <DropdownMenu.Item onSelect={() => openServiceEdit(service)}><PopupIcon icon={PencilIcon} />{i18n.t.dash.hosts.edit}</DropdownMenu.Item>
              <DropdownMenu.Item onSelect={() => openExposure(service)} data-testid={`service-expose-${service.label}`}>
                <PopupIcon icon={CloudIcon} />{exposure ? i18n.t.dash.cloudflare.editExposure : i18n.t.dash.cloudflare.expose}
              </DropdownMenu.Item>
              <DropdownMenu.Item onSelect={() => void moveService(service, -1)}>
                <PopupIcon icon={ArrowUpIcon} />{i18n.t.dash.hosts.moveUp}
              </DropdownMenu.Item>
              <DropdownMenu.Item onSelect={() => void moveService(service, 1)}>
                <PopupIcon icon={ArrowDownIcon} />{i18n.t.dash.hosts.moveDown}
              </DropdownMenu.Item>
              <DropdownMenu.Separator />
              <DropdownMenu.Item
                onSelect={() => {
                  deletingService = service;
                  serviceDeleteOpen = true;
                }}><PopupIcon icon={Trash2Icon} />{i18n.t.dash.hosts.delete}</DropdownMenu.Item
              >
            </DropdownMenu.Content>
          </DropdownMenu.Root>
          {/if}
        </Table.Cell>
      {/snippet}
    </DataTable>
    </Card.Content>
  </Card.Root>

  <!-- Directly under the services card: both answer "what does the agent watch
       here", and the ports card taught the shape this one reuses. -->
  <HostGitRootsCard
    hostOs={host.os}
    hostId={host.id}
    bind:roots={gitRoots}
    {repos}
    diagnostics={host.diagnostics}
    clockBehindMs={host.clockBehindMs}
    fleetGitRoots={data.fleetGitRoots}
    scanIntervalSec={data.gitIntervalSec}
    canManage={canManage}
    onChanged={() => void reloadRepos()}
  />

  <!-- What the agent found to run here, and whose account each one bills to. -->
  <HostAiProgramsCard
    hostId={host.id}
    aiPrograms={host.aiPrograms ?? null}
    accountLabels={host.accountLabels ?? {}}
    canManage={canManage}
    onSaved={() => shell.feed.refresh()}
  />

  <!-- Whether those CLIs have the hooks workflows rely on; the command to run on the host when not. -->
  <HostHooksCard hookState={host.hookState ?? null} aiPrograms={host.aiPrograms ?? null} agentVersion={host.agentVersion ?? null} os={host.os ?? null} />

  <Card.Root class="shrink-0" data-testid="host-tokens">
    <Card.Header>
      <Card.Title class="flex items-center gap-1">{i18n.t.dash.tokens.title}<InfoHint label={i18n.t.dash.tokens.title} text={i18n.t.dash.tokens.subtitle} /></Card.Title>
      {#if canManage}
        <Card.Action>
          <Button class="tap-target"
            variant="outline"
            onclick={() => {
              mintName = host.label;
              mintOpen = true;
            }}
            data-testid="token-mint"
          >
            <PlusIcon class="size-4" />{i18n.t.dash.tokens.mint}
          </Button>
        </Card.Action>
      {/if}
    </Card.Header>
    <Card.Content>
    <DataTable
      columns={tokenColumns}
      rows={tokens}
      getKey={(token) => token.id}
      empty={i18n.t.dash.tokens.empty}
      bind:sort={tokenSort}
      bind:page={tokenPage}
      perPage={0}
      label={i18n.t.dash.tokens.title}
    >
      {#snippet row(token)}
        <Table.Cell class="font-medium">{token.name}</Table.Cell>
        <Table.Cell class="text-muted-foreground">{formatDateTime(token.createdAt)}</Table.Cell>
        <Table.Cell class="text-muted-foreground">
          {token.lastUsedAt ? formatDateTime(token.lastUsedAt) : i18n.t.dash.tokens.never}
        </Table.Cell>
        <Table.Cell class="text-muted-foreground" data-testid={`token-expiry-${token.name}`}>
          {token.expiresAt
            ? fmt(i18n.t.dash.tokens.expiresOn, { date: token.expiresAt.slice(0, 10) })
            : i18n.t.dash.tokens.expiryNever}
        </Table.Cell>
        <Table.Cell>
          {#if tokenState(token) === "revoked"}
            <Badge variant="secondary">{tokenStateLabel(token)}</Badge>
          {:else if tokenState(token) === "expired"}
            <!-- Not "revoked": nobody took it away, it ran out — and the fix differs. -->
            <Badge variant="outline" data-testid={`token-expired-${token.name}`}>{tokenStateLabel(token)}</Badge>
          {:else}
            <Badge variant="outline" class="text-status-success">{tokenStateLabel(token)}</Badge>
          {/if}
        </Table.Cell>
        <!-- Same gate as the service rows: rotate and revoke are fleet-management. -->
        <Table.Cell>
          {#if canManage}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger>
              {#snippet child({ props })}
                <Button class="tap-target" {...props} variant="ghost" size="icon" data-testid={`token-menu-${token.name}`}>
                  <EllipsisIcon class="size-4" />
                </Button>
              {/snippet}
            </DropdownMenu.Trigger>
            <DropdownMenu.Content align="end">
              <DropdownMenu.Item disabled={Boolean(token.revokedAt)} onSelect={() => void rotate(token)}>
                <PopupIcon icon={RefreshCwIcon} />{i18n.t.dash.tokens.rotate}
              </DropdownMenu.Item>
              <DropdownMenu.Item
                disabled={Boolean(token.revokedAt)}
                onSelect={() => {
                  revoking = token;
                  revokeOpen = true;
                }}><PopupIcon icon={BanIcon} />{i18n.t.dash.tokens.revoke}</DropdownMenu.Item
              >
            </DropdownMenu.Content>
          </DropdownMenu.Root>
          {/if}
        </Table.Cell>
      {/snippet}
    </DataTable>
    </Card.Content>
  </Card.Root>

  {#if link !== null}
    <!-- A desktop-shared host has no agent credential to show here; this is its direct connection. -->
    <Card.Root class="shrink-0" data-testid="host-direct-link" data-pdmux-direct={directState}>
      <Card.Header>
        <Card.Title class="flex items-center gap-2"><NetworkIcon class="size-4" aria-hidden="true" />{i18n.t.hostsPage.link.section}</Card.Title>
        <Card.Description data-testid="host-direct-sentence">{directSentence}</Card.Description>
        {#if owner && linkManaged && directState !== "none"}
          <Card.Action>
            {#if directState === "blocked"}
              <Button class="tap-target" variant="outline" disabled={linkBusy} onclick={() => void setDirect(true)} data-testid="host-direct-allow">{i18n.t.hostsPage.link.allow}</Button>
            {:else}
              <Button class="tap-target" variant="outline" disabled={linkBusy} onclick={() => (blockOpen = true)} data-testid="host-direct-block">{i18n.t.hostsPage.link.block}</Button>
            {/if}
          </Card.Action>
        {/if}
      </Card.Header>
    </Card.Root>
  {/if}

  <!--
    Connecting a coding CLI: the credential, the config, and the handoff.

    ⚠ COLLAPSED BY DEFAULT, AND THAT IS WHERE THIS PAGE GOT ITS SCREEN BACK.
    Measured: this block is ~1,130px of a ~1,980px page — 57% — and it is five
    code blocks and six paragraphs of instruction. Exactly two of its controls
    change anything on the server (create a key, revoke one), together about 11%
    of its own height. It is read once when a CLI is attached and never again,
    yet it outweighed everything an operator actually returns to.

    ⚠ FOLDED, NEVER DROPPED — the same house rule as the port picker's
    `ports-folded-toggle`. The title stays, and the summary says how many keys
    exist, so nothing disappears: it stops shouting.
  -->
  {#if !teamEntry}
    <Collapsible.Root bind:open={connectionOpen}>
      <Card.Root class="shrink-0" data-testid="host-connection">
        <Collapsible.Trigger
          class="hover:bg-muted/40 w-full cursor-pointer rounded-xl text-left transition-colors pointer-coarse:min-h-11"
          aria-label={connectionOpen ? i18n.t.dash.mcp.collapse : i18n.t.dash.mcp.expand}
          data-testid="host-connection-toggle"
        >
          <Card.Header>
            <Card.Title class="flex items-center gap-2">
              <ChevronRightIcon
                class={`size-4 shrink-0 transition-transform ${connectionOpen ? "rotate-90" : ""}`}
                aria-hidden="true"
              />
              {i18n.t.dash.mcp.title}
            </Card.Title>
            <!-- Beside the title only where both fit; on a phone under it, where the title starts. -->
            <Card.Action class="@max-md/card-header:col-span-full @max-md/card-header:col-start-1 @max-md/card-header:row-span-1 @max-md/card-header:row-start-2 @max-md/card-header:justify-self-start @max-md/card-header:ps-6">
              <span class="text-muted-foreground text-sm" data-testid="host-connection-summary">
                {connectionSummary}
              </span>
            </Card.Action>
          </Card.Header>
        </Collapsible.Trigger>
        <Collapsible.Content>
          <Card.Content>
            <HostAgentAccess {host} canManage={canManage && (!origin || origin.kind === "local")} bind:keyCount />
          </Card.Content>
        </Collapsible.Content>
      </Card.Root>
    </Collapsible.Root>
  {/if}

  {#if canManage}
    <!--
      Everything that changes the host ITSELF, in one place at the end of the page.

      ⚠ THREE OF THESE USED TO EXIST ONLY IN THE CARD'S ⚙ POPOVER. Editing a host,
      disabling it and deleting it were reachable from a 260px panel beside the
      sidebar and from nowhere else on this page — so the page that is named after
      the host could not change it. The popover is an entry point,
      and an irreversible action is not an entry.

      ⚠ SO THESE FIVE STAY VISIBLE. It is tempting to fold this card away with
      the rest of the page's weight, but TC-PDUI-182 asserts `host-edit`,
      `host-install`, `host-toggle-enabled`, `host-move-open` and `host-remove`
      are all visible one hop from the card — and that assertion exists because
      burying them is the bug the previous release fixed. The screen is bought
      back from the connection block instead.

      Ordered by cost, and the two that cannot be undone by clicking again sit last.
    -->
    <Card.Root class="border-destructive/50 shrink-0" data-testid="host-danger">
      <Card.Header>
        <Card.Title class="flex items-center gap-2">
          <TriangleAlertIcon class="text-status-danger size-4" aria-hidden="true" />
          {i18n.t.dash.hosts.dangerTitle}
        </Card.Title>
        <Card.Description>{i18n.t.dash.hosts.dangerIntro}</Card.Description>
      </Card.Header>
      <Card.Content class="flex flex-col gap-4">
      <div class="flex flex-wrap items-center gap-2">
        <Button class="tap-target" variant="outline" size="sm" data-testid="host-edit" onclick={() => editor?.edit(host.id)}>
          {i18n.t.dash.hosts.edit}
        </Button>
        <!-- Reversible by pressing it again, so it needs no gate — but it does drop the
             agent's socket, which is why it says so rather than toggling silently. -->
        <Button class="tap-target"
          variant="outline"
          size="sm"
          data-testid="host-toggle-enabled"
          onclick={() => void toggleEnabled()}
        >
          {host.enabled ? i18n.t.dash.hosts.disable : i18n.t.dash.hosts.enable}
        </Button>
        <Button class="tap-target"
          variant="outline"
          size="sm"
          data-testid="host-move-open"
          onclick={() => {
            moveEmail = "";
            moveError = null;
            moveOpen = true;
          }}
        >
          {i18n.t.dash.hosts.moveAction}
        </Button>
        <Button class="tap-target" variant="destructive" size="sm" data-testid="host-remove" onclick={() => (removeOpen = true)}>
          {i18n.t.dash.hosts.deleteTitle}
        </Button>
      </div>
      </Card.Content>
    </Card.Root>
  {/if}
</div>

<Dialog.Root bind:open={exposureOpen}>
  <Dialog.Content showCloseButton={false}
    class="max-h-[100dvh] overflow-y-auto max-sm:h-[100dvh] max-sm:max-w-none max-sm:rounded-none sm:max-w-lg"
    data-testid="service-exposure-form"
    onOpenAutoFocus={focusPastHint}
  >
    <Dialog.Header class="min-w-0">
      <div class="flex min-w-0 items-center gap-1 pe-8">
        <Dialog.Title class="flex min-w-0 items-center gap-2"><PopupIcon icon={CloudIcon} /><span class="min-w-0 truncate">{exposureTitle}</span></Dialog.Title>
        <span class="-my-3 inline-flex"><InfoHint label={exposureTitle} text={i18n.t.dash.cloudflare.exposureIntro} /></span>
      </div>
      <Dialog.Description class="sr-only">{i18n.t.dash.cloudflare.exposureIntro}</Dialog.Description>
    </Dialog.Header>
    {#if !cloudflare}
      <Alert.Root>
        <CloudIcon aria-hidden="true" />
        <Alert.Description>{i18n.t.dash.cloudflare.notConnected}</Alert.Description>
      </Alert.Root>
      <Dialog.Footer>
        <Button class="tap-target" variant="outline" onclick={() => (exposureOpen = false)}>{i18n.t.dash.form.cancel}</Button>
        <Button class="tap-target" onclick={() => void goto("/settings")} data-testid="service-exposure-settings">
          {i18n.t.dash.cloudflare.openSettings}
        </Button>
      </Dialog.Footer>
    {:else}
      <form class="grid gap-4" onsubmit={submitExposure}>
        {#if host.connectorCapabilities?.cloudflared !== true}
          <Alert.Root variant="destructive" data-testid="service-exposure-agent-required">
            <TriangleAlertIcon aria-hidden="true" />
            <Alert.Description>{i18n.t.dash.cloudflare.agentRequired}</Alert.Description>
          </Alert.Root>
        {/if}
        <div class="grid gap-1.5">
          <Label for="exposure-hostname">{i18n.t.dash.cloudflare.hostname}</Label>
          <Input class="tap-target"
            id="exposure-hostname"
            bind:value={exposureForm.hostname}
            autocomplete="off"
            data-testid="service-exposure-hostname"
          />
          <p class="text-muted-foreground text-xs">{i18n.t.dash.cloudflare.hostnameHint}</p>
        </div>
        <div class="grid gap-4 sm:grid-cols-2">
          <div class="grid gap-1.5">
            <Label for="exposure-mode">{i18n.t.dash.cloudflare.mode}</Label>
            <Select.Root type="single" bind:value={exposureForm.mode}>
              <Select.Trigger class="tap-target" id="exposure-mode" data-testid="service-exposure-mode">
                {exposureForm.mode === "access" ? i18n.t.dash.cloudflare.accessMode : i18n.t.dash.cloudflare.publicMode}
              </Select.Trigger>
              <Select.Content>
                <Select.Item value="access">{i18n.t.dash.cloudflare.accessMode}</Select.Item>
                <Select.Item value="public">{i18n.t.dash.cloudflare.publicMode}</Select.Item>
              </Select.Content>
            </Select.Root>
          </div>
          <div class="grid gap-1.5">
            <Label for="exposure-origin">{i18n.t.dash.cloudflare.originScheme}</Label>
            <Select.Root type="single" bind:value={exposureForm.originScheme}>
              <Select.Trigger class="tap-target" id="exposure-origin" data-testid="service-exposure-origin">{exposureForm.originScheme}</Select.Trigger>
              <Select.Content>
                <Select.Item value="http">HTTP</Select.Item>
                <Select.Item value="https">HTTPS</Select.Item>
              </Select.Content>
            </Select.Root>
          </div>
        </div>
        <p class="text-muted-foreground text-xs">{i18n.t.dash.cloudflare.httpOnly}</p>
        {#if exposureForm.originScheme === "https"}
          <div class="flex items-start justify-between gap-4 rounded-md border p-3">
            <div>
              <Label for="exposure-no-tls">{i18n.t.dash.cloudflare.noTlsVerify}</Label>
              <p class="text-muted-foreground text-xs">{i18n.t.dash.cloudflare.noTlsVerifyHint}</p>
            </div>
            <Switch id="exposure-no-tls" class="tap-area" bind:checked={exposureForm.noTlsVerify} data-testid="service-exposure-no-tls" />
          </div>
        {/if}
        {#if exposureForm.mode === "access"}
          <Alert.Root>
            <CloudIcon aria-hidden="true" />
            <Alert.Description>
              {fmt(i18n.t.dash.cloudflare.accessPolicyApplied, { policy: cloudflare.accessPolicyName })}
            </Alert.Description>
          </Alert.Root>
        {:else}
          <Alert.Root variant="destructive" data-testid="service-exposure-public-warning">
            <TriangleAlertIcon aria-hidden="true" />
            <Alert.Description>{i18n.t.dash.cloudflare.publicWarning}</Alert.Description>
          </Alert.Root>
          <Label class="flex items-start gap-2 text-sm pointer-coarse:min-h-11">
            <Checkbox bind:checked={exposureForm.confirmPublic} data-testid="service-exposure-public-confirm" />
            {i18n.t.dash.cloudflare.publicConfirm}
          </Label>
        {/if}
        <Dialog.Footer class="gap-2 max-sm:flex-col-reverse">
          {#if editingExposure}
            <Button class="tap-target" type="button" variant="destructive" onclick={() => (exposureDeleteOpen = true)} data-testid="service-exposure-remove">
              {i18n.t.dash.cloudflare.removeExposure}
            </Button>
          {/if}
          <Button class="tap-target" type="button" variant="outline" onclick={() => (exposureOpen = false)}>{i18n.t.dash.form.cancel}</Button>
          <Button class="tap-target"
            type="submit"
            disabled={host.connectorCapabilities?.cloudflared !== true || savingExposure || !exposureForm.hostname.trim() || (exposureForm.mode === "public" && !exposureForm.confirmPublic)}
            data-testid="service-exposure-save"
          >
            {savingExposure ? i18n.t.dash.cloudflare.savingExposure : i18n.t.dash.form.save}
          </Button>
        </Dialog.Footer>
      </form>
    {/if}
    <DialogClose />
  </Dialog.Content>
</Dialog.Root>

<ConfirmDialog
  bind:open={exposureDeleteOpen}
  title={i18n.t.dash.cloudflare.removeExposureTitle}
  warning={i18n.t.dash.cloudflare.removeExposureWarning}
  label={editingExposure?.hostname ?? ""}
  confirmLabel={i18n.t.dash.cloudflare.removeExposure}
  testId="service-exposure-remove-confirm"
  onConfirm={removeExposure}
/>

<Dialog.Root bind:open={serviceOpen}>
  <!--
    ⚠ THE DEFAULT DIALOG IS TOO NARROW FOR A TABLE, AND IT DOES NOT SAY SO.
    `sm:max-w-sm` is 384px; the port picker measured 512px and simply drew past
    the panel — the "use this" button of every row sat 108px OUTSIDE the dialog,
    on the dimmed backdrop, where it is neither clickable nor visibly part of
    anything. The panel's own `scrollWidth 544 > clientWidth 384` said the same,
    and nothing about the screenshot looked broken enough to catch by eye.

    Two fixes, because either alone leaves the trap armed: the dialog is widened
    for the picker, and the table is put in its own horizontal scroller so a
    future column can never push the panel again. The height cap is the same
    argument vertically — expanding the folded ports adds rows.
  -->
  <Dialog.Content showCloseButton={false}
    data-testid="service-form"
    class={editingService ? "max-h-[85vh] overflow-y-auto" : "max-h-[85vh] overflow-y-auto sm:max-w-2xl"}
  >
    <Dialog.Header>
      <Dialog.Title class="flex items-center gap-2"><PopupIcon icon={PlugIcon} />{editingService ? i18n.t.dash.services.editTitle : i18n.t.dash.services.addTitle}</Dialog.Title>
    </Dialog.Header>
    {#if !editingService}
      <!--
        Pick the port instead of typing it.

        ⚠ THIS REPLACED A SEPARATE TABLE FURTHER DOWN THE PAGE. The same list in
        two places is two things to keep in step, and the second one was where a
        person had to go BEFORE they could use the button they had already
        pressed. Registering a port is the only thing that list was ever for.
      -->
      <div class="flex min-w-0 flex-col gap-2" data-testid="service-port-picker">
        <h3 class="text-sm font-medium">{i18n.t.dash.ports.pickTitle}</h3>
        {#if host.listeners === null}
          <!-- ⚠ NOT "nothing is listening". This agent predates the field, so it
               said nothing at all — and stating the stronger claim on its behalf
               is what this branch exists to stop. -->
          <p class="text-muted-foreground text-sm" data-testid="ports-unreported">
            {i18n.t.dash.ports.unreported}
          </p>
        {:else if portsUnavailable}
          <p class="text-muted-foreground text-sm" data-testid="ports-unavailable">
            {i18n.t.dash.ports.unavailable}
          </p>
        {/if}
        <!-- ⚠ A PLAIN INPUT, NOT THE SHARED `table-toolbar`. That toolbar commits on
             a Search button so several conditions apply in one pass against a
             server; here the rows are already in the browser, so filtering per
             keystroke is both instant and correct — and a second button inside a
             dialog that already has "create" is one button too many. -->
        <Input class="tap-target"
          bind:value={portQuery}
          oninput={() => (portPage = 1)}
          placeholder={i18n.t.dash.ports.search}
          data-testid="port-search"
        />
        <div class="w-full overflow-x-auto">
          <DataTable
            columns={portColumns}
            rows={pickerRows}
            getKey={(entry) => entry.port}
            empty={searching ? i18n.t.dash.ports.searchNoMatch : i18n.t.dash.ports.empty}
            bind:sort={portSort}
            bind:page={portPage}
            perPage={PORTS_PER_PAGE}
            label={i18n.t.dash.ports.title}
          >
            {#snippet row(entry)}
            <Table.Cell class="tabular-nums font-medium">
              {entry.port}
              <span class="text-muted-foreground flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pb-0.5 text-xs font-normal sm:hidden">{entry.process || i18n.t.dash.ports.unnamed}{@render portReach(entry)}</span>
            </Table.Cell>
            <Table.Cell class="text-muted-foreground">
              {entry.process || i18n.t.dash.ports.unnamed}
            </Table.Cell>
            <Table.Cell>{@render portReach(entry)}</Table.Cell>
            <Table.Cell class="text-end">
              <Button class="tap-target"
                variant={serviceForm.port === String(entry.port) ? "secondary" : "ghost"}
                size="sm"
                onclick={() => pickPort(entry)}
                data-testid={`port-pick-${entry.port}`}
              >
                {i18n.t.dash.ports.pick}
              </Button>
            </Table.Cell>
            {/snippet}
          </DataTable>
        </div>
        {#if searching}
          <p class="text-muted-foreground text-xs">{i18n.t.dash.ports.searchIncludesFolded}</p>
        {:else if ports.folded.length > 0}
          <!-- ⚠ FOLDED, NEVER DROPPED. A list that silently loses the port
               somebody came here for does not read as "we filtered that" — it
               reads as a broken tool, and they go back to ssh, which is the
               workflow this dialog replaces. -->
          <div class="flex items-center">
            <Button class="tap-target"
              variant="ghost"
              size="sm"
              onclick={() => {
                showFolded = !showFolded;
                portPage = 1;
              }}
              data-testid="ports-folded-toggle"
            >
              {foldedLabel}
            </Button>
            <InfoHint label={foldedLabel} text={i18n.t.dash.ports.foldedNote} />
          </div>
        {/if}
      </div>
    {/if}
    <form onsubmit={submitService} class="flex flex-col gap-3">
      <div class="flex flex-col gap-1.5">
        <Label for="service-label">{i18n.t.dash.services.label}</Label>
        <Input class="tap-target" id="service-label" bind:value={serviceForm.label} required data-testid="service-label" />
      </div>
      <div class="flex flex-col gap-1.5">
        <Label for="service-port">{i18n.t.dash.services.port}</Label>
        <Input class="tap-target" id="service-port" bind:value={serviceForm.port} inputmode="numeric" required data-testid="service-port" />
      </div>
      <div class="flex flex-col gap-1.5">
        <Label>{i18n.t.dash.services.probe}</Label>
        <Select.Root type="single" bind:value={serviceForm.probe}>
          <Select.Trigger class="tap-target" data-testid="service-probe">{probeLabel(serviceForm.probe)}</Select.Trigger>
          <Select.Content>
            {#each probes as probe (probe)}
              <Select.Item value={probe}>{probeLabel(probe)}</Select.Item>
            {/each}
          </Select.Content>
        </Select.Root>
      </div>
      <div class="flex flex-col gap-1.5">
        <Label for="service-path">{i18n.t.dash.services.path}</Label>
        <Input class="tap-target" id="service-path" bind:value={serviceForm.path} />
      </div>
      <div class="flex flex-col gap-1.5">
        <Label for="service-url">{i18n.t.dash.services.urlTemplate}</Label>
        <Input class="tap-target" id="service-url" bind:value={serviceForm.urlTemplate} />
        <p class="text-muted-foreground text-xs">{i18n.t.dash.services.urlTemplateHint}</p>
      </div>
      <Dialog.Footer>
        <Button class="tap-target" type="button" variant="outline" onclick={() => (serviceOpen = false)}>{i18n.t.dash.form.cancel}</Button>
        <Button class="tap-target" type="submit" disabled={savingService} data-testid="service-save">
          {editingService ? i18n.t.dash.form.save : i18n.t.dash.form.create}
        </Button>
      </Dialog.Footer>
    </form>
    <DialogClose />
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={mintOpen}>
  <Dialog.Content showCloseButton={false} data-testid="token-form">
    <Dialog.Header><Dialog.Title class="flex items-center gap-2"><PopupIcon icon={KeyRoundIcon} />{i18n.t.dash.tokens.mint}</Dialog.Title></Dialog.Header>
    <form onsubmit={mint} class="flex flex-col gap-3">
      <div class="flex flex-col gap-1.5">
        <Label for="token-name">{i18n.t.dash.tokens.name}</Label>
        <Input class="tap-target" id="token-name" bind:value={mintName} required data-testid="token-name" />
      </div>
      <!-- Defaults to "Never", which is what a real machine wants: the agent cannot
           renew its own credential, so an expiry here is an outage with a calendar
           unless somebody chose it deliberately. -->
      <div class="flex flex-col gap-1.5">
        <div class="flex items-center gap-1">
          <Label for="token-expiry">{i18n.t.dash.tokens.expiryLabel}</Label>
          <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={i18n.t.dash.tokens.expiryLabel} text={i18n.t.dash.tokens.expiryHint} descriptionId="token-expiry-help" /></span>
        </div>
        <Select.Root type="single" bind:value={mintExpiry}>
          <Select.Trigger class="tap-target" id="token-expiry" aria-describedby="token-expiry-help token-expiry-ends" data-testid="token-expiry">{expiryLabel(mintExpiry)}</Select.Trigger>
          <Select.Content>
            {#each EXPIRY_CHOICES as choice (choice)}
              <Select.Item value={choice}>{expiryLabel(choice)}</Select.Item>
            {/each}
          </Select.Content>
        </Select.Root>
        <p id="token-expiry-ends" class="text-muted-foreground text-xs">{i18n.t.dash.tokens.expiryEnds}</p>
      </div>
      <Dialog.Footer>
        <Button class="tap-target" type="button" variant="outline" onclick={() => (mintOpen = false)}>{i18n.t.dash.form.cancel}</Button>
        <Button class="tap-target" type="submit" data-testid="token-save">{i18n.t.dash.tokens.mint}</Button>
      </Dialog.Footer>
    </form>
    <DialogClose />
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root open={Boolean(minted)} onOpenChange={(open: boolean) => !open && (minted = null)}>
  <Dialog.Content showCloseButton={false} data-testid="token-reveal">
    <Dialog.Header><Dialog.Title class="flex items-center gap-2"><PopupIcon icon={KeyRoundIcon} />{i18n.t.dash.tokens.plaintextTitle}</Dialog.Title></Dialog.Header>
    <p class="text-muted-foreground text-sm">{i18n.t.dash.tokens.plaintextWarning}</p>
    <p class="text-sm">{i18n.t.dash.tokens.installHint}</p>
    <pre
      class="bg-muted overflow-x-auto rounded-md p-3 text-xs break-all whitespace-pre-wrap"
      data-testid="token-install">{installCommand}</pre>
    <Dialog.Footer>
      <Button class="tap-target" variant="outline" onclick={copyCommand} data-testid="token-copy">
        {copied ? i18n.t.dash.tokens.copied : i18n.t.dash.tokens.copy}
      </Button>
      <Button class="tap-target" data-testid="token-reveal-close" onclick={() => (minted = null)}>{i18n.t.dash.tokens.close}</Button>
    </Dialog.Footer>
    <DialogClose />
  </Dialog.Content>
</Dialog.Root>

<AgentUpdateDialog bind:open={updateOpen} {host} slots={openPanes} onConfirm={runUpdate} />


<ConfirmDialog
  bind:open={blockOpen}
  title={fmt(i18n.t.hostsPage.link.blockTitle, { host: host.label })}
  warning={i18n.t.hostsPage.link.blockBody}
  confirmLabel={i18n.t.hostsPage.link.block}
  testId="host-direct-block-confirm"
  onConfirm={() => setDirect(false)}
/>

{#snippet credentialsLeft()}<HostDeleteNote hostId={host.id} />{/snippet}

<ConfirmDialog
  bind:open={removeOpen}
  title={i18n.t.dash.hosts.deleteTitle}
  warning={fmt(i18n.t.dash.hosts.deleteWarning, { label: host.label })}
  label={host.label}
  confirmLabel={i18n.t.dash.hosts.delete}
  testId="host-delete"
  details={credentialsLeft}
  onConfirm={removeHost}
/>

<ConfirmDialog
  bind:open={serviceDeleteOpen}
  title={i18n.t.dash.services.deleteTitle}
  warning={fmt(i18n.t.dash.services.deleteWarning, { label: deletingService?.label ?? "" })}
  label={deletingService?.label ?? ""}
  confirmLabel={i18n.t.dash.hosts.delete}
  testId="service-delete"
  onConfirm={confirmServiceDelete}
/>

<ConfirmDialog
  bind:open={revokeOpen}
  title={i18n.t.dash.tokens.revokeTitle}
  warning={fmt(i18n.t.dash.tokens.revokeWarning, { label: revoking?.name ?? "" })}
  label={revoking?.name ?? ""}
  confirmLabel={i18n.t.dash.tokens.revoke}
  testId="token-revoke"
  onConfirm={confirmRevoke}
/>

<Dialog.Root bind:open={moveOpen}>
  <Dialog.Content showCloseButton={false} data-testid="host-move-dialog">
    <Dialog.Header>
      <Dialog.Title class="flex items-center gap-2"><PopupIcon icon={ArrowRightLeftIcon} />{i18n.t.dash.hosts.moveTitle}</Dialog.Title>
      <Dialog.Description>{fmt(i18n.t.dash.hosts.moveWarning, { label: host.label })}</Dialog.Description>
    </Dialog.Header>
    <div class="flex flex-col gap-1.5">
      <Label for="move-email">{i18n.t.dash.hosts.moveEmail}</Label>
      <Input class="tap-target" id="move-email" type="email" bind:value={moveEmail} data-testid="host-move-email" />
    </div>
    <!-- What does NOT happen. This is the part an operator is actually unsure of. -->
    <p class="text-muted-foreground text-xs" data-testid="host-move-keeps">{i18n.t.dash.hosts.moveKeeps}</p>
    {#if moveError}
      <p class="text-status-danger text-sm" data-testid="host-move-error">{moveError}</p>
    {/if}
    <Dialog.Footer>
      <Button class="tap-target" variant="outline" onclick={() => (moveOpen = false)}>{i18n.t.dash.tokens.close}</Button>
      <Button class="tap-target" disabled={moving || moveEmail.trim().length === 0} onclick={() => void moveHost()}
        data-testid="host-move-confirm">{i18n.t.dash.hosts.moveAction}</Button>
    </Dialog.Footer>
    <DialogClose />
  </Dialog.Content>
</Dialog.Root>
