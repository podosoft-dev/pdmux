import { IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, Matches, MaxLength, Min } from "class-validator";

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

  /** Start it as a dry run: what writes to an outside service is recorded, not sent. */
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  /** The issue this run is about, by the tracker's key (`owner/repo#12`, `ABC-12`); `issue.find` then skips it as an issue this run already has. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  subject?: string;

  /** The page a person opens for it; an http or https address. */
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  @Matches(/^https?:\/\/\S+$/)
  subjectUrl?: string;
}

export class WorkflowDecisionDto {
  @IsString()
  @MaxLength(32)
  @Matches(/^[a-z][a-z0-9_-]{0,31}$/)
  option!: string;
}

/** The run's revision a person saw: their change applies only if the run is still there. */
export class WorkflowRunRevisionDto {
  @IsInt()
  @Min(0)
  revision!: number;
}

/**
 * Continuing an ended run from a step: the node to start from, and `confirm` when that step
 * types into a session or starts a program there (refused with CONTINUE_CONFIRM_REQUIRED without it).
 */
export class WorkflowRunContinueDto {
  @IsString()
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9_-]{1,64}$/)
  nodeId!: string;

  @IsOptional()
  @IsBoolean()
  confirm?: boolean;
}

/**
 * Cancelling names the revision when it comes from a screen; a script may leave it out.
 * `interrupt` overrides the workflow's `onCancel` for this cancel only.
 */
export class WorkflowRunCancelDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  revision?: number;

  @IsOptional()
  @IsBoolean()
  interrupt?: boolean;
}

/**
 * A change to a step still ahead in a run. `node` is the step's settings for an update
 * or an insert; the run's definition with it applied is checked by `parseWorkflow`.
 */
export class WorkflowRunEditDto extends WorkflowRunRevisionDto {
  @IsIn(["update", "delete", "insert"])
  action!: "update" | "delete" | "insert";

  @IsString()
  @Matches(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)
  nodeId!: string;

  @IsOptional()
  @IsIn(["before", "after"])
  position?: "before" | "after";

  @IsOptional()
  @IsObject()
  node?: Record<string, unknown>;
}
