/**
 * Every dashboard call the browser makes, in one module.
 *
 * The browser never dials the API directly: `$lib/api` points at this app's own
 * origin and the SvelteKit server proxies `/api/*` onwards with the session cookie.
 * Keeping the paths here (rather than inline in components) means a route rename is
 * one edit, and every caller gets the same typed answer.
 */
import { ApiError, createApiClient } from "@podosoft/podokit-api-client";
import type { CommitDetail, GitBlob, GitTree, WorkingDiff } from "@pdmux/protocol";
import { hostIconUrl } from "./identity";
import { hostsFrom, type HostsFrom } from "./listed-hosts";
import { api } from "#lib/api.js";
import type { TerminalSlot } from "@pdmux/core";
import type { FsDirView, PictureSending } from "@pdmux/ui";
import type {
  AgentEnrollmentView,
  AgentTokenView,
  McpKeyView,
  HeldKeyPermission,
  KeyPermissionList,
  KeyPermissionName,
  McpTokenPolicy,
  McpTokenView,
  MintedMcpToken,
  MintedMcpKey,
  AgentUpdateCommand,
  CreatedHost,
  DetailResponse,
  FleetSettingsView,
  FleetUpdateResult,
  HostGitRootView,
  HostServiceView,
  HostView,
  HostIconInput,
  MetricsResponse,
  MintedAgentEnrollment,
  MintedAgentToken,
  LayoutView,
  LayoutSet,
  PrefsView,
  RepoGraphResponse,
  RepoRow,
  FsFileView,
  CloudflareDiscoveryView,
  CloudflareIntegrationView,
  ServiceExposureView,
} from "./types";

export interface HostInput extends HostIconInput {
  label: string;
  address?: string | null;
  description?: string | null;
  tags?: string[];
  /** Replaces the host's account labels whole; an empty label removes one. */
  accountLabels?: Record<string, string>;
}

export interface ServiceInputDto {
  label: string;
  port: number;
  probe?: "tcp" | "http" | "none";
  path?: string;
  urlTemplate?: string | null;
  enabled?: boolean;
}

/**
 * The error code a failure carries, or a transport marker.
 *
 * Callers branch on this, never on the message: the message is localised prose from
 * the server and changing it must not change behaviour (AGENTS.md).
 */
export function errorCode(cause: unknown): string {
  if (cause instanceof ApiError) return cause.code;
  return "NETWORK_ERROR";
}

export const hostsApi = {
  iconUrl: hostIconUrl,
  /** `tell` hears what a desktop app's list belongs to (`listed-hosts.ts`); the client hands on bodies only. */
  list: (tell?: (from: HostsFrom | null) => void): Promise<HostView[]> =>
    createApiClient({
      fetch: (async (...request: Parameters<typeof fetch>) => {
        const response = await fetch(...request);
        tell?.(hostsFrom(response.headers));
        return response;
      }) as typeof fetch,
    }).get<HostView[]>("/hosts"),
  get: (id: string): Promise<HostView> => api.get<HostView>(`/hosts/${id}`),
  /**
   * Registers the host AND returns its first enrollment code, in one request.
   *
   * A row in a table is not a machine — the step that makes it one needs a code, so
   * handing it back here is what turns "register a host" into a single operator
   * action. `enrollment` may be `null` (the mint failed, the host did not): the
   * install dialog falls back to minting one itself.
   */
  create: (input: HostInput): Promise<CreatedHost> => api.post<CreatedHost>("/hosts", input),
  update: (id: string, input: Partial<HostInput>): Promise<HostView> =>
    api.patch<HostView>(`/hosts/${id}`, input),
  /**
   * Hand this host to another account.
   *
   * The row moves whole — tokens, services and history hang off its id, so the
   * agent keeps running and is never reinstalled. It simply stops being ours.
   */
  move: (id: string, targetEmail: string): Promise<HostView> =>
    api.post<HostView>(`/hosts/${id}/move`, { targetEmail }),
  remove: (id: string): Promise<{ id: string; label: string; credentialsLeft?: string[] }> =>
    api.del<{ id: string; label: string; credentialsLeft?: string[] }>(`/hosts/${id}`),
  setEnabled: (id: string, enabled: boolean): Promise<HostView> =>
    api.put<HostView>(`/hosts/${id}/enabled`, { enabled }),
  // The whole order travels, not the moved pair: that makes a reorder idempotent
  // and immune to a dropped click.
  reorder: (ids: string[]): Promise<HostView[]> => api.put<HostView[]>("/hosts/reorder", { ids }),
  /** `false` ends a desktop-shared host's direct connection and blocks new ones; `true` lifts the block. 204. */
  setDesktopLink: (id: string, allowed: boolean): Promise<void> =>
    api.put<void>(`/hosts/${id}/desktop-link`, { allowed }),
};

