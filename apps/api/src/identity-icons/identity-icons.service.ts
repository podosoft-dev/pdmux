import { REPLACEABLE_ICON_KEYS } from "@pdmux/core";
import { isUUID } from "class-validator";
import { randomUUID } from "node:crypto";
import type { Repository } from "typeorm";

import { AppException } from "../common/app-exception";
import { cleanPng } from "../common/clean-png";
import { ICON_THEMES, type IconTheme, type IdentityIcon } from "./identity-icon.entity";

export interface IdentityIconRef {
  key: string;
  theme: IconTheme;
  imageId: string;
}

function invalid(): never {
  throw new AppException("IDENTITY_ICON_INVALID", "Choose an icon that can be replaced and a PNG up to 128 pixels on each side", 400);
}

function notFound(): never {
  throw new AppException("IDENTITY_ICON_NOT_FOUND", "Icon picture not found", 404);
}

const themeOf = (theme: string): IconTheme | undefined => ICON_THEMES.find((candidate) => candidate === theme);

/** Which icon and which screen theme a write names; anything else is refused. */
function slotOf(key: string, theme: string): { key: string; theme: IconTheme } {
  const known = themeOf(theme);
  return known && REPLACEABLE_ICON_KEYS.includes(key) ? { key, theme: known } : invalid();
}

export class IdentityIconsService {
  constructor(private readonly icons: Repository<IdentityIcon>) {}

  /** Which pictures there are, without their bytes. A key this build no longer offers is left out. */
  async list(): Promise<IdentityIconRef[]> {
    const rows = await this.icons.find({ select: { key: true, theme: true, imageId: true }, order: { key: "ASC", theme: "ASC" } });
    return rows.filter((row) => REPLACEABLE_ICON_KEYS.includes(row.key)).map(({ key, theme, imageId }) => ({ key, theme, imageId }));
  }

  /** The current picture only: an id that was replaced is not found. */
  async picture(key: string, theme: string, imageId: string): Promise<Buffer> {
    const known = themeOf(theme);
    const row = known && isUUID(imageId)
      ? await this.icons.findOne({ where: { key, theme: known, imageId }, select: { key: true, theme: true, image: true } })
      : null;
    return row ? Buffer.from(row.image, "base64") : notFound();
  }

  /** One statement, so that repeated, parallel and failed writes leave at most one row for a key and theme. */
  async put(key: string, theme: string, image: string): Promise<IdentityIconRef> {
    const slot = slotOf(key, theme);
    const imageId = randomUUID();
    await this.icons.upsert({ ...slot, imageId, image: cleanPng(image, invalid), updatedAt: new Date() }, ["key", "theme"]);
    return { ...slot, imageId };
  }

  /** False when there was no picture. */
  async remove(key: string, theme: string): Promise<boolean> {
    const result = await this.icons.delete(slotOf(key, theme));
    return (result.affected ?? 0) > 0;
  }
}
