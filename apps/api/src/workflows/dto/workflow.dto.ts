import { Type } from "class-transformer";
import { IsArray, ArrayMaxSize, IsBoolean, IsIn, IsInt, IsISO8601, IsObject, IsOptional, IsString, Matches, MaxLength, Min, ValidateNested } from "class-validator";

/**
 * A definition to save. Its shape is `pdmux.workflow/v1`, checked by `parseWorkflow`
 * from `@pdmux/core`, which reports every problem with the node it belongs to; this
 * class only says a definition is there.
 */
export class WorkflowSaveDto {
  @IsObject()
  definition!: Record<string, unknown>;
}

export class WorkflowIssueForgetDto {
  @IsString()
  subject!: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  names?: string[];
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

  /** With `dryRun`: save the issue files for real, to a folder of the run's own that is removed when the run ends. */
  @IsOptional()
  @IsBoolean()
  dryRunFiles?: boolean;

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

/**
 * One node run by itself (`docs/WORKFLOWS.md` §5.10): a saved version's or a draft's (`definition`), with outputs from a past run
 * (`fromRunId`) and given by hand (`outputs`, which win). Each item of `outputs` is checked by `traceGivenOf`.
 */
export class WorkflowNodeRunDto {
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,64}$/)
  nodeId!: string;

  @IsOptional()
  @IsObject()
  definition?: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @Matches(/^[0-9a-fA-F-]{36}$/)
  fromRunId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  outputs?: unknown[];

  /** The workflow's inputs the node reads; with a past run, the run's are the base. */
  @IsOptional()
  @IsObject()
  inputs?: Record<string, unknown>;

  /** The trigger's payload; with a past run, the run's when this is left out. */
  @IsOptional()
  @IsObject()
  trigger?: Record<string, unknown>;

  /** The issue the run is about, as when a run is started; with a past run, the run's when this is left out. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  subject?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  @Matches(/^https?:\/\/\S+$/)
  subjectUrl?: string;

  /** The host to ask on, for a node that works on a session's host. */
  @IsOptional()
  @IsString()
  @Matches(/^[0-9a-fA-F-]{36}$/)
  hostId?: string;
}

export class WorkflowDecisionDto {
  @IsString()
  @MaxLength(32)
  @Matches(/^[a-z][a-z0-9_-]{0,31}$/)
  option!: string;
}

/** The server's drain (`workflow-drain.ts`): on holds new runs back, off starts the ones that waited. */
export class WorkflowDrainDto {
  @IsBoolean()
  draining!: boolean;
}

/** The run's revision a person saw: their change applies only if the run is still there. */
export class WorkflowRunRevisionDto {
  @IsInt()
  @Min(0)
  revision!: number;
}

/** Typing into a session the ended run held that the person read: `typedSinceEnd[]`'s `nodeId` and `typedAt`. */
export class WorkflowSeenTypingDto {
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,64}$/)
  nodeId!: string;

  @IsString()
  @MaxLength(40)
  @IsISO8601({ strict: true })
  seen!: string;
}

/** Trying a step of a stopped run again, or skipping it: `typed` is what the person read of the typing into its sessions. */
export class WorkflowRunReopenDto extends WorkflowRunRevisionDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => WorkflowSeenTypingDto)
  typed?: WorkflowSeenTypingDto[];
}

/**
 * Passing over a step: `branch` is the way the run goes on by, one of the step's own (`skipWays` in `@pdmux/core`). Left out, the run
 * goes on by the step's `success` edges, and is refused where the step has named branches and no such edge.
 */
export class WorkflowRunSkipDto extends WorkflowRunReopenDto {
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,64}$/)
  branch?: string;
}

/** The typing a person saw on the run's page (`stopped[].intervenedAt`): what came after it is not theirs to let pass. */
export class WorkflowLeaseAcknowledgeDto {
  @IsString()
  @MaxLength(40)
  @IsISO8601({ strict: true })
  seen!: string;
}

/**
 * Continuing an ended run from a step: the node to start from, and `confirm` when that step
 * types into a session or starts a program there (refused with CONTINUE_CONFIRM_REQUIRED without it).
 * `typed` is what the person read of the typing into its sessions, as for a retry.
 */
export class WorkflowRunContinueDto {
  @IsString()
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9_-]{1,64}$/)
  nodeId!: string;

  @IsOptional()
  @IsBoolean()
  confirm?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => WorkflowSeenTypingDto)
  typed?: WorkflowSeenTypingDto[];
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

/**
 * A trace of a definition (`docs/WORKFLOWS.md` §5.7): a saved version (`version`, the current one by
 * default) or a draft (`definition`), with outputs taken from a past run (`fromRunId`) and given by
 * hand (`outputs`, which win). Each item of `outputs` is checked by `traceGivenOf`.
 */
export class WorkflowTraceDto {
  @IsOptional()
  @IsObject()
  subjectState?: Record<string, string>;

  @IsOptional()
  @IsInt()
  @Min(1)
  version?: number;

  @IsOptional()
  @IsObject()
  definition?: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  fromRunId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  outputs?: unknown[];

  /** The workflow's inputs; with a past run, the run's are the base. */
  @IsOptional()
  @IsObject()
  inputs?: Record<string, unknown>;

  /** Work out the conditions that match a pattern too. */
  @IsOptional()
  @IsBoolean()
  evaluatePatterns?: boolean;

  /** The trigger's payload; with a past run, the run's is the base. */
  @IsOptional()
  @IsObject()
  trigger?: Record<string, unknown>;

  /** The issue the run would be about, as when a run is started; over the past run's. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  subject?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  @Matches(/^https?:\/\/\S+$/)
  subjectUrl?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  maxVisits?: number;
}
