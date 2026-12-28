import type { IdentityPictures } from "@pdmux/ui";

/** One picture a server administrator set in place of an icon, as `GET /identity-icons` lists it. */
export interface IdentityIconRef {
  key: string;
  theme: "light" | "dark";
  imageId: string;
}

export function identityIconUrl({ key, theme, imageId }: IdentityIconRef): string {
  return `/api/identity-icons/${encodeURIComponent(key)}/${theme}/${encodeURIComponent(imageId)}`;
}

/** The list as `IdentityIcon` reads it. */
export function identityPictureMap(list: readonly IdentityIconRef[]): IdentityPictures {
  const pictures = new Map<string, { light?: string; dark?: string }>();
  for (const ref of list) pictures.set(ref.key, { ...pictures.get(ref.key), [ref.theme]: identityIconUrl(ref) });
  return pictures;
}
