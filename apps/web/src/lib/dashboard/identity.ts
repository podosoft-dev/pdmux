import { hostIconKey, type HostIconInfo } from "@pdmux/core";

export function hostIconUrl(hostId: string, imageId: string): string {
  return `/api/hosts/${encodeURIComponent(hostId)}/icon/${encodeURIComponent(imageId)}`;
}

export function hostIdentity(host: HostIconInfo & { id: string }) {
  return {
    icon: hostIconKey(host),
    src: host.iconMode === "upload" && host.iconImageId ? hostIconUrl(host.id, host.iconImageId) : null,
  };
}
