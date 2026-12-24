/** The AI CLIs pdmux installs on hosts, as the settings page asks for them (`docs/CONTRACTS.md` C10). */
import type { AiCliApplied, AiCliInput, AiCliInstallList, AiCliInstallView, AiCliPreview } from "@pdmux/core";
import { api } from "#lib/api.js";
import { errorCode } from "#lib/dashboard/api.js";

const one = (programId: string): string => `/ai-cli-installs/${encodeURIComponent(programId)}`;

export const aiCliApi = {
  /** Null in the desktop app, which installs none. */
  async list(): Promise<AiCliInstallList | null> {
    try {
      return await api.get<AiCliInstallList>("/ai-cli-installs");
    } catch (cause) {
      if (errorCode(cause) === "AI_CLI_UNAVAILABLE") return null;
      throw cause;
    }
  },
  preview: (programId: string, input: AiCliInput): Promise<AiCliPreview> => api.post<AiCliPreview>("/ai-cli-installs/preview", { programId, ...input }),
  set: (programId: string, input: AiCliInput): Promise<AiCliInstallView> => api.put<AiCliInstallView>(one(programId), input),
  remove: (programId: string): Promise<{ programId: string }> => api.del<{ programId: string }>(one(programId)),
  /** Starts the tries over: on one host, or on every host where it failed. */
  apply: (programId: string, hostId?: string): Promise<AiCliApplied> => api.post<AiCliApplied>(`${one(programId)}/apply`, hostId === undefined ? {} : { hostId }),
};