export const servicesApi = {
  list: (hostId: string): Promise<HostServiceView[]> =>
    api.get<HostServiceView[]>(`/hosts/${hostId}/services`),
  create: (hostId: string, input: ServiceInputDto): Promise<HostServiceView> =>
    api.post<HostServiceView>(`/hosts/${hostId}/services`, input),
  update: (hostId: string, id: string, input: Partial<ServiceInputDto>): Promise<HostServiceView> =>
    api.patch<HostServiceView>(`/hosts/${hostId}/services/${id}`, input),
  remove: (hostId: string, id: string): Promise<{ id: string; label: string }> =>
    api.del<{ id: string; label: string }>(`/hosts/${hostId}/services/${id}`),
  reorder: (hostId: string, ids: string[]): Promise<HostServiceView[]> =>
    api.put<HostServiceView[]>(`/hosts/${hostId}/services/reorder`, { ids }),
};

export interface ServiceExposureInput {
  hostname: string;
  mode: "access" | "public";
  originScheme: "http" | "https";
  noTlsVerify?: boolean;
  confirmPublic?: boolean;
}

export type SettingsTarget = "local" | "server";
function settingsPath(path: string, target: SettingsTarget): string {
  return target === "server" ? `/desktop/server${path}` : path;
}

export const cloudflareApi = {
  get: (target: SettingsTarget = "local"): Promise<CloudflareIntegrationView | null> =>
    api.get<CloudflareIntegrationView | null>(settingsPath("/integrations/cloudflare", target)),
  discover: (apiToken: string, target: SettingsTarget = "local"): Promise<CloudflareDiscoveryView> =>
    api.post<CloudflareDiscoveryView>(settingsPath("/integrations/cloudflare/discover", target), { apiToken }),
  connect: (input: {
    apiToken: string;
    zoneId: string;
    baseDomain: string;
    accessPolicyId: string;
  }, target: SettingsTarget = "local"): Promise<CloudflareIntegrationView> =>
    api.put<CloudflareIntegrationView>(settingsPath("/integrations/cloudflare", target), input),
  disconnect: (target: SettingsTarget = "local"): Promise<{ disconnected: true }> =>
    api.del<{ disconnected: true }>(settingsPath("/integrations/cloudflare", target)),
  exposures: (hostId: string): Promise<ServiceExposureView[]> =>
    api.get<ServiceExposureView[]>(`/hosts/${hostId}/exposures`),
  expose: (hostId: string, serviceId: string, input: ServiceExposureInput): Promise<ServiceExposureView> =>
    api.post<ServiceExposureView>(`/hosts/${hostId}/services/${serviceId}/exposures`, input),
  updateExposure: (
    hostId: string,
    serviceId: string,
    exposureId: string,
    input: ServiceExposureInput,
  ): Promise<ServiceExposureView> =>
    api.patch<ServiceExposureView>(
      `/hosts/${hostId}/services/${serviceId}/exposures/${exposureId}`,
      input,
    ),
  removeExposure: (hostId: string, serviceId: string, exposureId: string): Promise<{ id: string; hostname: string }> =>
    api.del<{ id: string; hostname: string }>(
      `/hosts/${hostId}/services/${serviceId}/exposures/${exposureId}`,
    ),
};

/**
 * ⚠ A CHANGE HERE PUSHES A NEW CONFIG TO THE AGENT, so the git graph fills in
 * seconds rather than at the next reconnect. That is the server's doing
 * (`notifyChanged`), but it is why the card can refresh the repo list right
 * after a write instead of telling somebody to come back later.
 */
