import { IsIn, IsString, MaxLength, ValidateIf } from "class-validator";
import { MAX_ICON_URL } from "../host-icon";

export class HostIconDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsIn(["auto", "preset", "upload"])
  iconMode?: "auto" | "preset" | "upload";

  @ValidateIf((_, value) => value != null)
  @IsString()
  @MaxLength(64)
  iconKey?: string;

  @ValidateIf((_, value) => value != null)
  @IsString()
  @MaxLength(MAX_ICON_URL)
  iconImage?: string;
}
