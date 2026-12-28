import type { IdentityPictures } from "@pdmux/ui";

/** One picture a server administrator set in place of an icon, as `GET /identity-icons` lists it. */
export interface IdentityIconRef {
  key: string;
  theme: "light" | "dark";
  imageId: string;
}

/**
 * Where the list and its pictures are read: this server, or, in a desktop app signed in to a server, that
 * server's through the app's own (its hosts and sessions are what the app shows then).
 */
export type IdentityIconSource = "/api" | "/api/desktop/server";

export function identityIconSource(desktop: { local: boolean; connected?: boolean }): IdentityIconSource {
  return desktop.local && desktop.connected ? "/api/desktop/server" : "/api";
}

export function identityIconUrl({ key, theme, imageId }: IdentityIconRef, source: IdentityIconSource = "/api"): string {
  return `${source}/identity-icons/${encodeURIComponent(key)}/${theme}/${encodeURIComponent(imageId)}`;
}

/** The list as `IdentityIcon` reads it. */
export function identityPictureMap(list: readonly IdentityIconRef[], source: IdentityIconSource = "/api"): IdentityPictures {
  const pictures = new Map<string, { light?: string; dark?: string }>();
  for (const ref of list) pictures.set(ref.key, { ...pictures.get(ref.key), [ref.theme]: identityIconUrl(ref, source) });
  return pictures;
}
