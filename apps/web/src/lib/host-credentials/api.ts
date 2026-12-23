/**
 * Host credentials as the settings page and the tag fields ask for them. A stored value is never answered, so nothing
 * here has one to give back: it goes in with a create or an update.
 */
import type { HostCredentialInput, HostCredentialList, HostCredentialPreview, HostCredentialPreviewRequest, HostCredentialUpdate, HostCredentialView } from "@pdmux/core";
import { api } from "#lib/api.js";
import { errorCode } from "#lib/dashboard/api.js";

const one = (id: string): string => `/host-credentials/${encodeURIComponent(id)}`;

export const credentialsApi = {
  list: (): Promise<HostCredentialList> => api.get<HostCredentialList>("/host-credentials"),
  create: (input: HostCredentialInput): Promise<HostCredentialView> => api.post<HostCredentialView>("/host-credentials", input),
  update: (id: string, input: HostCredentialUpdate): Promise<HostCredentialView> => api.put<HostCredentialView>(one(id), input),
  remove: (id: string): Promise<{ id: string; name: string }> => api.del<{ id: string; name: string }>(one(id)),
  preview: (request: HostCredentialPreviewRequest): Promise<HostCredentialPreview> => api.post<HostCredentialPreview>("/host-credentials/preview", request),
};

/** Who is refused the list has nothing to be told of it: the server judges the tag itself when it is saved. */
const NOT_FOR_YOU: ReadonlySet<string> = new Set(["FLEET_ADMIN_REQUIRED", "CREDENTIAL_PERSON_REQUIRED", "CREDENTIALS_UNAVAILABLE"]);

/** Credentials for a page about something else: `null` where this person or this app has none to see. Throws when it could not be asked. */
export async function ifAllowed<T>(ask: () => Promise<T>): Promise<T | null> {
  try {
    return await ask();
  } catch (cause) {
    if (NOT_FOR_YOU.has(errorCode(cause))) return null;
    throw cause;
  }
}
