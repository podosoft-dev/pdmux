import { Type } from "class-transformer";
import { ArrayMaxSize, IsArray, IsString, IsUUID, MaxLength, ValidateIf, ValidateNested } from "class-validator";

/** `{ tag }` or `{ hostId }`; the service refuses both and neither. */
export class AiCliTargetDto {
  @ValidateIf((_, value) => value !== undefined) @IsString() @MaxLength(64) tag?: string;
  @ValidateIf((_, value) => value !== undefined) @IsUUID() hostId?: string;
}

/** ⚠ A VERSION AND WHERE IT GOES, AND NOTHING ELSE. A script, an address or a command is an unknown field, which is refused. */
export class SetAiCliInstallDto {
  @IsString() @MaxLength(64) version!: string;
  @IsArray() @ArrayMaxSize(64) @ValidateNested({ each: true }) @Type(() => AiCliTargetDto) targets!: AiCliTargetDto[];
}

/** What `SetAiCliInstallDto` takes, with the program that is in the path there. */
export class PreviewAiCliInstallDto extends SetAiCliInstallDto {
  @IsString() @MaxLength(64) programId!: string;
}

/** One host, or every host it stands on. */
export class ApplyAiCliInstallDto {
  @ValidateIf((_, value) => value !== undefined) @IsUUID() hostId?: string;
}
