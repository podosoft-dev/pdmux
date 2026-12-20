import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { drawnTexts, leaves, type Drawn } from "./open-text";
import lists from "./explanations.json";

/**
 * An explanation stands behind the circled i beside its title or its label, not on the page (`docs/COMPONENTS.md` §5).
 *
 * A text that looks like one, drawn in the open by a file of ours, has to be in `explanations.json`:
 * - `stays`: key -> why it stays on the page. `pattern.*` stands for a whole part of the catalogue.
 * - `todo`: group -> file -> the keys that still have to go behind a hint. It only gets shorter: moved, dropped with its
 *   key, or written down under `stays`.
 * - `long`: the hints that are longer than three sentences. It only gets shorter as well.
 * - `repeated`: texts that stay where people decide, and that a hint of another page says again.
 */
const WEB = fileURLToPath(new URL("..", import.meta.url));
const ROOT = join(WEB, "..", "..");
const REASONS = ["state", "format", "danger", "error", "empty", "choice"];
const MOST_SENTENCES = 3;

type Catalogue = { [key: string]: Catalogue | string };
const stays = lists.stays as Record<string, string>;
const todo = lists.todo as Record<string, Record<string, string[]>>;
const long = lists.long as string[];
const repeated = lists.repeated as string[];

const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const merge = (one: Catalogue, two: Catalogue): Catalogue => {
  const out = { ...one };
  for (const [key, value] of Object.entries(two)) out[key] = typeof value === "object" && typeof out[key] === "object" ? merge(out[key], value) : value;
  return out;
};
const catalogue = (locale: string): Catalogue => merge(...(["admin-dashboard", "app"].map((part) => JSON.parse(read(`apps/web/src/lib/i18n/catalogs/${part}/${locale}.json`)) as Catalogue) as [Catalogue, Catalogue]));

/** PodoKit's files are changed there: the lock says which they are, not a list here. */
const locked = (JSON.parse(read(".podokit/files.lock")) as { files: Record<string, { tier: string }> }).files;
const ours = (file: string): boolean => !["managed", "assembled"].includes(locked[file]?.tier ?? "");

function sources(): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (folder: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(svelte|ts)$/.test(entry.name)) files.set(relative(ROOT, path).replaceAll("\\", "/"), readFileSync(path, "utf8"));
    }
  };
  walk(join(WEB, "src"));
  return files;
}

