import { contextBridge, ipcRenderer } from "electron";

async function transfer(name: string, ...args: unknown[]): Promise<unknown> {
  const result: unknown = await ipcRenderer.invoke("pdmux:transfers:" + name, ...args);
  if (result && typeof result === "object" && "ok" in result) {
    if (result.ok === true && "value" in result) return result.value;
    if (result.ok === true) return undefined;
    if ("code" in result && typeof result.code === "string") throw Object.assign(new Error(result.code), { code: result.code });
  }
  throw Object.assign(new Error("FILES_TRANSFER_IO"), { code: "FILES_TRANSFER_IO" });
}

const given = (argument: string): boolean => process.argv?.includes(argument) ?? false;
const local = given("--pdmux-local-runtime=1");
/**
 * This window is for one page (`app-windows.ts`), and the page finds only what it may use there: a control
 * of the first window would be drawn and then refused by the main process.
 */
const onePage = given("--pdmux-page-window=1");

contextBridge.exposeInMainWorld("pdmuxDesktop", Object.freeze({
  isDesktop: true,
  platform: process.platform,
  ...(local ? {
    preferences: Object.freeze({ read: (): Promise<unknown> => ipcRenderer.invoke("pdmux:preferences:read"), ...(onePage ? {} : { save: (value: unknown): Promise<unknown> => ipcRenderer.invoke("pdmux:preferences:save", value) }) }),
  } : {}),
  ...(local && !onePage ? { connection: Object.freeze({
    connect: (url?: string): Promise<unknown> => ipcRenderer.invoke("pdmux:connection:connect", url),
    authenticate: (code: string): Promise<unknown> => ipcRenderer.invoke("pdmux:connection:authenticate", code),
    workspace: (id: string | null): Promise<unknown> => ipcRenderer.invoke("pdmux:connection:workspace", id),
    disconnect: (): Promise<unknown> => ipcRenderer.invoke("pdmux:connection:disconnect"),
    open: (page: "account" | "admin"): Promise<unknown> => ipcRenderer.invoke("pdmux:connection:open", page),
    onChanged: (listener: () => void): (() => void) => { const handler = (): void => listener(); ipcRenderer.on("pdmux:connection:changed", handler); return () => { ipcRenderer.removeListener("pdmux:connection:changed", handler); }; },
  }), actions: Object.freeze({ run: (action: "backup" | "open-data" | "check-updates"): Promise<void> => ipcRenderer.invoke("pdmux:desktop:action", action), onSettings: (listener: () => void): (() => void) => { const handler = (): void => listener(); ipcRenderer.on("pdmux:settings:open", handler); return () => { ipcRenderer.removeListener("pdmux:settings:open", handler); }; } }),
    localAgent: Object.freeze({ status: (): Promise<unknown> => ipcRenderer.invoke("pdmux:local-agent:status"), retry: (): Promise<unknown> => ipcRenderer.invoke("pdmux:local-agent:retry") }),
    serverLink: Object.freeze({ status: (): Promise<unknown> => ipcRenderer.invoke("pdmux:server-link:status"), set: (enabled: boolean): Promise<unknown> => ipcRenderer.invoke("pdmux:server-link:set", enabled) }),
  } : {}),
  ...(onePage ? {} : { notifications: Object.freeze({
    show: (notice: { id: string; title: string; body: string; path: string; server?: boolean }): Promise<unknown> => ipcRenderer.invoke("pdmux:notifications:show", notice),
    close: (id: string): Promise<unknown> => ipcRenderer.invoke("pdmux:notifications:close", id),
    status: (): Promise<unknown> => ipcRenderer.invoke("pdmux:notifications:status"),
    badge: (count: number): Promise<unknown> => ipcRenderer.invoke("pdmux:notifications:badge", count),
    onOpen: (listener: (target: { id: string; path: string }) => void): (() => void) => {
      const handler = (_event: unknown, target: unknown): void => {
        if (target && typeof target === "object" && "id" in target && "path" in target && typeof target.id === "string" && typeof target.path === "string") listener({ id: target.id, path: target.path });
      };
      ipcRenderer.on("pdmux:notifications:open", handler);
      return () => { ipcRenderer.removeListener("pdmux:notifications:open", handler); };
    },
  }),
  transfers: Object.freeze({
    pickFolder: (): Promise<unknown> => transfer("pick-folder"),
    read: (token: string, path: string, offset: number, length: number): Promise<unknown> => transfer("read", token, path, offset, length),
    release: (token: string): Promise<unknown> => transfer("release", token),
    download: (hostId: string, id: string): Promise<unknown> => transfer("download", hostId, id),
    status: (id: string): Promise<unknown> => transfer("status", id),
    pauseDownload: (id: string): Promise<unknown> => transfer("pause-download", id),
    cancelDownload: (id: string): Promise<unknown> => transfer("cancel-download", id),
  }) }),
}));
