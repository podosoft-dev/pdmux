import { CloudConnection, registerDesktopProtocol } from "./cloud-connection.js";
import { LocalAgent } from "./local-agent.js";
import { LINK_SETTING_FILE, ServerLink, systemLinkDependencies, type ServerLinkAccount, type ServerLinkStatus, type ServerLinkTarget } from "./server-link.js";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  screen,
  session,
  shell,
  Tray,
} from "electron";
import electronUpdater from "electron-updater";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { PAGE_WINDOW_ARGUMENT, PageWindows, besideWindow, movesWithin, signInPageShown } from "./app-windows.js";
import { userDataDirectory } from "./user-data.js";
import { BackupService } from "./backup.js";
import { desktopStartUrl, loadDesktopConfig, type DesktopConfig } from "./config.js";
import { desktopMessages } from "./i18n.js";
import { logError } from "./log.js";
import { RuntimeRecovery, recoverySteps, windowToAsk } from "./runtime-recovery.js";
import { appPermission, certificateMatches, guardNavigation } from "./security.js";
import { StackManager, type RuntimeLayout } from "./stack-manager.js";
import { UpdateCoordinator } from "./updater.js";
import { UpdateWindow } from "./update-window.js";
import { DesktopFileTransfers } from "./file-transfers.js";
import { TerminalPreferencesFile } from "./terminal-preferences.js";
import { DesktopNotifications } from "./notifications.js";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const { autoUpdater } = electronUpdater;
let mainWindow: BrowserWindow | undefined;
let tray: Tray | undefined;
let stack: StackManager | undefined;
let fileTransfers: DesktopFileTransfers | undefined;
let cloud: CloudConnection | undefined;
let localAgent: LocalAgent | undefined;
let serverLink: ServerLink | undefined;
let linkTimer: ReturnType<typeof setTimeout> | undefined;
let pendingDeepLink: string | undefined;
let quitting = false;
let runtimeStop: Promise<void> | undefined;

function stopRuntime(): Promise<void> {
  if (runtimeStop) return runtimeStop;
  cloud?.close(); cloud = undefined;
  const running = stack;
  const transfers = fileTransfers;
  const agent = localAgent; localAgent = undefined;
  // The link outlives the app by design; only its timer stops here.
  clearTimeout(linkTimer); linkTimer = undefined; serverLink = undefined;
  stack = undefined;
  fileTransfers = undefined;
  for (const name of ["pdmux:desktop:action", "pdmux:local-agent:status", "pdmux:local-agent:retry", "pdmux:preferences:read", "pdmux:preferences:save", "pdmux:server-link:status", "pdmux:server-link:set"]) ipcMain.removeHandler(name);
  runtimeStop = Promise.resolve(transfers?.close())
    .finally(() => agent?.stop())
    .finally(() => running?.close())
    .finally(() => { runtimeStop = undefined; });
  return runtimeStop;
}

function runtimeLayout(userData: string): RuntimeLayout {
  const root = app.isPackaged ? process.resourcesPath : resolve(moduleDirectory, "../../..");
  const dataDirectory = join(userData, "runtime");
  return {
    bunExecutable: app.isPackaged
      ? join(process.resourcesPath, "bin", process.platform === "win32" ? "bun.exe" : "bun")
      : process.env.PDMUX_BUN_EXECUTABLE ?? "bun",
    apiEntry: join(root, app.isPackaged ? "api/main.js" : "apps/api/dist-desktop/main.js"),
    migrateEntry: join(root, app.isPackaged ? "api/desktop-migrate.js" : "apps/api/dist-desktop/desktop-migrate.js"),
    webEntry: join(root, app.isPackaged ? "web/index.js" : "apps/web/build-desktop/index.js"),
    dataDirectory,
    filesDirectory: join(dataDirectory, "files"),
    databasePath: join(dataDirectory, "pdmux.sqlite"),
    secretPath: join(dataDirectory, "auth.secret"),
    agentReleaseDirectory: !app.isPackaged && process.env.PDMUX_DESKTOP_AGENT_RELEASE_DIR ? resolve(process.env.PDMUX_DESKTOP_AGENT_RELEASE_DIR) : join(root, app.isPackaged ? "web/client/agent" : "apps/web/build-desktop/client/agent"),
  };
}

