import { HostIconDto } from "./host-icon.dto";
import { Transform } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  Min,
  ValidateBy,
  type ValidationOptions,
} from "class-validator";
import { ACCOUNT_LABEL_MAX, accountLabel, isProviderId } from "@pdmux/core";

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === "string" ? value.trim() : value;

/**
 * A map of provider id to account label. An empty label is allowed — it is how a
 * label is removed — and anything else must be a label `accountLabel` keeps, so a
 * typo is refused rather than silently dropped.
 */
function IsAccountLabels(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: "isAccountLabels",
      validator: {
        validate: (value: unknown): boolean => {
          if (!value || typeof value !== "object" || Array.isArray(value)) return false;
          const entries = Object.entries(value as Record<string, unknown>);
          return entries.length <= 16 && entries.every(([provider, label]) =>
            isProviderId(provider) && typeof label === "string" && (label.trim() === "" || accountLabel(label) !== null));
        },
        defaultMessage: (): string =>
          `accountLabels must map provider ids to labels of at most ${ACCOUNT_LABEL_MAX} characters`,
      },
    },
    options,
  );
}

/** Every field optional; `null` clears the optional text columns. */
export class UpdateHostDto extends HostIconDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 64)
  @Matches(/\S/, { message: "label must contain a non-whitespace character" })
  label?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(255)
  address?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  description?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(32)
  @IsString({ each: true })
  @MaxLength(32, { each: true })
  tags?: string[];

  @IsOptional()
  @IsInt()
  @Min(0)
  sortOrder?: number;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  /** Replaces the host's account labels whole; an empty label removes that provider's. */
  @IsOptional()
  @IsAccountLabels()
  accountLabels?: Record<string, string>;
}