export const gitRootsApi = {
  list: (hostId: string): Promise<HostGitRootView[]> =>
    api.get<HostGitRootView[]>(`/hosts/${hostId}/git-roots`),
  create: (hostId: string, path: string): Promise<HostGitRootView> =>
    api.post<HostGitRootView>(`/hosts/${hostId}/git-roots`, { path }),
  update: (
    hostId: string,
    id: string,
    input: { path?: string; enabled?: boolean },
  ): Promise<HostGitRootView> =>
    api.patch<HostGitRootView>(`/hosts/${hostId}/git-roots/${id}`, input),
  remove: (hostId: string, id: string): Promise<{ id: string; path: string }> =>
    api.del<{ id: string; path: string }>(`/hosts/${hostId}/git-roots/${id}`),
};

export const tokensApi = {
  list: (hostId: string): Promise<AgentTokenView[]> => api.get<AgentTokenView[]>(`/hosts/${hostId}/tokens`),
  /**
   * `expiresInDays` is omitted rather than sent as null when the token should
   * never expire: the API declares it optional, and `forbidNonWhitelisted` means
   * a field is either one it accepts or a 400 — "absent" is the only way to say
   * never.
   */
  mint: (hostId: string, name: string, expiresInDays?: number): Promise<MintedAgentToken> =>
    api.post<MintedAgentToken>(`/hosts/${hostId}/tokens`, {
      name,
      ...(expiresInDays === undefined ? {} : { expiresInDays }),
    }),
  rotate: (hostId: string, id: string): Promise<MintedAgentToken> =>
    api.post<MintedAgentToken>(`/hosts/${hostId}/tokens/${id}/rotate`),
  revoke: (hostId: string, id: string): Promise<AgentTokenView> =>
    api.del<AgentTokenView>(`/hosts/${hostId}/tokens/${id}`),
};

/**
 * Enrollment codes — the short-lived secret the one-line installer redeems.
 *
 * `create` is the only call that ever returns the plaintext, and minting again
 * REPLACES whatever code the host had. That is why "regenerate" is one button and
 * not a revoke-then-mint pair: two live codes for one host would mean a mistyped
 * one still works.
 */
export const enrollmentsApi = {
  /**
   * `tokenExpiresInDays` is the operator's choice of how long the token this code
   * buys should live; omitted means never, which is what a real host wants.
   *
   * ⚠ A BODY IS SENT EVEN WHEN THERE IS NOTHING TO SAY. Without one the client
   * sends no `content-type`, and Express 5's json parser then leaves `req.body`
   * UNDEFINED rather than `{}` — so the route would be reading a property off
   * nothing. The API tolerates the absence too; this is the half that stops it
   * from ever happening.
   */
  create: (hostId: string, tokenExpiresInDays?: number): Promise<MintedAgentEnrollment> =>
    api.post<MintedAgentEnrollment>(
      `/hosts/${hostId}/enrollments`,
      tokenExpiresInDays === undefined ? {} : { tokenExpiresInDays },
    ),
  /** State only — the code is never in this answer, by design. */
  current: (hostId: string): Promise<AgentEnrollmentView | null> =>
    api.get<AgentEnrollmentView | null>(`/hosts/${hostId}/enrollments/current`),
  revoke: (hostId: string, id: string): Promise<AgentEnrollmentView> =>
    api.del<AgentEnrollmentView>(`/hosts/${hostId}/enrollments/${id}`),
};

/**
 * "Replace yourself with this build" — one host, or a batch.
 *
 * The fleet call answers with an OUTCOME rather than throwing on partial failure:
 * some hosts started, some refused, some were never reached. A caller that only
 * looked at "did it throw" would report a stopped rollout as a success.
 */
export const agentUpdateApi = {
  host: (hostId: string, input: { version?: string | null; force?: boolean } = {}): Promise<AgentUpdateCommand> =>
    api.post<AgentUpdateCommand>(`/hosts/${hostId}/agent/update`, input),
  fleet: (hostIds: string[], version: string): Promise<FleetUpdateResult> =>
    api.post<FleetUpdateResult>("/fleet/agent/update", { hostIds, version }),
};

export const metricsApi = {
  series: (hostId: string, windowSec: number): Promise<MetricsResponse> =>
    api.get<MetricsResponse>(`/hosts/${hostId}/metrics?window=${windowSec}`),
};

