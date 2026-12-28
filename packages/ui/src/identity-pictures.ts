import { getContext, setContext } from 'svelte';

/** The pictures an application shows in place of the shipped icons, by icon key. `dark` is for a dark screen only. */
export type IdentityPictures = ReadonlyMap<string, { light?: string; dark?: string }>;

const KEY = Symbol('pdmux.identity-pictures');
const NONE: IdentityPictures = new Map();

/**
 * Sets the pictures every `IdentityIcon` below the calling component shows. A function, so that a
 * change reaches them, and a context, so that a server never shows one request's pictures to another.
 */
export function setIdentityPictures(read: () => IdentityPictures): void {
	setContext(KEY, read);
}

/** Call while a component is created. */
export function identityPictures(): () => IdentityPictures {
	return getContext<(() => IdentityPictures) | undefined>(KEY) ?? (() => NONE);
}