function backupService(layout: RuntimeLayout, retention: number): BackupService {
  const script = app.isPackaged
    ? join(process.resourcesPath, "runtime", "sqlite-backup.mjs")
    : resolve(moduleDirectory, "../resources/sqlite-backup.mjs");
  return new BackupService({
    databasePath: layout.databasePath,
    filesDirectory: layout.filesDirectory,
    backupsDirectory: join(dirname(layout.dataDirectory), "backups"),
    bunExecutable: layout.bunExecutable,
    sqliteBackupScript: script,
  }, retention);
}

/** The first window, or with `pages` one for a page of its own. */
function secureWindow(appUrl: () => string, openPage: (path: string) => void, pages?: { size: number }): BrowserWindow {
  const window = new BrowserWindow({
    title: "PDMux",
    ...(pages ? pageWindowPlace(pages.size) : { width: 1440, height: 960, minWidth: 900, minHeight: 640 }),
    show: false,
    webPreferences: {
      preload: join(moduleDirectory, "preload.cjs"),
      additionalArguments: [...(stack ? ["--pdmux-local-runtime=1"] : []), ...(pages ? [PAGE_WINDOW_ARGUMENT] : [])],
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      plugins: true,
      webSecurity: true,
    },
  });
  guardNavigation(window.webContents, appUrl, { external: (url) => void shell.openExternal(url), page: openPage });
  window.once("ready-to-show", () => window.show());
  return window;
}

/** ⚠ Not smaller: with 480 or less inside the frame the page takes the layout of a phone, which leads back into the app. */
function pageWindowPlace(open: number): Electron.BrowserWindowConstructorOptions {
  const opener = (BrowserWindow.getFocusedWindow() ?? mainWindow)?.getBounds() ?? screen.getPrimaryDisplay().workArea;
  return { ...besideWindow(opener, screen.getDisplayMatching(opener).workArea, open), minWidth: 640, minHeight: 560 };
}

function configureRemoteCertificatePin(config: DesktopConfig): void {
  if (config.mode !== "remote") return;
  const remoteHost = new URL(config.url).hostname;
  session.defaultSession.setCertificateVerifyProc((request, callback) => {
    if (request.hostname !== remoteHost) {
      callback(-3);
      return;
    }
    callback(certificateMatches(
      request.hostname,
      request.certificate.fingerprint,
      config.url,
      config.certificatePins,
    ) ? 0 : -2);
  });
}

async function authenticateLocal(webUrl: string, userData: string): Promise<string | undefined> {
  if (!stack) return;
  const profiles = await stack.profiles();
  let profileId: string | undefined;
  const selectionPath = join(userData, "local-profile.json");
  try {
    const saved: unknown = JSON.parse(await readFile(selectionPath, "utf8"));
    if (saved && typeof saved === "object" && "profileId" in saved && typeof saved.profileId === "string" && profiles.some(row => row.id === saved.profileId)) profileId = saved.profileId;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  if (!profileId && profiles.length > 1) {
    const chosen = await dialog.showMessageBox({
      title: "PDMux", message: desktopMessages(app.getLocale()).selectProfile,
      buttons: profiles.map(row => `${row.name} (${row.email})`), noLink: true,
    });
    profileId = profiles[chosen.response]?.id;
    if (!profileId) throw new Error("No local profile selected");
  }
  const response = await stack.localSession(profileId);
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";")[0] ?? "";
    const separator = pair.indexOf("=");
    if (separator < 1) continue;
    await session.defaultSession.cookies.set({ url: webUrl, name: pair.slice(0, separator), value: pair.slice(separator + 1), httpOnly: true, sameSite: "lax" });
  }
  await stack.control("attach");
  const result = await response.json() as { profileId: string };
  await writeFile(selectionPath, JSON.stringify(result), { mode: 0o600 });
  return result.profileId;
}