// Bound each snapshot request so a stalled connection cannot block every later
// refresh or target change. The ordinary same-origin client still owns the wire.
const gitSnapshotApi = createApiClient({
  fetch: Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> =>
      globalThis.fetch(input, { ...init, signal: AbortSignal.timeout(15_000) }),
    { preconnect: globalThis.fetch.preconnect },
  ),
});

export const gitApi = {
  repos: (hostId: string): Promise<RepoRow[]> => gitSnapshotApi.get<RepoRow[]>(`/hosts/${hostId}/repos`),
  /**
   * "Do a pass now" — the endpoint that already existed for the host card's refresh.
   *
   * `remote` is the one that leaves the machine: it runs `ls-remote`, which reads the
   * remote's refs and writes nothing to the checkout. It is never on the agent's own
   * timer, so this call is the only way it ever happens.
   */
  collect: (hostId: string, what: "repos" | "remote"): Promise<{ hostId: string; what: string }> =>
    gitSnapshotApi.post<{ hostId: string; what: string }>(`/hosts/${hostId}/collect`, { what }),
  graph: (hostId: string, repoId: string): Promise<RepoGraphResponse> =>
    gitSnapshotApi.get<RepoGraphResponse>(`/hosts/${hostId}/repos/${repoId}`),
  // Fetched on a click and never with the graph: bodies and patches were 58% of a
  // feed nobody had asked to see (ARCHITECTURE §4).
  commitDetail: (hostId: string, repoId: string, sha: string): Promise<DetailResponse<CommitDetail>> =>
    api.get<DetailResponse<CommitDetail>>(`/hosts/${hostId}/repos/${repoId}/commits/${sha}/detail`),
  workingDiff: (hostId: string, repoId: string): Promise<DetailResponse<WorkingDiff>> =>
    gitSnapshotApi.get<DetailResponse<WorkingDiff>>(`/hosts/${hostId}/repos/${repoId}/working-diff`),
  /**
   * The paths that existed at a commit — metadata only.
   *
   * ⚠ TWO CALLS, NOT ONE. This is a few thousand names and sizes; the files under
   * them are the whole repository. Fetching contents with the listing would send
   * megabytes to draw a list nobody has clicked into.
   */
  commitTree: (hostId: string, repoId: string, sha: string): Promise<DetailResponse<GitTree>> =>
    api.get<DetailResponse<GitTree>>(`/hosts/${hostId}/repos/${repoId}/commits/${sha}/tree`),
  commitBlob: (hostId: string, repoId: string, sha: string, path: string): Promise<DetailResponse<GitBlob>> =>
    api.get<DetailResponse<GitBlob>>(
      `/hosts/${hostId}/repos/${repoId}/commits/${sha}/blob?path=${encodeURIComponent(path)}`,
    ),
};

/**
 * Reaching a pane's scrollback, which is inside the multiplexer on the host.
 *
 * Both of these run one `tmux` command through the agent's `exec` capability and touch
 * nothing else — in particular, neither ever sends a key to the program in the pane.
 * See `apps/api/src/terminal/terminal-mux.controller.ts` for why that matters.
 */
/**
 * Send bytes and report how many are out.
 *
 * ⚠ `XMLHttpRequest`, NOT `fetch`, AND THAT IS THE WHOLE REASON IT IS HERE.
 * `fetch` has no upload-progress event — the only way to get one is a
 * `ReadableStream` body, which needs HTTP/2 and is refused outright by several
 * browsers. A 200 MB upload with no progress bar reads as a hung page.
 */
function postBytes(
  url: string,
  body: Blob,
  onProgress: (sent: number, total: number) => void,
  signal?: AbortSignal,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", url);
    // The API reads the socket itself for this type; anything Express parses
    // would be buffered whole before the handler ever ran.
    request.setRequestHeader("content-type", "application/octet-stream");
    request.upload.addEventListener("progress", (event) => {
      onProgress(event.loaded, event.lengthComputable ? event.total : body.size);
    });
    request.addEventListener("load", () => resolve({ status: request.status, text: request.responseText }));
    request.addEventListener("error", () => reject(new Error("Upload failed")));
    request.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    signal?.addEventListener("abort", () => request.abort());
    request.send(body);
  });
}

