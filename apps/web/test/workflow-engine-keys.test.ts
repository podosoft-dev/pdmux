import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import type * as TypeScript from "typescript";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import { OUTPUT_KEYS } from "../src/lib/workflows/engine-output-keys";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const lang = vi.hoisted(() => ({ locale: "en", messages: {} as unknown }));
vi.mock("$app/state", () => ({ page: { get data() { return lang; } } }));
lang.messages = english;

// Loaded at run time: the test bundler would try to pre-bundle the compiler for a browser.
const ts = createRequire(import.meta.url)("typescript") as typeof TypeScript;
const ENGINE = join(import.meta.dirname, "../../api/src/workflows");

function literalOf(node: TypeScript.Node | undefined): TypeScript.ObjectLiteralExpression[] {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node))) node = node.expression;
  if (!node) return [];
  if (ts.isConditionalExpression(node)) return [...literalOf(node.whenTrue), ...literalOf(node.whenFalse)];
  return ts.isObjectLiteralExpression(node) ? [node] : [];
}

function nameOf(node: TypeScript.Node): string | null {
  const name = (node as { name?: TypeScript.Node }).name;
  return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : null;
}

/** The engine's string constants (`ASK_UNSEEN_MARK = "askUnseen"`), for a key written as `[ASK_UNSEEN_MARK]`. */
const constants = new Map<string, string>();

function computedName(node: TypeScript.Node): string | null {
  const name = (node as { name?: TypeScript.Node }).name;
  return name && ts.isComputedPropertyName(name) && ts.isIdentifier(name.expression) ? (constants.get(name.expression.text) ?? null) : null;
}

/** The top-level keys of every object the engine writes as a step's output: `output: {…}`, `const output = {…}`, and what a `…Output` or `…Public` builder returns. */
function writtenKeys(): Map<string, string> {
  const keys = new Map<string, string>();
  const files = readdirSync(ENGINE).filter((name) => name.endsWith(".ts") && !name.endsWith(".spec.ts"));
  const sources = files.map((file) => ts.createSourceFile(file, readFileSync(join(ENGINE, file), "utf8"), ts.ScriptTarget.Latest, true));
  for (const source of sources) {
    const remember = (node: TypeScript.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isStringLiteral(node.initializer)) constants.set(node.name.text, node.initializer.text);
      ts.forEachChild(node, remember);
    };
    remember(source);
  }
  for (const source of sources) {
    const file = source.fileName;
    const take = (literal: TypeScript.ObjectLiteralExpression): void => {
      for (const property of literal.properties) {
        // A spread of a literal (`...(final ? { outcome } : { phase })`) writes its keys at the top level too.
        if (ts.isSpreadAssignment(property)) literalOf(property.expression).forEach(take);
        const name = ts.isSpreadAssignment(property) ? null : nameOf(property) ?? computedName(property);
        if (name && !keys.has(name)) keys.set(name, `${file}:${source.getLineAndCharacterOfPosition(property.getStart()).line + 1}`);
      }
    };
    const builder = (name: string | null): boolean => name !== null && /(?:Output|Public)$/.test(name);
    const visit = (node: TypeScript.Node, inBuilder: boolean): void => {
      if ((ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node)) && nameOf(node) === "output") literalOf(node.initializer).forEach(take);
      if (inBuilder && ts.isReturnStatement(node)) literalOf(node.expression).forEach(take);
      const opens = ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node);
      const named = opens && (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) ? builder(nameOf(node)) : ts.isVariableDeclaration(node.parent) && builder(nameOf(node.parent)));
      if (opens && ts.isArrowFunction(node) && named) literalOf(node.body).forEach(take);
      ts.forEachChild(node, (child) => visit(child, opens ? named : inBuilder));
    };
    visit(source, false);
  }
  return keys;
}

describe("the engine's own keys of a step's output", () => {
  it("[TC-PDWEB-394] every key the engine writes into a step's output is decided: its own, or shown", () => {
    const written = writtenKeys();
    const undecided = [...written].filter(([key]) => !Object.hasOwn(OUTPUT_KEYS, key)).map(([key, at]) => `${key} (${at})`);
    expect(undecided, "decide in engine-output-keys.ts whether a person reads these").toEqual([]);
    const stale = Object.keys(OUTPUT_KEYS).filter((key) => !written.has(key));
    expect(stale, "the engine no longer writes these").toEqual([]);
  });
});

/** A task waiting on a question it handed to a person, its output as the engine saves it while it waits (`ask-desk.ts`, `taskOutput`). */
const held: WorkflowStepView = {
  id: "s-work", nodeId: "work", nodeType: "agent.task", status: "waiting", waitingFor: "session", attempt: 0, branch: null, code: null, message: null, decision: null, deadlineAt: null, hostId: "h1",
  startedAt: "2026-12-15T12:00:00.000Z", finishedAt: null,
  output: {
    desk: { phase: "turn", held: { id: "occ-1", why: "judge", since: 1, kind: "permission" }, decisions: [{ kind: "permission", question: "Bash: npm test", answer: "", reason: "A person decides 😀", by: "person" }], costUsd: 0.01 },
    phase: "turn", doneAt: null, sawWork: true, nudges: 1, sentAt: "2026-12-15T12:00:01.000Z", sessionKey: "work", path: null, actions: [], promptId: "p-1",
  },
} as unknown as WorkflowStepView;
const NOW = Date.parse("2026-12-15T12:05:00.000Z");

describe("a waiting step's output on the run page", () => {
  it("[TC-PDWEB-394] lists none of the engine's own keys, only results", () => {
    const body = render(RunStepDetail, { props: { step: held, node: null, session: null, now: NOW } }).body;
    const rows = [...body.matchAll(/<dt[^>]*>([^<]*)<\/dt>/g)].map((match) => match[1]);
    expect(rows).toEqual(["nudges"]);
    expect(body).not.toContain("A person decides");
  });

  it("[TC-PDWEB-395] says what it waits for once: not again under the card the page shows above the steps", () => {
    const waiting = (said: boolean): number => (render(RunStepDetail, { props: { step: held, node: null, session: null, now: NOW, waitingSaidAbove: said } }).body.match(/data-testid="workflow-step-waiting"/g) ?? []).length;
    expect(waiting(false)).toBe(1);
    expect(waiting(true)).toBe(0);
  });
});
