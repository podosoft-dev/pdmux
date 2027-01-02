import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { drawnTexts, leaves, type Drawn } from "./open-text";
import { MOST_SENTENCES, sentences, stacked } from "./sentences";
import lists from "./explanations.json";

/**
 * An explanation stands behind the circled i beside its title or its label, not on the page (`docs/COMPONENTS.md` §5).
 *
 * A text that looks like one, drawn in the open by a file of ours, has to be in `explanations.json`:
 * - `stays`: key -> why it stays on the page. `pattern.*` stands for a whole part of the catalogue.
 * - `repeated`: texts that stay where people decide, and that a hint of another page says again.
 * - `consequences`: what stands behind a hint and speaks of a price, a limit that stops something, or something deleted,
 *   replaced or linked (`CONSEQUENCE`), key -> why that does no harm: the key of the short line the same page draws in the
 *   open, `elsewhere <key>` when the line stands where the thing is chosen or happens, or one of `HARMLESS`.
 * - `counted`: files whose hints are put together at run time from more than can be there at once, and the spec that counts them.
 *
 * ⚠ WHAT THE CHECK OF CONSEQUENCES CANNOT SEE. It reads the English words, so a limit said in others passes ("takes only sessions
 * switched on by hand", "signed-in people only", "once per outage"), and so does a Korean text that says more than the English
 * one. It takes the reason that is written at its word, and does not know whether the short line says the same thing. And a
 * warning that nobody wrote, or that was left out when a text was shortened, is nowhere to be found.
 */
const WEB = fileURLToPath(new URL("..", import.meta.url));
const ROOT = join(WEB, "..", "..");
/** `once`: a page people pass through once, such as signing in or adding a first machine, says what comes next. */
const REASONS = ["state", "format", "danger", "error", "empty", "choice", "once"];
const CONSEQUENCE =
  /\b(costs?|usage|price|paid|money|billed|charged?)\b|\b(stop(s|ped)?|cuts?|kill(s|ed)|interrupt\w*|fails?)\b|\btime (limit|is over|runs out)\b|\b(delet|remov|eras|overwrit|replac|revok)\w+|\b(lose|loses|lost|cleared|expires?)\b|\b(take|takes|taken) off\b|\bkept (for|until|\d)|\blinks? to (this|the|an?) account\b|\bcannot be (undone|read again)\b|\bno clean-?up\b/i;
const HARMLESS: Record<string, string> = {
  nothing: "the words are there, but nothing of the reader's is paid for, stopped, deleted, replaced or linked",
  named: "the label or the button the hint stands beside says it already",
};

type Catalogue = { [key: string]: Catalogue | string };
const stays = lists.stays as Record<string, string>;
const repeated = lists.repeated as string[];
const consequences = lists.consequences as Record<string, string>;
const counted = lists.counted as Record<string, string>;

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
const drawn = (under: string): boolean => (under.endsWith(".*") ? [...openKeys].some((key) => key.startsWith(under.slice(0, -1))) : openKeys.has(under));

