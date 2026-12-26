import { api } from "#lib/api.js";
import type { HostView } from "#lib/dashboard/types.js";
import type { Answer, Connection, Dispatch, Message, Outgoing, Provider, Summary, Target } from "./model";

export type Index = { conversations: Summary[]; retentionDays: number; canManage: boolean };
/** `outgoing`: oldest first; an older server says none. */
export type History = { conversation: Summary; messages: Message[]; next: string | null; outgoing?: Outgoing[] };
type Start = { hostId: string; provider: Provider; model?: string; cwd?: string; name?: string };
type Receipt = { dispatch: Dispatch };

const path = (id: string): string => `/conversations/${encodeURIComponent(id)}`;

export const conversationsApi = {
  hosts: (): Promise<HostView[]> => api.get("/hosts"),
  list: (): Promise<Index> => api.get("/conversations"),
  history: (id: string, before?: string): Promise<History> => api.get(path(id) + (before ? `?before=${encodeURIComponent(before)}` : "")),
  retention: (days: number): Promise<{ retentionDays: number }> => api.put("/conversations/retention", { days }),
  connect: ({ hostId, backend, sessionKey, provider }: Connection): Promise<{ conversation: Summary }> =>
    api.post("/conversations", { hostId, backend, sessionKey, provider }),
  disconnect: (id: string): Promise<{ ok: boolean }> => api.post(`${path(id)}/disconnect`, {}),
  start: (options: Start): Promise<Receipt & { target: Target }> => api.post("/conversations/start", { ...options, requestId: crypto.randomUUID() }),
  /** With `outgoing` the server has stored the prompt and delivers it itself: there is no receipt to ask for. */
  send: (id: string, text: string, requestId: string): Promise<Receipt & { outgoing?: Outgoing }> => api.post(`${path(id)}/send`, { text, requestId }),
  /** Removes one from the list; 404 when it is gone. `expect`: only while it still waits, 409 once it is being or was delivered. */
  removeOutgoing: (id: string, outgoingId: string, expect?: "waiting"): Promise<{ ok: boolean }> =>
    api.del(`${path(id)}/outgoing/${encodeURIComponent(outgoingId)}${expect ? `?expect=${expect}` : ""}`),
  answer: (id: string, answer: Answer): Promise<Receipt> => api.post(`${path(id)}/answer`, { ...answer, requestId: crypto.randomUUID() }),
  dispatch: (id: string): Promise<Receipt> => api.get(`/terminal/dispatches/${encodeURIComponent(id)}`),
};
