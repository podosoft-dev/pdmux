import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";
import { APP_TEXT_SIZES } from "./cn.extensions";

// The text sizes app.css and the application add to Tailwind's. tailwind-merge takes an unknown
// `text-*` class for a colour, so `cn("text-muted-foreground", "text-ui")`
// dropped the colour and `cn("text-sm", "text-ui")` kept both sizes.
const twMerge = extendTailwindMerge({
  extend: { theme: { text: ["2xs", "ui", ...APP_TEXT_SIZES] } },
});

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export type WithoutChild<T> = T extends { child?: unknown } ? Omit<T, "child"> : T;
export type WithoutChildren<T> = T extends { children?: unknown } ? Omit<T, "children"> : T;
export type WithoutChildrenOrChild<T> = WithoutChildren<WithoutChild<T>>;
export type WithElementRef<T, U extends HTMLElement = HTMLElement> = T & { ref?: U | null };
