import { IsBoolean, IsInt, IsObject, IsOptional, IsString, MaxLength, Min } from "class-validator";

export class PutLayoutDto {
  @IsObject()
  payload!: Record<string, unknown>;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;

  /** The row's `revision` this layout was made on; a newer one refuses the save (409). Absent: stored as before. */
  @IsOptional()
  @IsInt()
  @Min(0)
  baseRevision?: number;
}

export class PutHostPrefDto {
  @IsObject()
  widgets!: Record<string, unknown>;
}

/** A new saved layout: the name a person typed and the arrangement on their screen. */
export class CreateLayoutDto {
  @IsString()
  @MaxLength(256)
  label!: string;

  @IsObject()
  payload!: Record<string, unknown>;
}

/** Rename a saved layout. Nothing else changes through this route. */
export class UpdateLayoutDto {
  @IsString()
  @MaxLength(256)
  label!: string;
}
