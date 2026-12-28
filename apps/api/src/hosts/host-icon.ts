import { HOST_ICON_KEYS } from "@pdmux/core";
import { randomUUID } from "node:crypto";
import { AppException } from "../common/app-exception";
import { cleanPng, MAX_PNG_URL } from "../common/clean-png";
import type { Host } from "./host.entity";
import type { HostIconDto } from "./dto/host-icon.dto";

export const MAX_ICON_URL = MAX_PNG_URL;

function invalid(): never {
  throw new AppException("HOST_ICON_INVALID", "Choose a preset or a PNG host icon up to 128 pixels on each side", 400);
}

export function changesIcon(input: unknown): boolean {
  if (input === null || typeof input !== "object") return false;
  const { iconMode, iconKey, iconImage } = input as HostIconDto;
  return iconMode !== undefined || iconKey !== undefined || iconImage !== undefined;
}

/** No icon fields on an edit leave the existing icon alone. Its bytes live on the host row. */
export function iconFields(input: HostIconDto, existing?: Host): Partial<Pick<Host, "iconMode" | "iconKey" | "iconImage" | "iconImageId">> {
  const { iconMode, iconKey, iconImage } = input;
  if (!changesIcon(input)) return {};
  if (iconMode === "auto" && iconKey == null && iconImage == null) {
    return { iconMode, iconKey: null, iconImageId: null, iconImage: null };
  }
  if (iconMode === "preset" && iconKey && HOST_ICON_KEYS.includes(iconKey) && iconImage == null) {
    return { iconMode, iconKey, iconImageId: null, iconImage: null };
  }
  if (iconMode === "upload" && iconKey == null) {
    if (iconImage) return { iconMode, iconKey: null, iconImageId: randomUUID(), iconImage: cleanPng(iconImage, invalid) };
    if (iconImage === undefined && existing?.iconMode === "upload" && existing.iconImageId) return {};
  }
  return invalid();
}