/**
 * Reconciles the server link and decides when to look again. A computer still waiting for its first
 * sync, or a server that could not be reached, is retried on a timer. A blocked link, the setting
 * off and a signed-out desktop are settled: only the next trigger (sign-in, app start, the setting)
 * tries again, so a blocked computer never asks the server on a timer.
 */
function reconcileLink(how: "reconcile" | "connected" = "reconcile"): void {
  const link = serverLink;
  if (!link) return;
  clearTimeout(linkTimer); linkTimer = undefined;
  void (how === "connected" ? link.connected() : link.reconcile()).then((status: ServerLinkStatus) => {
    if (serverLink !== link) return;
    const retry = status.phase === "preparing" ? 10_000 : status.phase === "error" || status.phase === "not-installed" ? 120_000 : 0;
    if (retry) linkTimer = setTimeout(reconcileLink, retry);
  }).catch(() => logError("Reconcile the server link", "DESKTOP_LINK_FAILED"));
}

function linkAccountOf(value: unknown): ServerLinkAccount | undefined {
  const account = value && typeof value === "object" && "account" in value ? value.account as Partial<ServerLinkAccount> | null : null;
  return typeof account?.serverUrl === "string" && typeof account.accountKey === "string" && typeof account.userId === "string" ? { serverUrl: account.serverUrl, accountKey: account.accountKey, userId: account.userId } : undefined;
}

function linkTargetOf(value: unknown): ServerLinkTarget | undefined {
  if (!value || typeof value !== "object" || !("target" in value)) return undefined;
  const target = value.target;
  if (!target || typeof target !== "object") return undefined;
  const fields = ["serverUrl", "accountKey", "userId", "deviceId", "key", "hostId"] as const;
  const record = target as Record<string, unknown>;
  if (!fields.every(name => typeof record[name] === "string")) return undefined;
  return { serverUrl: String(record.serverUrl), accountKey: String(record.accountKey), userId: String(record.userId), deviceId: String(record.deviceId), key: String(record.key), hostId: String(record.hostId) };
}

