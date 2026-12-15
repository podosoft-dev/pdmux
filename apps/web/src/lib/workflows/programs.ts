/**
 * The AI programs a scope can start: the catalog the workflow editor offers, and the
 * definitions the settings screen edits. What a program can take is the server's
 * answer (`GET /ai-programs`), built from the agent's own profiles; nothing here
 * repeats it.
 */
import { BUILTIN_PROGRAM_HINTS, programCapsOf, type AiProgramSpec, type ProgramCaps } from "@pdmux/core";
import { AI_PROFILES } from "@pdmux/protocol";
import { api } from "#lib/api.js";
import type { ScopedHost } from "./node-form";

export interface AiProgramRow {
  id: string;
  spec: AiProgramSpec;
  createdAt: string;
  updatedAt: string;
}

export interface AiProgramsView {
  programs: AiProgramRow[];
  catalog: ProgramCaps[];
}

export const aiProgramsApi = {
  list: (): Promise<AiProgramsView> => api.get<AiProgramsView>("/ai-programs"),
  create: (spec: AiProgramSpec): Promise<AiProgramRow> => api.post<AiProgramRow>("/ai-programs", spec),
  update: (id: string, spec: AiProgramSpec): Promise<AiProgramRow> => api.put<AiProgramRow>(`/ai-programs/${encodeURIComponent(id)}`, spec),
  remove: (id: string): Promise<{ id: string; programId: string }> => api.del<{ id: string; programId: string }>(`/ai-programs/${encodeURIComponent(id)}`),
};

/** A blank definition, or one that starts from a built-in's catalog entry. */
export function blankSpec(id = "", from?: Pick<ProgramCaps, "label" | "efforts" | "models">): AiProgramSpec {
  return {
    id,
    label: from?.label ?? id,
    command: id,
    modelArgs: [],
    effortArgs: [],
    efforts: [...(from?.efforts ?? [])],
    models: [...(from?.models ?? [])],
    acceptEditsArgs: [],
    planArgs: [],
    planBypassArgs: [],
    autoArgs: [],
    bypassArgs: [],
    processNames: [],
    listModels: [],
    paste: false,
  };
}

/**
 * Models to suggest for a program: the ones its definition names, then the ones the
 * hosts' copies of it listed (`opencode models`), without repeats.
 */
export function modelChoices(program: ProgramCaps | undefined, hosts: readonly ScopedHost[]): string[] {
  if (!program) return [];
  const out = new Set(program.models);
  for (const host of hosts) {
    const programs = (host.aiPrograms as { programs?: unknown } | null | undefined)?.programs;
    if (!Array.isArray(programs)) continue;
    for (const entry of programs) {
      const record = entry !== null && typeof entry === "object" ? (entry as { id?: unknown; models?: unknown }) : {};
      if (record.id !== program.id || !Array.isArray(record.models)) continue;
      for (const model of record.models) if (typeof model === "string" && model.length > 0) out.add(model);
    }
  }
  return [...out];
}

/**
 * The organization's program catalog for a page load, or null when it cannot be read:
 * the editor then judges starts by the parser alone, and the server's check on save
 * (or when a run's step is changed) still holds.
 */
export async function loadProgramCatalog(fetch: typeof globalThis.fetch): Promise<ProgramCaps[] | null> {
  try {
    const response = await fetch("/api/ai-programs");
    return response.ok ? ((await response.json()) as Pick<AiProgramsView, "catalog">).catalog : null;
  } catch {
    return null;
  }
}

/** The built-in programs alone, for a page whose catalog could not be read. */
const BUILTIN_CATALOG: readonly ProgramCaps[] = AI_PROFILES.map((profile) => programCapsOf(profile, { source: "builtin", ...BUILTIN_PROGRAM_HINTS[profile.id] }));

/** The catalog a page loaded, or the built-in programs when it could not load one. */
export function catalogOf(programs: readonly ProgramCaps[] | null): readonly ProgramCaps[] {
  return programs ?? BUILTIN_CATALOG;
}

/**
 * A built-in program as a definition, for changing how it starts: its own flags, so
 * saving without touching them keeps every option it had. Screen patterns stay empty,
 * which keeps the built-in's screen rules (`profileOfSpec` on the server).
 */
export function builtinSpec(id: string): AiProgramSpec | null {
  const profile = AI_PROFILES.find((candidate) => candidate.id === id);
  if (!profile) return null;
  const hints = BUILTIN_PROGRAM_HINTS[id];
  const launch = profile.launch;
  const permission = (mode: string): string[] => [...(launch?.permission?.find((entry) => entry.mode === mode)?.args ?? [])];
  return {
    ...blankSpec(id, { label: hints?.label ?? id, efforts: hints?.efforts ?? [], models: hints?.models ?? [] }),
    command: launch?.command ?? profile.commands?.[0] ?? id,
    modelArgs: [...(launch?.model ?? [])],
    effortArgs: [...(launch?.effort ?? [])],
    acceptEditsArgs: permission("acceptEdits"),
    planArgs: permission("plan"),
    bypassArgs: permission("bypass"),
    planBypassArgs: permission("planBypass"),
    autoArgs: permission("auto"),
    processNames: [...(profile.names ?? [])],
    listModels: [...(profile.listModels ?? [])],
    paste: launch?.paste ?? false,
  };
}