/** Sentences of a text: an address, a path, a version, "e.g." or an ellipsis ends none. */
const sentences = (text: string): number => text.trim().split(/(?<=[^\s.][.!?][)”"’']?)(?<!\b(?:e\.g|i\.e)\.)\s+(?=[^\s.a-z])/).length;

const words = (text: string): number => text.trim().split(/\s+/).length;
const NAMED = /(^|[a-z])(help|hint|desc|description|note|intro|subtitle|about|blurb|why|what)$/i;
const NAMED_PART = /(Hints?|Helps?|Blurbs)$/;

/** By its name, or because it is a whole sentence in an element written as secondary text. */
function looksLikeExplanation(drawn: Drawn, text: string): boolean {
  if (words(text) < 3) return false;
  const parts = drawn.key.split(".");
  return NAMED.test(parts.at(-1)!) || parts.slice(1, -1).some((part) => NAMED_PART.test(part)) || (drawn.muted && /[.!?][)”"’']?$/.test(text));
}

const reasonOf = (key: string): string | undefined => {
  if (stays[key]) return stays[key];
  const parts = key.split(".");
  for (let size = parts.length - 1; size > 0; size -= 1) {
    const found = stays[`${parts.slice(0, size).join(".")}.*`];
    if (found) return found;
  }
  return undefined;
};

const english = catalogue("en");
const korean = catalogue("ko");
const flat = (one: Catalogue): Map<string, string> => new Map(leaves(one).map(([key, text]) => [key.replaceAll("/", "."), text]));
const texts = { en: flat(english), ko: flat(korean) };
const page = drawnTexts(sources(), english, ours);
const openAt = new Set(page.open.map((one) => `${one.key} ${one.at}`));
const openKeys = new Set(page.open.map((one) => one.key));
const waiting = new Set(Object.values(todo).flatMap((files) => Object.entries(files).flatMap(([file, keys]) => keys.map((key) => `${key} ${file}`))));
const drawn = (under: string): boolean => (under.endsWith(".*") ? [...openKeys].some((key) => key.startsWith(under.slice(0, -1))) : openKeys.has(under));

describe("explanations of a page", () => {
  it("[TC-PDWEB-506] no explanation is drawn in the open without a written reason", () => {
    const loose = page.open
      .filter((one) => looksLikeExplanation(one, texts.en.get(one.key) ?? "") && !reasonOf(one.key) && !waiting.has(`${one.key} ${one.at}`))
      .map((one) => `${one.at}:${one.line} ${one.key}: "${texts.en.get(one.key)}". Put it behind an InfoHint, or write in test/explanations.json why it stays.`);
    expect(loose).toEqual([]);
  });

  it("[TC-PDWEB-506] the list of texts still to move holds only texts that are still in the open", () => {
    const done = [...waiting].filter((one) => !openAt.has(one)).map((one) => `${one}: no longer in the open there. Take it out of todo in test/explanations.json.`);
    expect(done).toEqual([]);
  });

  it("[TC-PDWEB-505] a text that has to stay is drawn in the open, and not behind a hint", () => {
    const hidden = new Map(page.hints.filter((one) => !openAt.has(`${one.key} ${one.at}`)).map((one) => [one.key, one.at]));
    const wrong = Object.entries(stays).flatMap(([key, reason]) => {
      if (!REASONS.includes(reason)) return [`${key}: "${reason}" is not one of ${REASONS.join(", ")}`];
      const known = key.endsWith(".*") ? [...texts.en.keys()].some((one) => one.startsWith(key.slice(0, -1))) : texts.en.has(key);
      if (!known) return [`${key}: no such text. Take it out of stays in test/explanations.json.`];
      if (!drawn(key)) return [`${key}: stays on the page as "${reason}", and no page draws it in the open.`];
      // A line people choose by may be explained again where the thing itself is.
      const at = reason === "choice" || repeated.includes(key) ? undefined : hidden.get(key);
      return at ? [`${key}: stays on the page as "${reason}", and ${at} has it behind a hint only.`] : [];
    });
    expect(wrong).toEqual([]);
    expect(repeated.filter((key) => !stays[key] || !hidden.has(key)), "not behind a hint any more: take it out of repeated").toEqual([]);
  });

  it("[TC-PDWEB-506] a hint is three sentences at most, in both languages, and holds nothing to press", () => {
    const over = (key: string): boolean => [texts.en, texts.ko].some((one) => sentences(one.get(key) ?? "") > MOST_SENTENCES);
    const keys = [...new Set(page.hints.map((one) => one.key))];
    expect(keys.filter((key) => over(key) && !long.includes(key)), "longer than three sentences").toEqual([]);
    expect(long.filter((key) => !keys.includes(key) || !over(key)), "no longer a long hint: take it out of long").toEqual([]);
    expect(page.pressable, "a link or a button inside a hint").toEqual([]);
  });
});

describe("the check itself", () => {
  const words = { a: { title: "Runs", runsHelp: "Runs are kept for 30 days after they end.", plain: "They are kept for 30 days.", short: "Kept", bad: "That did not work at all." } };
  const HINT = "apps/web/src/lib/dashboard/components/info-hint.svelte";
  const ROW = "apps/web/src/lib/dashboard/components/info-hint-menu-row.svelte";
  const of = (markup: string, more: Record<string, string> = {}): { open: string[]; hints: string[]; pressable: string[] } => {
    const imports = `import InfoHint from "#lib/dashboard/components/info-hint.svelte"; import InfoHintMenuRow from "#lib/dashboard/components/info-hint-menu-row.svelte"; import Head from "./head.svelte"; import { pick } from "./pick";`;
    const files = new Map(Object.entries({ [HINT]: "", [ROW]: "", "apps/web/src/lib/x/page.svelte": `<script lang="ts">${imports} const copy = $derived(i18n.t.a); const rows = [{ name: copy.title, help: copy.runsHelp }];</script>${markup}`, ...more }));
    const found = drawnTexts(files, words, () => true);
    return { open: found.open.filter((one) => looksLikeExplanation(one, texts2.get(one.key) ?? "")).map((one) => one.key), hints: found.hints.map((one) => one.key), pressable: found.pressable };
  };
  const texts2 = flat(words);

  it.each([
    ["by its name", "<p>{copy.runsHelp}</p>"],
    ["by its sentence", '<p class="text-muted-foreground text-xs">{copy.plain}</p>'],
    ["in a card's description", "<Card.Description>{copy.plain}</Card.Description>"],
    ["by a snippet", "{#snippet field(label, help)}<b>{label}</b><p>{help}</p>{/snippet}{@render field(copy.title, copy.runsHelp)}"],
    ["by a row of a list", "{#each rows as row (row.name)}<p>{row.help}</p>{/each}"],
    ["by a formatted text", '<p class="text-muted-foreground">{fmt(copy.plain, { n: 1 })}</p>'],
  ])("[TC-PDWEB-506] sees an explanation drawn in the open %s", (_how, markup) => {
    expect(of(markup).open).toHaveLength(1);
    expect(of(markup).hints).toEqual([]);
  });

  it("[TC-PDWEB-506] sees one drawn by a component it is handed to, or chosen by a TypeScript function", () => {
    const head = { "apps/web/src/lib/x/head.svelte": '<script lang="ts">let { help }: { help: string } = $props();</script><p class="text-muted-foreground">{help}</p>' };
    expect(of("<Head help={copy.runsHelp} />", head).open).toEqual(["a.runsHelp"]);
    const pick = { "apps/web/src/lib/x/pick.ts": "export function pick(long: boolean, copy: { plain: string; runsHelp: string }): string { if (long) return copy.runsHelp; return copy.plain; }" };
    expect(of("<p>{pick(true, copy)}</p>", pick).open).toEqual(["a.runsHelp"]);
  });

  it.each([
    ["a hint", "<h2>{copy.title}</h2><InfoHint label={copy.title} text={copy.runsHelp} />", ["a.runsHelp"]],
    ["a hint of two paragraphs", "<InfoHint label={copy.title} text={[copy.runsHelp, copy.plain]} />", ["a.runsHelp", "a.plain"]],
    ["a hint with its own markup", "<InfoHint label={copy.title}><p>{copy.runsHelp}</p></InfoHint>", ["a.runsHelp"]],
    ["the row of a menu", "<InfoHintMenuRow label={copy.title} text={copy.runsHelp}>{#snippet children(id)}<DropdownMenu.Item aria-describedby={id}>{copy.title}</DropdownMenu.Item>{/snippet}</InfoHintMenuRow>", ["a.runsHelp"]],
  ])("[TC-PDWEB-506] lets the same text stand behind %s", (_how, markup, hints) => {
    expect(of(markup)).toEqual({ open: [], hints, pressable: [] });
  });

  it("[TC-PDWEB-506] lets a text only a screen reader gets stand, and a label", () => {
    expect(of('<p class="sr-only">{copy.runsHelp}</p><Input aria-label={copy.runsHelp} /><p class="text-muted-foreground">{copy.short}</p>')).toEqual({ open: [], hints: [], pressable: [] });
  });

  it("[TC-PDWEB-506] sees a link and a button inside a hint", () => {
    expect(of('<InfoHint label={copy.title}><a href="/x">{copy.title}</a></InfoHint>').pressable).toHaveLength(1);
    expect(of("<InfoHint label={copy.title}><Button>{copy.title}</Button></InfoHint>").pressable).toHaveLength(1);
  });

  it("[TC-PDWEB-506] counts sentences, and no address, number or ellipsis as one", () => {
    expect(sentences("One. Two! Three?")).toBe(3);
    expect(sentences("Use https://api.example.com/ex/… or 0.1.51 (e.g. .cache/x).")).toBe(1);
    expect(sentences("One. Two. Three. Four.")).toBe(4);
  });
});