export const terminalApi = {
  rename: (hostId: string, sessionId: string | undefined, name: string, tmuxId?: string): Promise<{ name: string }> =>
    api.post<{ name: string }>(`/terminal/${hostId}/sessions/rename`, { backend: tmuxId ? "tmux" : "native", ...(tmuxId ? { tmuxId } : { sessionId }), name }),
  terminate: (hostId: string, session: string, sessionId?: string, tmuxId?: string): Promise<{ ok: true }> => api.post<{ ok: true }>(`/terminal/${hostId}/sessions/terminate`, { session, ...(tmuxId ? { tmuxId } : { sessionId }), backend: tmuxId ? "tmux" : "native" }),
  /** Switch automated input into one session on or off. Off also ends its lease. */
  setAutomation: (hostId: string, enabled: boolean, sessionId?: string, tmuxId?: string): Promise<{ enabled: boolean }> =>
    api.post<{ enabled: boolean }>(`/terminal/${hostId}/sessions/automation`, { backend: tmuxId ? "tmux" : "native", ...(tmuxId ? { tmuxId } : { sessionId }), enabled }),
  /** Whether a note that waits in the session may wake it; only where automated input is on (409 `SESSION_AUTOMATION_OFF`). */
  setWakeOnNotes: (hostId: string, wakeOnNotes: boolean, sessionId?: string, tmuxId?: string): Promise<{ wakeOnNotes: boolean }> =>
    api.post<{ wakeOnNotes: boolean }>(`/terminal/${hostId}/sessions/automation`, { backend: tmuxId ? "tmux" : "native", ...(tmuxId ? { tmuxId } : { sessionId }), wakeOnNotes }),
  /**
   * Put a picture on the session's host and learn its path there (docs/FILE-TRANSFERS.md, "Pictures put into a
   * session"). The body is the bytes and nothing else: the server names the file.
   */
  picture: async (slot: TerminalSlot, body: Blob, { signal, onShare }: PictureSending): Promise<{ path: string }> => {
    const session: Record<string, string> = slot.tmuxId && slot.backend !== "native" ? { backend: "tmux", tmuxId: slot.tmuxId } : { backend: "native", sessionId: slot.sessionId ?? "" };
    const url = `/api/terminal/${encodeURIComponent(slot.hostId)}/sessions/picture?${new URLSearchParams(session)}`;
    const { status, text } = await postBytes(url, body, (sent, total) => onShare(total > 0 ? sent / total : 1), signal);
    const answer = jsonOf(text) as { path?: unknown; error?: { code?: unknown } } | null;
    if (status >= 200 && status < 300 && typeof answer?.path === "string") return { path: answer.path };
    const code = answer?.error?.code;
    throw new ApiError(typeof code === "string" ? code : "PICTURE_NOT_TAKEN", `The picture was not taken (${status})`, status);
  },
  releaseLease: (leaseId: string): Promise<{ released: boolean }> => api.del<{ released: boolean }>(`/terminal/leases/${leaseId}`),
  copyMode: (hostId: string, session: string, action: "enter" | "exit"): Promise<{ ok: true }> =>
    api.post<{ ok: true }>(`/terminal/${hostId}/copy-mode`, { session, action }),
  /**
   * Raw capture lines, escapes and all — the browser is what turns them into colour.
   *
   * `screenOnly` is the host saying a FULL-SCREEN program owns the pane, so what came back is
   * that program's current screen and the multiplexer kept nothing above it. It is the
   * difference between "your history is short" and "there is no history to fetch", and only
   * the host can tell them apart (`#{alternate_on}`).
   */
  history: (hostId: string, session: string, backend?: "native" | "tmux", sessionId?: string): Promise<{ lines: string[]; reachedOldest: boolean; screenOnly: boolean }> =>
    api.post<{ lines: string[]; reachedOldest: boolean; screenOnly: boolean }>(`/terminal/${hostId}/history`, { session, backend, sessionId }),
};

/**
 * A host's own files, under the account the agent runs as.
 *
 * ⚠ NOTHING IS CACHED, and that is the difference from the git tree beside it. A
 * tree is immutable per sha and can be kept forever; a directory is true for an
 * instant, so somebody who creates a file and refreshes has to see it.
 */
