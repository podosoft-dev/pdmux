/**
 * The scope's named HTTP connections: what an `http.request` node may call, and what the
 * settings tab edits. The server never sends a header's value back, so neither does
 * anything here; a row says which headers are set, by name.
 */
import type { HttpConnectionInput, HttpConnectionKind, JiraDeployment } from "@pdmux/core";
import { api } from "#lib/api.js";

export interface HttpConnectionRow {
  id: string;
  name: string;
  baseUrl: string;
  origin: string;
  methods: string[];
  headerNames: string[];
  internal: boolean;
  kind: HttpConnectionKind;
  deployment: JiraDeployment | null;
  siteUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A connection as a request carries it: a header without a value keeps the saved one. */
export type HttpConnectionBody = HttpConnectionInput;

export const connectionsApi = {
  list: (): Promise<{ connections: HttpConnectionRow[] }> => api.get<{ connections: HttpConnectionRow[] }>("/http-connections"),
  create: (body: HttpConnectionBody): Promise<HttpConnectionRow> => api.post<HttpConnectionRow>("/http-connections", body),
  update: (id: string, body: HttpConnectionBody): Promise<HttpConnectionRow> => api.put<HttpConnectionRow>(`/http-connections/${encodeURIComponent(id)}`, body),
  remove: (id: string): Promise<{ id: string; name: string }> => api.del<{ id: string; name: string }>(`/http-connections/${encodeURIComponent(id)}`),
};

/** The connections for a page's load; null when they could not be read, so the editor says it does not know. */
export async function loadConnections(fetch: typeof globalThis.fetch): Promise<HttpConnectionRow[] | null> {
  try {
    const response = await fetch("/api/http-connections");
    return response.ok ? ((await response.json()) as { connections: HttpConnectionRow[] }).connections : null;
  } catch {
    return null;
  }
}
