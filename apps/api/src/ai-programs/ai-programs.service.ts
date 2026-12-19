import { AI_PROGRAM_LIMITS, aiProgramProblems, type AiProgramSpec, type ProgramCaps } from "@pdmux/core";
import type { AiProfileInput } from "@pdmux/protocol";
import type { Repository } from "typeorm";
import { AppException } from "../common/app-exception";
import { assertStorable } from "../common/text-cut";
import { ProductLogger } from "../logging/product-logger";
import { agentProfilesOf, programCatalog } from "./ai-program-profiles";
import { AiProgram } from "./ai-program.entity";
import type { AiProgramDto } from "./dto/ai-program.dto";

/** Notified after a definition changes: every connected agent in the scope needs the new profiles. */
export type AiProgramChangeListener = (organizationId: string) => Promise<void> | void;

export interface AiProgramView {
  id: string;
  spec: AiProgramSpec;
  createdAt: string;
  updatedAt: string;
}

function clean(values: readonly string[] | undefined): string[] {
  return (values ?? []).map((value) => value.trim()).filter((value) => value.length > 0);
}

function pattern(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === "" ? undefined : value;
}

/** A request's definition with blanks dropped, as it is stored. */
export function specOf(input: AiProgramDto): AiProgramSpec {
  const spec: AiProgramSpec = {
    id: input.id,
    label: input.label,
    command: input.command,
    modelArgs: clean(input.modelArgs),
    effortArgs: clean(input.effortArgs),
    efforts: clean(input.efforts),
    models: clean(input.models),
    acceptEditsArgs: clean(input.acceptEditsArgs),
    planArgs: clean(input.planArgs),
    bypassArgs: clean(input.bypassArgs),
    planBypassArgs: clean(input.planBypassArgs),
    autoArgs: clean(input.autoArgs),
    processNames: clean(input.processNames),
    listModels: clean(input.listModels),
    paste: input.paste === true,
  };
  for (const field of ["readyPattern", "busyPattern", "waitingPattern", "promptPattern"] as const) {
    const value = pattern(input[field]);
    if (value !== undefined) spec[field] = value;
  }
  // Blank is "the built-in's", as it is for a pattern.
  if (pattern(input.exitText) !== undefined) spec.exitText = input.exitText;
  return spec;
}

/**
 * The AI programs a scope defines, and what follows from them: the profiles its
 * agents get and the catalog its workflow editor offers.
 *
 * ⚠ A CHANGE IS PUSHED, NOT WAITED FOR. The profiles travel in the agent's `config`,
 * which a connected agent applies live (`applyProfiles`); without the push a new
 * program would reach a host only on its next reconnect, and a run started meanwhile
 * would be refused with `PROGRAM_NOT_STARTABLE` on a host that looks connected.
 */
export class AiProgramsService {
  private readonly logger = new ProductLogger(AiProgramsService.name);
  private changeListener: AiProgramChangeListener = () => {};

  constructor(private readonly programs: Repository<AiProgram>) {}

  setChangeListener(listener: AiProgramChangeListener): void {
    this.changeListener = listener;
  }

  async list(organizationId: string): Promise<AiProgramView[]> {
    const rows = await this.programs.find({ where: { organizationId }, order: { programId: "ASC" } });
    return rows.map((row) => this.view(row));
  }

  async specs(organizationId: string): Promise<AiProgramSpec[]> {
    const rows = await this.programs.find({ where: { organizationId }, order: { programId: "ASC" } });
    return rows.map((row) => row.spec);
  }

  /** Every program the scope can start, built-ins included. */
  async catalog(organizationId: string): Promise<ProgramCaps[]> {
    return programCatalog(await this.specs(organizationId));
  }

  /** What `agentConfig.aiProfiles` carries for the scope. */
  async profiles(organizationId: string): Promise<AiProfileInput[]> {
    return agentProfilesOf(await this.specs(organizationId));
  }

  async create(organizationId: string, input: AiProgramDto): Promise<AiProgramView> {
    const spec = this.checked(input);
    if (await this.programs.findOne({ where: { organizationId, programId: spec.id } })) {
      throw new AppException("AI_PROGRAM_ID_TAKEN", `A program ${spec.id} is already defined`, 409);
    }
    if ((await this.programs.count({ where: { organizationId } })) >= AI_PROGRAM_LIMITS.programs) {
      throw new AppException("AI_PROGRAM_LIMIT", `A scope defines at most ${AI_PROGRAM_LIMITS.programs} programs`, 409);
    }
    const saved = await this.programs.save(this.programs.create({ organizationId, programId: spec.id, spec }));
    await this.notifyChanged(organizationId);
    return this.view(saved);
  }

  async update(organizationId: string, id: string, input: AiProgramDto): Promise<AiProgramView> {
    const row = await this.get(organizationId, id);
    const spec = this.checked(input);
    if (spec.id !== row.programId) {
      // The id is what workflows name; renaming one would strand them.
      throw new AppException("AI_PROGRAM_ID_IMMUTABLE", "A program's id does not change; define a new one instead", 400);
    }
    row.spec = spec;
    const saved = await this.programs.save(row);
    await this.notifyChanged(organizationId);
    return this.view(saved);
  }

  async remove(organizationId: string, id: string): Promise<{ id: string; programId: string }> {
    const row = await this.get(organizationId, id);
    await this.programs.delete({ id: row.id });
    await this.notifyChanged(organizationId);
    return { id: row.id, programId: row.programId };
  }

  private async get(organizationId: string, id: string): Promise<AiProgram> {
    const row = /^[0-9a-f-]{36}$/i.test(id) ? await this.programs.findOne({ where: { id, organizationId } }) : null;
    if (!row) throw new AppException("AI_PROGRAM_NOT_FOUND", "AI program not found", 404);
    return row;
  }

  private checked(input: AiProgramDto): AiProgramSpec {
    const spec = specOf(input);
    const problems = aiProgramProblems(spec);
    if (problems.length > 0) {
      const hidden = problems.filter((problem) => problem.code === "AI_PROGRAM_ARGS_SKIP_APPROVALS").map((problem) => problem.field);
      const named = hidden.length > 0 ? ` (${hidden.join(", ")}: a flag that skips approvals belongs in bypassArgs or planBypassArgs)` : "";
      throw new AppException("AI_PROGRAM_INVALID", `The program definition has problems; see details${named}`, 400, { problems });
    }
    assertStorable({ ...spec });
    return spec;
  }

  private view(row: AiProgram): AiProgramView {
    const iso = (value: Date | undefined): string => (value instanceof Date ? value : new Date()).toISOString();
    return { id: row.id, spec: row.spec, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) };
  }

  /** The row is already written, so a failed push is logged rather than failing the edit. */
  private async notifyChanged(organizationId: string): Promise<void> {
    try {
      await this.changeListener(organizationId);
    } catch (error) {
      this.logger.warn(`Config push after an AI program change failed scope=${organizationId}: ${String(error)}`);
    }
  }
}