async function initialize(): Promise<void> {
  const userData = app.getPath("userData");
  const config = await loadDesktopConfig(join(userData, "desktop.json"));
  const messages = desktopMessages(app.getLocale());
  const layout = runtimeLayout(userData);
  const backup = backupService(layout, config.mode === "local" ? config.backupRetention : 5);
  let appUrl: string;
  let localProfileId: string | undefined;
  let computer: string | undefined;
  /** The host this computer is. While the local agent starts again it does not say so, and the last answer holds. */
  const thisComputer = (): string | undefined => (computer = localAgent?.status().hostId ?? computer);
  const openPage = (path: string): void => { thisComputer(); pages.open(path); };
  const pages: PageWindows<BrowserWindow> = new PageWindows({
    make: () => secureWindow(() => appUrl, openPage, pages),
    appUrl: () => appUrl,
    toFirst: (path) => {
      const first = mainWindow, target = new URL(path, appUrl).href;
      if (!first) return;
      const there = first.webContents.getURL() === target, moves = movesWithin(first.webContents, 1_500);
      first.show();
      first.focus();
      // The page goes there by itself and keeps what it holds, as after a click on a notification.
      first.webContents.send("pdmux:notifications:open", { id: "", path });
      // Only the dashboard listens: an account or admin page stays where it is, and is replaced.
      void moves.then(async (moved) => { if (!moved && !there && !first.isDestroyed()) await first.loadURL(target); })
        .catch((error: unknown) => logError("Open a page in the first window", error));
    },
    failed: (error) => logError("Open a page in its own window", error),
  });
  const endConnection = (): void => pages.endConnection(thisComputer());
  /** Around what takes a while, such as a backup: the server's hosts can be opened until it is over. */
  const endConnectionAround = async <T>(work: () => Promise<T>): Promise<T> => { endConnection(); try { return await work(); } finally { endConnection(); } };

  if (config.mode === "local") {
    try { await stat(layout.databasePath); await backup.create("update"); }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
    const recovery = new RuntimeRecovery({
      restart: async () => {
        if (!stack) throw new Error("Desktop runtime is not running");
        return (await stack.restart()).webUrl;
      },
      steps: (webUrl) => recoverySteps({
        follow: () => { appUrl = webUrl; fileTransfers?.setAppUrl(webUrl); },
        signIn: () => authenticateLocal(webUrl, userData),
        resumeServer: () => cloud?.setAppUrl(webUrl),
        openWindow: () => { pages.follow(); return mainWindow?.loadURL(desktopStartUrl(webUrl, "local")); },
        startAgent: () => localAgent?.start(),
        reconcileLink: () => reconcileLink(),
      }),
      gaveUp: async (why) => {
        // What is left of the runtime ends: the other process may still be running.
        await stack?.halt().catch((error: unknown) => logError("Stop the desktop runtime", error));
        const options = { type: "error" as const, title: "PDMux", message: messages.runtimeFailed, detail: messages.runtimeFailedWhy.replace("{why}", () => why),
          buttons: [messages.runtimeRetry, messages.quit], defaultId: 0, cancelId: 0, noLink: true };
        const window = windowToAsk(mainWindow);
        const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
        if (response === 1) app.quit();
        return response === 0;
      },
      quitting: () => quitting,
      failed: logError,
    });
    stack = new StackManager(layout, {}, (name, end) => {
      logError("Handle desktop runtime exit", "Desktop runtime exited unexpectedly", { name, end });
      void recovery.exited(`${name} ${end}`);
    });
    appUrl = (await stack.start()).webUrl;
    localProfileId = await authenticateLocal(appUrl, userData);
    if (localProfileId) {
      localAgent = new LocalAgent(stack, layout, localProfileId);
      await localAgent.start();
    }
  } else {
    appUrl = config.url;
    configureRemoteCertificatePin(config);
  }

  const window = secureWindow(() => appUrl, openPage);
  mainWindow = window;
  const allowed = appPermission((contents) => contents === window.webContents || pages.has(contents), () => Boolean(stack), () => appUrl);
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) => allowed(contents, permission, details));
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => callback(allowed(contents, permission, details)));
  fileTransfers = new DesktopFileTransfers(window, session.defaultSession, appUrl, userData);
  await fileTransfers.initialize();
  if (stack && localProfileId) {
    const runtime = stack;
    /** What the local API says of this computer on the server: `target`, its row there, and `account`, the connection. */
    const linkAnswer = async (): Promise<unknown> => {
      const hostId = localAgent?.status().hostId;
      return hostId ? runtime.control("link-target", { hostId }) : undefined;
    };
    serverLink = new ServerLink({
      ...systemLinkDependencies,
      settingFile: () => localAgent?.file(LINK_SETTING_FILE),
      agent: () => localAgent?.embedded(),
      signedIn: () => cloud?.signedIn() ?? false,
      account: async () => linkAccountOf(await linkAnswer()),
      target: async () => linkTargetOf(await linkAnswer()),
      request: (method, path, body) => {
        if (!cloud) throw new Error("Sign in first");
        return cloud.serverRequest(method, path, body);
      },
    });
    cloud = new CloudConnection(window, stack, appUrl, userData, localProfileId, () => endConnectionAround(() => backup.create("manual")), config.mode === "local" ? config.serverUrl : config.url, {
      connected: () => reconcileLink("connected"),
      beforeSessionEnds: () => endConnectionAround(async () => { clearTimeout(linkTimer); await serverLink?.release().catch(() => logError("Remove the server link", "DESKTOP_LINK_FAILED")); }),
      // The link stays (server-link.ts `sessionEnded`): only the status changes.
      sessionEnded: () => { endConnection(); clearTimeout(linkTimer); void serverLink?.sessionEnded().catch(() => logError("Reconcile the server link", "DESKTOP_LINK_FAILED")); },
    });
    await cloud.initialize();
    setInterval(() => {
      // No answer while the runtime starts again: the next one tells.
      cloud?.connectionOver(async () => (await runtime.localRequest("/desktop/status")).json()).then((over) => {
        // The other windows hold terminals of the connection that is over, as when the person ends it.
        if (over) endConnection();
      }).catch(() => undefined);
    }, 5_000);
    // A saved session reconnects on its own and reconciles then. This covers a desktop that starts
    // signed out (an installed link is left alone and the status says it is still reachable) and an
    // app update (a new bundled agent).
    reconcileLink();
  }
  if (pendingDeepLink) { await cloud?.handleUrl(pendingDeepLink); pendingDeepLink = undefined; }
  window.on("close", (event) => {
    if (quitting || !config.closeToTray) return;
    event.preventDefault();
    mainWindow?.hide();
  });
  if (!stack) {
    // A remote server's sign-in is the page's own, and the next person signs in on the same one.
    const signedOut = (_event: unknown, url: string): void => { if (signInPageShown(url)) pages.closeAll(); };
    window.webContents.on("did-navigate", signedOut);
    window.webContents.on("did-navigate-in-page", signedOut);
  }
  // Without close-to-tray the app ends with its first window, and not with the last of the others.
  window.once("closed", () => pages.closeAll());

  const updateBackup = config.mode === "local"
    ? backup
    : { create: (_reason: "update"): Promise<string> => Promise.resolve(userData) };
  const updateWindow = new UpdateWindow(window, messages, error => logError("Show desktop update progress", error));
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  const updater = new UpdateCoordinator(app.isPackaged, autoUpdater, updateBackup, async () => {
    window.show();
    const result = await dialog.showMessageBox(window, {
      type: "info",
      message: messages.updateReady,
      buttons: [messages.updateInstall, messages.updateLater],
      defaultId: 0,
      cancelId: 1,
    });
    return result.response === 0;
  }, async () => {
    // Squirrel.Mac closes windows before before-quit, so disable close-to-tray first.
    quitting = true;
    await stopRuntime();
  }, updateWindow);
  const requireSender = (event: Electron.IpcMainInvokeEvent, own = event.sender === window.webContents): void => {
    if (!own || event.senderFrame !== event.sender.mainFrame || new URL(event.senderFrame.url).origin !== new URL(appUrl).origin) throw new Error("Desktop origin required");
  };
  if (stack) {
    const preferences = new TerminalPreferencesFile(join(userData, "terminal-preferences.json"));
    // All that a page in a window of its own may ask for: its terminal looks as in the first window.
    ipcMain.handle("pdmux:preferences:read", event => { requireSender(event, event.sender === window.webContents || pages.has(event.sender)); return preferences.read(); });
    ipcMain.handle("pdmux:preferences:save", (event, value: unknown) => { requireSender(event); return preferences.save(value); });
    ipcMain.handle("pdmux:desktop:action", async (event, action: unknown) => {
      requireSender(event);
      if (action === "backup") { const path = await backup.create("manual"); await dialog.showMessageBox(window, { message: messages.backupComplete, detail: path }); }
      else if (action === "open-data") { const error = await shell.openPath(userData); if (error) throw new Error("Cannot open desktop data"); }
      else if (action === "check-updates") await updater.check(true).catch(error => logError("Check desktop update", error));
      else throw new Error("Unknown desktop action");
    });
    ipcMain.handle("pdmux:local-agent:status", event => { requireSender(event); return localAgent?.status(); });
    ipcMain.handle("pdmux:server-link:status", event => { requireSender(event); return serverLink?.status(); });
    ipcMain.handle("pdmux:server-link:set", async (event, enabled: unknown) => {
      requireSender(event);
      if (typeof enabled !== "boolean") throw new Error("Invalid setting");
      clearTimeout(linkTimer); linkTimer = undefined;
      const status = await serverLink?.setEnabled(enabled);
      if (status?.phase === "preparing") linkTimer = setTimeout(reconcileLink, 10_000);
      return status;
    });
    // A setting saved while the agent was starting is applied once it is ready.
    ipcMain.handle("pdmux:local-agent:retry", async event => { requireSender(event); await localAgent?.start(true); reconcileLink(); return localAgent?.status(); });
  }
  // Personal notices as OS notifications (docs/NOTIFICATIONS.md). On both modes: a remote
  // window reads its server's feed the same way the local shell reads the embedded API's.
  const notifications = new DesktopNotifications({
    appUrl: () => appUrl,
    factory: (options) => new Notification(options),
    supported: () => Notification.isSupported(),
    open: ({ id, path }) => {
      mainWindow?.show();
      mainWindow?.focus();
      window.webContents.send("pdmux:notifications:open", { id, path });
    },
    // The count the rail's attention badge shows; macOS and Linux (Unity) draw it, Windows has none.
    setBadge: (count) => app.setBadgeCount(count),
    serverOrigin: () => cloud?.serverOrigin() ?? null,
    openExternal: (url) => void shell.openExternal(url),
  });
  ipcMain.handle("pdmux:notifications:show", (event, value: unknown) => { requireSender(event); return notifications.show(value); });
  ipcMain.handle("pdmux:notifications:close", (event, value: unknown) => { requireSender(event); return notifications.close(value); });
  ipcMain.handle("pdmux:notifications:status", event => { requireSender(event); return notifications.status(); });
  ipcMain.handle("pdmux:notifications:badge", (event, value: unknown) => { requireSender(event); return notifications.badge(value); });
  autoUpdater.on("error", (error: Error) => logError("Update desktop application", error));
  autoUpdater.on("download-progress", progress => updater.progress(progress));

  const icon = nativeImage.createFromPath(join(app.isPackaged ? process.resourcesPath : resolve(moduleDirectory, "../resources"), "tray.png"));
  if (icon.isEmpty()) throw new Error("Desktop tray image is missing");
  const traySize = process.platform === "darwin" ? 20 : 24;
  tray = new Tray(icon.resize({ width: traySize, height: traySize }));
  tray.setToolTip("PDMux");
  tray.on("double-click", () => mainWindow?.show());
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: messages.show, click: () => mainWindow?.show() },
    ...(config.mode === "local" ? [{ label: messages.settings, click: () => { mainWindow?.show(); window.webContents.send("pdmux:settings:open"); } }] : []),
    { label: messages.checkUpdates, click: () => { void updater.check(true).catch((error: unknown) => logError("Check desktop update", error)); } },
    { type: "separator" },
    { label: messages.quit, click: () => { quitting = true; app.quit(); } },
  ]));
  await window.loadURL(localAgent?.status().phase === "failed" ? new URL("/connection", appUrl).href : desktopStartUrl(appUrl, config.mode));
  void updater.check().catch((error: unknown) => logError("Check desktop update", error));
}