describe("explanations of a page", () => {
  it("[TC-PDWEB-506] no explanation is drawn in the open without a written reason", () => {
    const loose = page.open
      .filter((one) => looksLikeExplanation(one, texts.en.get(one.key) ?? "") && !reasonOf(one.key))
      .map((one) => `${one.at}:${one.line} ${one.key}: "${texts.en.get(one.key)}". Put it behind an InfoHint, or write in test/explanations.json why it stays.`);
    expect(loose).toEqual([]);
  });

  it("[TC-PDWEB-506] there is no list to put a text on for later", () => {
    expect(Object.keys(lists).sort()).toEqual(["consequences", "counted", "repeated", "stays"]);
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

  it("[TC-PDWEB-514] a hint is three sentences at most, in both languages, and holds nothing to press", () => {
    const over = (key: string): boolean => [texts.en, texts.ko].some((one) => sentences(one.get(key) ?? "") > MOST_SENTENCES);
    const keys = [...new Set(page.hints.map((one) => one.key))];
    expect(keys.filter(over), "longer than three sentences").toEqual([]);
    expect(page.pressable, "a link or a button inside a hint").toEqual([]);
  });

  it("[TC-PDWEB-541] a hint of several texts says no more than one: three sentences together, in both languages", () => {
    const most = (keys: string[], one: Map<string, string>): string => keys.map((key) => one.get(key) ?? "").reduce((long, text) => (stacked([text]) > stacked([long]) ? text : long), "");
    const over = page.stacks
      .filter((one) => !counted[one.at])
      .filter((one) => [texts.en, texts.ko].some((said) => Math.max(stacked([most(one.whole, said)]), stacked(one.paragraphs.map((keys) => most(keys, said)))) > MOST_SENTENCES))
      .map((one) => `${one.at}:${one.line}: ${one.paragraphs.map((keys) => keys.join(" or ")).join(" + ")}`);
    expect(over, "more than three sentences behind one circled i: shorten them, or keep one on the page").toEqual([]);
    for (const [file, spec] of Object.entries(counted)) {
      expect(page.stacks.some((one) => one.at === file), `${file} has no hint: take it out of counted`).toBe(true);
      expect(read(`apps/web/${spec}`), `${spec} does not count the sentences of ${file}`).toContain("MOST_SENTENCES");
    }
  });

  it("[TC-PDWEB-541] what costs, stops, deletes, replaces or links something is not said behind a circled i only", () => {
    expect(silent(page.hints, texts.en, consequences, openAt, openKeys)).toEqual([]);
  });
});

/** The texts behind a hint that speak of a consequence, each with what is missing for it; and the entries that stand for nothing. */
function silent(hints: readonly Pick<Drawn, "key" | "at">[], said: ReadonlyMap<string, string>, why: Readonly<Record<string, string>>, openHere: ReadonlySet<string>, openSomewhere: ReadonlySet<string>): string[] {
  const speaking = hints.filter((one) => CONSEQUENCE.test(said.get(one.key) ?? ""));
  const wrong = speaking.flatMap(({ key, at }) => {
    const reason = why[key];
    if (reason === undefined) return [`${key} (${at}): "${said.get(key)}" speaks of a price, a limit, or something stopped, deleted, replaced or linked, behind a circled i. Say that in one short line on the page, and write its key under consequences in test/explanations.json.`];
    if (HARMLESS[reason]) return [];
    const elsewhere = reason.startsWith("elsewhere ");
    const line = elsewhere ? reason.slice("elsewhere ".length) : reason;
    if (!said.has(line)) return [`${key}: "${reason}" is no text, and not one of ${Object.keys(HARMLESS).join(", ")}.`];
    return (elsewhere ? openSomewhere.has(line) : openHere.has(`${line} ${at}`)) ? [] : [`${key}: its short line ${line} is not drawn in the open ${elsewhere ? "anywhere" : `by ${at}`}.`];
  });
  const keys = new Set(speaking.map((one) => one.key));
  return [...new Set([...wrong, ...Object.keys(why).filter((key) => !keys.has(key)).map((key) => `${key}: no hint says such a thing under this key any more. Take it out of consequences in test/explanations.json.`)])];
}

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
    expect(of('<p class="text-xs [@media(max-height:480px)]:sr-only">{copy.runsHelp}</p>').open).toEqual(of('<p class="text-xs">{copy.runsHelp}</p>').open);
    expect(of('<p class="sr-only">{copy.runsHelp}</p><Input aria-label={copy.runsHelp} /><p class="text-muted-foreground">{copy.short}</p>')).toEqual({ open: [], hints: [], pressable: [] });
  });

  it("[TC-PDWEB-506] sees a link and a button inside a hint", () => {
    expect(of('<InfoHint label={copy.title}><a href="/x">{copy.title}</a></InfoHint>').pressable).toHaveLength(1);
    expect(of("<InfoHint label={copy.title}><Button>{copy.title}</Button></InfoHint>").pressable).toHaveLength(1);
  });

  const cost = new Map([["x.about", "Asks an AI on a host. Each run costs model usage."], ["x.rule", "Each run costs model usage."], ["x.plain", "Asks an AI on a host."]]);
  const PAGE = "page.svelte";
  it.each([
    ["nobody wrote why", {}, ["x.rule page.svelte"], /^x\.about \(page\.svelte\): "Asks an AI on a host\. Each run costs model usage\."/],
    ["the short line is on no page", { "x.about": "x.rule" }, [], /^x\.about: its short line x\.rule is not drawn in the open by page\.svelte/],
    ["the short line is on another page", { "x.about": "x.rule" }, ["x.rule other.svelte"], /is not drawn in the open by page\.svelte/],
    ["the reason is none", { "x.about": "fine" }, [], /"fine" is no text, and not one of nothing, named/],
  ])("[TC-PDWEB-541] names a text with a price behind a hint when %s", (_why, reasons, open, says) => {
    const found = silent([{ key: "x.about", at: PAGE }, { key: "x.plain", at: PAGE }], cost, reasons as Record<string, string>, new Set(open), new Set(open.map((one) => one.split(" ")[0]!)));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(says);
  });

  it("[TC-PDWEB-541] lets it stand with its short line on the page, with one elsewhere that says so, and with a reason; a reason for nothing goes", () => {
    const one = [{ key: "x.about", at: PAGE }];
    expect(silent(one, cost, { "x.about": "x.rule" }, new Set([`x.rule ${PAGE}`]), new Set(["x.rule"]))).toEqual([]);
    expect(silent(one, cost, { "x.about": "elsewhere x.rule" }, new Set(), new Set(["x.rule"]))).toEqual([]);
    expect(silent(one, cost, { "x.about": "nothing" }, new Set(), new Set())).toEqual([]);
    expect(silent([{ key: "x.plain", at: PAGE }], cost, { "x.plain": "nothing" }, new Set(), new Set())).toHaveLength(1);
  });

  it.each([
    "Transfers are kept for 24 hours.", "Claude is stopped when this time is over.", "Replaces whoever the issue is assigned to.", "The step fails when the CLI asks something.",
    "Signing in with Google using this address links to this account.", "Sessions stay as they are and no clean-up runs.", "Stopping the work interrupts the coding CLI's current turn.", "The audit log is deleted after a year.",
  ])("[TC-PDWEB-541] knows a consequence when it reads one: %s", (text) => {
    expect(CONSEQUENCE.test(text)).toBe(true);
  });

  it("[TC-PDWEB-541] counts the paragraphs of one hint together, however the list of them is put together", () => {
    const stacks = (markup: string) => drawnTexts(new Map([[HINT, ""], ["apps/web/src/lib/x/page.svelte", `<script lang="ts">import InfoHint from "#lib/dashboard/components/info-hint.svelte"; const copy = $derived(i18n.t.a); const more = $derived([copy.plain, ...(long ? [copy.bad] : [])]);</script>${markup}`]]), words, () => true).stacks.map((one) => [one.whole, one.paragraphs]);
    expect(stacks("<InfoHint label={copy.title} text={copy.runsHelp} />")).toEqual([[["a.runsHelp"], []]]);
    expect(stacks("<InfoHint label={copy.title} text={[copy.runsHelp, ...more]} />")).toEqual([[[], [["a.runsHelp"], ["a.plain"], ["a.bad"]]]]);
    expect(stacks("<InfoHint label={copy.title}><p>{copy.title}</p><p>{copy.runsHelp}</p></InfoHint>")).toEqual([[[], [["a.title"], ["a.runsHelp"]]]]);
    expect(stacked(["One. Two.", "Three. Four."])).toBe(4);
    expect(stacked(["When a person answers", "A blocked command", "One. Two."])).toBe(2);
  });

  it("[TC-PDWEB-514] counts sentences, and no address, number or ellipsis as one", () => {
    expect(sentences("One. Two! Three?")).toBe(3);
    expect(sentences("Use https://api.example.com/ex/… or 0.1.51 (e.g. .cache/x).")).toBe(1);
    expect(sentences("One. Two. Three. Four.")).toBe(4);
  });
});