export const filesApi = {
  list: (hostId: string, path: string): Promise<FsDirView> =>
    api.get<FsDirView>(`/hosts/${hostId}/files?path=${encodeURIComponent(path)}`),
  /** `temp`: `path` is absolute, under the host's temporary folder, as `resolve` named it. */
  read: (hostId: string, path: string, temp = false): Promise<FsFileView> =>
    api.get<FsFileView>(`/hosts/${hostId}/files/content?path=${encodeURIComponent(path)}${temp ? "&root=temp" : ""}`),
  /**
   * Which printed paths are files a terminal session can open. `session` is the reference the
   * pane attached with; each answer is a home-relative path for `read`, or `temp` (an absolute
   * path under the host's temporary folder, for `read` and `url` with `temp`), or neither. An older
   * server sends no `temp` at all, which is the same as `null`.
   */
  resolve: (hostId: string, session: string, paths: readonly string[]): Promise<{ entries: { path: string; file: string | null; temp?: string | null }[] }> =>
    api.get<{ entries: { path: string; file: string | null; temp?: string | null }[] }>(
      `/hosts/${hostId}/files/resolve?session=${encodeURIComponent(session)}${paths.map((path) => `&path=${encodeURIComponent(path)}`).join("")}`,
    ),
  /**
   * A URL, not a fetch — and that is the design, not a shortcut.
   *
   * ⚠ FETCHING IT OURSELVES WOULD MEAN HOLDING THE WHOLE FILE IN MEMORY to hand
   * back a blob URL, which fails on exactly the large files this exists for. Given
   * a URL instead, the browser streams it to disk with its own progress, its own
   * cancel, and its own resume — and the same URL is what an `<img>` reads for the
   * preview. `inline` is a REQUEST, not a decision: the server renders only what
   * is on its allowlist.
   */
  url: (hostId: string, path: string, inline = false, temp = false): string =>
    `/api/hosts/${hostId}/files/download?path=${encodeURIComponent(path)}${inline ? "&inline=1" : ""}${temp ? "&root=temp" : ""}`,
  /** Upload one file, reporting progress. */
  upload: async (
    hostId: string,
    path: string,
    file: File,
    onProgress: (sent: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<void> => {
    const { status, text } = await postBytes(`/api/hosts/${hostId}/files/upload?path=${encodeURIComponent(path)}`, file, onProgress, signal);
    if (status < 200 || status >= 300) throw new Error(messageOfResponse(text) ?? `Upload failed (${status})`);
  },
  remove: (hostId: string, path: string, recursive: boolean): Promise<{ removed: number; error: string | null }> =>
    api.del<{ removed: number; error: string | null }>(
      `/hosts/${hostId}/files?path=${encodeURIComponent(path)}${recursive ? "&recursive=1" : ""}`,
    ),
};

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The API's error envelope, when the failure came back as one. */
function messageOfResponse(text: string): string | null {
  const error = (jsonOf(text) as { error?: { message?: unknown } } | null)?.error;
  return typeof error?.message === "string" ? error.message : null;
}

/**
 * The header that names the screen saving a layout, so the change notice that comes back on the
 * event stream can be told apart from another screen's (`ShellState.writer`).
 */
export const LAYOUT_WRITER_HEADER = "x-pdmux-writer";
/**
 * Which set of layouts a write was made on (`PrefsView.layoutSet`), so an edit that arrives after
 * the desktop app signed in or out is refused (`LAYOUT_SET_CHANGED`) and not written into the other set.
 */
export const LAYOUT_SET_HEADER = "x-pdmux-layout-set";
const layoutHeaders = (writer: string | null, set: LayoutSet | undefined): { headers?: Record<string, string> } => {
  const headers = { ...(writer ? { [LAYOUT_WRITER_HEADER]: writer } : {}), ...(set ? { [LAYOUT_SET_HEADER]: set } : {}) };
  return Object.keys(headers).length > 0 ? { headers } : {};
};

export const prefsApi = {
  read: (): Promise<PrefsView> => api.get<PrefsView>("/prefs"),
  /**
   * Save the grid into an existing layout. No `isDefault`: the server keeps whatever the row
   * has, so a screen saving its grid never takes the default back from the layout another
   * screen made the default.
   */
  putLayout: (name: string, payload: Record<string, unknown>, writer: string | null = null, baseRevision: number | null = null, set?: LayoutSet): Promise<LayoutView> =>
    api.put<LayoutView>(`/prefs/layouts/${encodeURIComponent(name)}`, baseRevision === null ? { payload } : { payload, baseRevision }, layoutHeaders(writer, set)),
  createLayout: (label: string, payload: Record<string, unknown>, writer: string | null = null, set?: LayoutSet): Promise<LayoutView> =>
    api.post<LayoutView>("/prefs/layouts", { label, payload }, layoutHeaders(writer, set)),
  renameLayout: (name: string, label: string, writer: string | null = null, set?: LayoutSet): Promise<LayoutView> =>
    api.patch<LayoutView>(`/prefs/layouts/${encodeURIComponent(name)}`, { label }, layoutHeaders(writer, set)),
  deleteLayout: (name: string, writer: string | null = null, set?: LayoutSet): Promise<unknown> =>
    api.del<unknown>(`/prefs/layouts/${encodeURIComponent(name)}`, layoutHeaders(writer, set)),
  putHostPref: (hostId: string, widgets: Record<string, unknown>): Promise<unknown> =>
    api.put<unknown>(`/prefs/hosts/${hostId}`, { widgets }),
};

export const fleetApi = {
  settings: (target: SettingsTarget = "local"): Promise<FleetSettingsView> => api.get<FleetSettingsView>(settingsPath("/fleet/settings", target)),
  /**
   * Writes the settings that CHANGED and answers with the whole document.
   *
   * A partial body is the point, not an optimisation: the endpoint upserts only the
   * keys it is given, so sending the untouched ones would stamp this browser's view
   * over an edit a colleague made in between. `Partial` is also exactly what the DTO
   * declares — and `forbidNonWhitelisted` means anything it does not declare is a 400,
   * so the patch is built from the settings keys and nothing else.
   */
  updateSettings: (input: Partial<FleetSettingsView>, target: SettingsTarget = "local"): Promise<FleetSettingsView> =>
    api.put<FleetSettingsView>(settingsPath("/fleet/settings", target), input),
};

/**
 * The credential a coding CLI presents to `<origin>/mcp`.
 *
 * `create` is the only call that ever returns the plaintext — the server stores a
 * hash, so there is no "show it again". Revocation is immediate and permanent;
 * there is no rotate, because minting a second key is the same two clicks and
 * leaves the first one's `lastUsedAt` intact as evidence.
 */
export const mcpKeysApi = {
  list: (hostId: string): Promise<McpKeyView[]> => api.get<McpKeyView[]>(`/hosts/${hostId}/mcp-keys`),
  mint: (hostId: string, input: { label: string; expiresInDays: number; scopes: string[] }): Promise<MintedMcpKey> =>
    api.post<MintedMcpKey>(`/hosts/${hostId}/mcp-keys`, input),
  revoke: (hostId: string, id: string): Promise<McpKeyView> =>
    api.del<McpKeyView>(`/hosts/${hostId}/mcp-keys/${id}`),
};

/**
 * The credential that reaches a whole fleet.
 *
 * ⚠ NO HOST ID ANYWHERE. The scope comes from the session, and a person sees and
 * revokes their own tokens in the scope they are currently in — there is no path
 * that lists somebody else's, and no parameter that could ask for one.
 */
export const mcpTokensApi = {
  policy: (): Promise<McpTokenPolicy> => api.get<McpTokenPolicy>("/account/mcp-tokens/policy"),
  list: (): Promise<McpTokenView[]> => api.get<McpTokenView[]>("/account/mcp-tokens"),
  mint: (input: { label: string; expiresInDays: number; tier: string }): Promise<MintedMcpToken> =>
    api.post<MintedMcpToken>("/account/mcp-tokens", input),
  revoke: (id: string): Promise<McpTokenView> => api.del<McpTokenView>(`/account/mcp-tokens/${id}`),
};

/** What a person's own API keys may do beyond their access level, each for a limited time. */
export const keyPermissionsApi = {
  list: (): Promise<KeyPermissionList> => api.get<KeyPermissionList>("/account/api-key-permissions"),
  give: (input: { keyId: string; permissions: KeyPermissionName[]; days: number }): Promise<{ permissions: HeldKeyPermission[] }> =>
    api.post<{ permissions: HeldKeyPermission[] }>("/account/api-key-permissions", input),
  takeBack: (id: string): Promise<unknown> => api.del<unknown>(`/account/api-key-permissions/${id}`),
};
