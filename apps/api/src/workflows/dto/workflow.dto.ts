import { IsBoolean, IsObject, IsOptional, IsString, Matches, MaxLength } from "class-validator";

/**
 * A definition to save. Its shape is `pdmux.workflow/v1`, checked by `parseWorkflow`
 * from `@pdmux/core`, which reports every problem with the node it belongs to; this
 * class only says a definition is there.
 */
export class WorkflowSaveDto {
  @IsObject()
  definition!: Record<string, unknown>;
}

export class WorkflowPatchDto {
  @IsBoolean()
  enabled!: boolean;
}

export class WorkflowRunDto {
  /** Values for the workflow's declared inputs, by key; checked and coerced against their types. */
  @IsOptional()
  @IsObject()
  inputs?: Record<string, unknown>;
}

export class WorkflowDecisionDto {
  @IsString()
  @MaxLength(32)
  @Matches(/^[a-z][a-z0-9_-]{0,31}$/)
  option!: string;
}