// Keep the legacy profile location when changing the visible application name.
app.setPath("userData", join(app.getPath("appData"), "pdmux-desktop"));
app.setName("PDMux");
const profile = userDataDirectory(process.argv);
if (profile) {
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  app.setPath("userData", profile);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  registerDesktopProtocol();
  app.on("open-url", (event, url) => {
    event.preventDefault();
    if (cloud) void cloud.handleUrl(url).catch(() => logError("Authenticate desktop connection", "Authorization failed"));
    else pendingDeepLink = url;
  });
  app.on("second-instance", (_event, args) => {
    const url = args.find(value => value.startsWith("dev.podosoft.pdmux:/"));
    if (url) void cloud?.handleUrl(url).catch(() => logError("Authenticate desktop connection", "Authorization failed"));
    mainWindow?.show();
    mainWindow?.focus();
  });
  app.on("activate", () => mainWindow?.show());
  app.on("before-quit", (event) => {
    quitting = true;
    if (!stack && !fileTransfers && !localAgent && !runtimeStop) return;
    event.preventDefault();
    void stopRuntime()
      .catch((error: unknown) => logError("Stop desktop runtime", error))
      .finally(() => app.quit());
  });
  void app.whenReady().then(initialize).catch((error: unknown) => {
    logError("Initialize desktop application", error);
    dialog.showErrorBox("PDMux", error instanceof Error ? error.message : String(error));
    app.quit();
  });
}
