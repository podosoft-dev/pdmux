import { IsString, MaxLength } from "class-validator";
import { MAX_PNG_URL } from "../../common/clean-png";

export class PutIdentityIconDto {
  /** A PNG data URL, as the settings page draws it. */
  @IsString()
  @MaxLength(MAX_PNG_URL)
  image!: string;
}
