/**
 * The routes that hand a credential to its hosts, and what they answer (`docs/CONTRACTS.md` C8): sending again,
 * the sessions still on a value, what a host keeps, and signing in with a device code. Every field of theirs the pages
 * read is named here and nowhere else.
 */
import { ApiError } from "@podosoft/podokit-api-client";
import type { HostCredentialHostView, HostCredentialWithdrawal } from "@pdmux/core";
import { api } from "#lib/api.js";

/** A host's entry with its open built-in sessions that may have a value of an `env` credential. Absent: none is known of. */
export interface CredentialSessions {
  /** `old`: opened before the present value arrived, at most. `current`: opened since. */
  sessions?: { old: number; current: number };
}
export type CredentialHost = HostCredentialHostView & CredentialSessions;

/** Sends a credential again, or asks again for its removal: on one host, or on all of its hosts. */
export function applyCredential(id: string, hostId?: string): Promise<HostCredentialWithdrawal> {
  return api.post<HostCredentialWithdrawal>(`/host-credentials/${encodeURIComponent(id)}/apply`, hostId === undefined ? {} : { hostId });
}

/** The names of what would stay on the machine if the host were deleted now. */
export async function leftBehindOn(hostId: string): Promise<string[]> {
  return (await api.get<{ leftBehind: string[] }>(`/hosts/${encodeURIComponent(hostId)}/credentials`)).leftBehind;
}

/** The CLIs a host can sign in to with a device code. The server holds the commands. */
export const DEVICE_SIGN_IN_PROGRAMS = ["codex", "gh"] as const;
export type DeviceSignInProgram = (typeof DEVICE_SIGN_IN_PROGRAMS)[number];

export interface DeviceSignInView {
  id: string;
  hostId: string;
  program: string;
  state: "preparing" | "waiting" | "signed-in" | "expired" | "failed";
  /** What the person types on the sign-in page; null until the CLI has printed it. */
  userCode: string | null;
  /** The sign-in page; null when the CLI printed an address that is not the program's own. */
  url: string | null;
  expiresAt: string | null;
  /** Why it failed, as an error code. */
  code: string | null;
  /** The API key that started it; null when a person did. */
  apiKey: { id: string; name: string | null } | null;
}

const signIns = (hostId: string): string => `/hosts/${encodeURIComponent(hostId)}/sign-ins`;
export const signInsApi = {
  start: (hostId: string, program: DeviceSignInProgram): Promise<DeviceSignInView> => api.post<DeviceSignInView>(signIns(hostId), { program }),
  get: (hostId: string, id: string): Promise<DeviceSignInView> => api.get<DeviceSignInView>(`${signIns(hostId)}/${encodeURIComponent(id)}`),
  stop: (hostId: string, id: string): Promise<unknown> => api.del<unknown>(`${signIns(hostId)}/${encodeURIComponent(id)}`),
};

/** The sign-in one of the person's own API keys has under way there, when that is why a start was refused. */
export function signInOfKey(cause: unknown): { id: string; key: string } | null {
  if (!(cause instanceof ApiError) || cause.code !== "SIGN_IN_BUSY") return null;
  const { signInId, apiKey } = (cause.details ?? {}) as { signInId?: string; apiKey?: DeviceSignInView["apiKey"] };
  return signInId && apiKey ? { id: signInId, key: apiKey.name ?? apiKey.id } : null;
}

/** The address as a link, or null: a host printed it, so only a plain https address is one. */
export function signInLink(url: string | null): string | null {
  if (url === null || !URL.canParse(url)) return null;
  const { protocol, username, password } = new URL(url);
  return protocol === "https:" && username === "" && password === "" ? url : null;
}
