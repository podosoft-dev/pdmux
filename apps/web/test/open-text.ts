import { createRequire } from "node:module";
import { dirname, join, normalize } from "node:path";

/** ⚠ `sr-only` BY ITSELF. Behind a variant (`max-sm:sr-only`) the text is away on some screens only, and in the open on the others. */
const ALWAYS_HIDDEN = /(?<![\w:-])sr-only(?![\w-])/;

/**
 * Which texts of the catalogue a page draws in the open, and which behind a circled i.
 *
 * Every Svelte file is read by the compiler's own parser, and an expression is followed to the catalogue keys it can
 * show: through an alias (`const copy = $derived(i18n.t.x)`), a function or a snippet and what it is called with (also
 * a function of a `.ts` file), a list and its rows, and a property handed to another component. A key counts for the
 * Svelte file that names it or calls for it (`at`), also where a shared component draws it: that file is the one to change.
 *
 * What it does not see: a key built from a string, one a class keeps, and one that comes back from a library's callback.
 * Those have only what the page's own spec says of them.
 */
const { parse } = createRequire(import.meta.url)("svelte/compiler") as { parse: (source: string, options: object) => Node };

interface Node {
  type: string;
  start: number;
  end: number;
  [field: string]: unknown;
}
type Catalogue = { [key: string]: Catalogue | string };
/** A function or a snippet, with what its names mean where it was written. */
type Callable = { node: Node; scope: Scope; foreign?: boolean };
/** What an expression can be: catalogue paths (a key, or the object above some), plain words, the named parts of a literal, and callables. */
interface Value {
  /** Each with the place that names it. One ending in `?` was looked up by a name that is not known here. */
  paths: Map<string, string>;
  words: Set<string>;
  parts: Map<string, Value>;
  calls: Callable[];
}
type Scope = { names: Map<string, () => Value>; up: Scope | null };

export interface Drawn {
  key: string;
  /** The file that names the key, and the line there. */
  at: string;
  line: number;
  /** In an element that is written as a secondary text: muted, or a card's or a dialog's description. */
  muted: boolean;
  /** Looked up by a name this reading does not know: one of several it can be. */
  loose: boolean;
}
/** What one circled i holds: its paragraphs, each as the keys it can be, or a single text that stands for all of them (`whole`). */
export interface Stack {
  at: string;
  line: number;
  whole: string[];
  paragraphs: string[][];
}
export interface Texts {
  open: Drawn[];
  /** The texts behind a circled i. */
  hints: Drawn[];
  /** The same, by the circled i that holds them. */
  stacks: Stack[];
  /** Hints that hold a link or a button. */
  pressable: string[];
}

const ANY = "*";
const HINTS = /(^|\/)info-hint(-menu-row)?\.svelte$/;
const PRESSABLE = /^(a|button|input|select|textarea)$|(^|\.)(Button|Link|Trigger|Switch|Checkbox|Input)$/;
const DEPTH = 12;

const none = (): Value => ({ paths: new Map(), words: new Set(), parts: new Map(), calls: [] });
const list = (value: unknown): Node[] => (Array.isArray(value) ? (value.filter(Boolean) as Node[]) : []);
const node = (value: unknown): Node | null => (value && typeof value === "object" && "type" in value ? (value as Node) : null);
const name = (value: unknown): string => String(node(value)?.name ?? node(value)?.value ?? "");

function either(one: Value, two: Value, depth = 0): Value {
  const out: Value = { paths: new Map([...one.paths, ...[...two.paths].filter(([path, place]) => !place.endsWith("?") || !one.paths.has(path))]), words: new Set([...one.words, ...two.words]), parts: new Map(one.parts), calls: [...new Set([...one.calls, ...two.calls])] };
  if (depth < DEPTH) for (const [key, part] of two.parts) out.parts.set(key, out.parts.has(key) ? either(out.parts.get(key)!, part, depth + 1) : part);
  return out;
}
const union = (values: Value[]): Value => values.reduce((all, value) => either(all, value), none());

export function leaves(catalogue: Catalogue | string | undefined, at = ""): [string, string][] {
  if (catalogue === undefined) return [];
  if (typeof catalogue === "string") return [[at, catalogue]];
  return Object.entries(catalogue).flatMap(([key, value]) => leaves(value, at ? `${at}/${key}` : key));
}

/** `files`: every Svelte and TypeScript file by its path from the repository; `ours`: whether a file is one this repository writes. */
export function drawnTexts(files: ReadonlyMap<string, string>, catalogue: Catalogue, ours: (file: string) => boolean): Texts {
  const trees = new Map([...files].filter(([file]) => file.endsWith(".svelte")).map(([file, source]) => [file, parse(source, { modern: true, filename: file })]));
  const modules = new Map<string, Node[]>();
  /** The statements of a TypeScript file, read by the same parser. */
  const moduleOf = (path: string): Node[] => {
    if (!modules.has(path)) {
      const tree = parse(`<script lang="ts">\n${files.get(path)!.replaceAll("</script", "<_script")}\n</script>`, { modern: true, filename: path });
      modules.set(path, list(node(node(tree.instance)?.content)?.body));
    }
    return modules.get(path)!;
  };
  const found = (from: string, by: string): string | null => {
    if (!from.startsWith("#lib/") && !from.startsWith(".")) return null;
    const path = normalize(from.startsWith("#lib/") ? join("apps/web/src/lib", from.slice(5)) : join(dirname(by), from));
    return [path, path.replace(/\.js$/, ".ts"), `${path}.ts`, join(path, "index.ts")].find((one) => files.has(one)) ?? null;
  };
  /** What every caller hands to a property of a component, from the pass before. */
  let given = new Map<string, Value>();
  let next = new Map<string, Value>();
  /** What each file names outright. A lookup by an unknown name (`copy[name]`) is taken to be any of the other ones. */
  const spelled = new Set<string>();
  let out: Texts = { open: [], hints: [], stacks: [], pressable: [] };

  const under = (path: string): Catalogue | string | undefined => path.split("/").reduce<Catalogue | string | undefined>((at, key) => (key === "" ? at : typeof at === "object" ? at[key] : undefined), catalogue);

  function file(at: string, tree: Node): void {
    const source = files.get(at)!;
    /** The call in this file that led into a TypeScript file: what is named there counts for the caller. */
    let called: string | null = null;
    const here = (start: number): string => called ?? `${at}:${start}`;
    const imports = new Map<string, string>();
    const scopes = new Map<string, Scope>();
    let depth = 0;

    const member = (value: Value, key: string, place: string): Value => {
      const result = none();
      for (const [path] of value.paths) {
        const found = under(path);
        if (typeof found !== "object") continue;
        const keys = key === ANY ? Object.keys(found) : key in found ? [key] : [];
        for (const one of keys.map((each) => (path ? `${path}/${each}` : each))) {
          result.paths.set(one, place);
          if (!place.endsWith("?")) spelled.add(`${at} ${one}`);
        }
      }
      // What a list spread into another one holds has no place of its own there: it may be any of the numbered ones.
      const spread = /^\d+$/.test(key) ? [...value.parts].filter(([name]) => name.includes("/")).map(([, part]) => part) : [];
      const parts = key === ANY ? [...value.parts.values()] : [value.parts.get(key), value.parts.get(ANY), ...spread].filter((part) => part !== undefined);
      return union([result, ...parts]);
    };

    const look = (scope: Scope | null, key: string): Value => {
      for (let one = scope; one; one = one.up) {
        const found = one.names.get(key);
        if (found) return found();
      }
      return none();
    };

    const bind = (scope: Scope, pattern: Node | null, read: () => Value): void => {
      if (!pattern) return;
      let known: Value | null = null;
      let reading = false;
      const once = (): Value => {
        if (known) return known;
        if (reading) return none();
        reading = true;
        const value = read();
        reading = false;
        // A name read while it is being worked out is not kept: what it lacks now it may have later.
        if (depth === 0 || weight(value) > 0) known = value;
        return value;
      };
      if (pattern.type === "Identifier") scope.names.set(String(pattern.name), once);
      else if (pattern.type === "AssignmentPattern") bind(scope, node(pattern.left), () => either(once(), evaluate(node(pattern.right), scope)));
      else if (pattern.type === "ObjectPattern")
        for (const property of list(pattern.properties)) if (property.type === "Property") bind(scope, node(property.value), () => member(once(), name(property.key), here(property.start)));
      else if (pattern.type === "ArrayPattern") (pattern.elements as unknown[]).forEach((element, index) => bind(scope, node(element), () => member(once(), String(index), here(pattern.start))));
    };

    const call = (callee: Callable, args: Value[]): Value => {
      if (depth > DEPTH) return none();
      depth += 1;
      const scope: Scope = { names: new Map(), up: callee.scope };
      list(callee.node.params).forEach((param, index) => bind(scope, param, () => args[index] ?? none()));
      const body = node(callee.node.body);
      const value = body?.type === "BlockStatement" ? returned(body, scope) : evaluate(body, scope);
      depth -= 1;
      return value;
    };

    /** What the statements of a function can give back; their own names are known inside. */
    const returned = (block: Node, scope: Scope): Value => {
      declare(list(block.body), scope);
      const found: Value[] = [];
      const visit = (at: unknown): void => {
        if (Array.isArray(at)) return at.forEach(visit);
        const one = node(at);
        if (!one || /Function/.test(one.type)) return;
        if (one.type === "ReturnStatement") return void found.push(evaluate(node(one.argument), scope));
        if (one.type === "BlockStatement") declare(list(one.body), scope);
        for (const [field, value] of Object.entries(one)) if (field !== "loc" && typeof value === "object") visit(value);
      };
      visit(block.body);
      return union(found);
    };

    function evaluate(expression: Node | null, scope: Scope): Value {
      if (!expression) return none();
      const sub = (field: string): Value => evaluate(node(expression[field]), scope);
      switch (expression.type) {
        case "TSAsExpression": case "TSNonNullExpression": case "TSSatisfiesExpression": case "ParenthesizedExpression": case "ChainExpression":
          return sub("expression");
        case "AwaitExpression": return sub("argument");
        case "Identifier": return look(scope, String(expression.name));
        case "ConditionalExpression": return either(sub("consequent"), sub("alternate"));
        case "LogicalExpression": return expression.operator === "&&" ? sub("right") : either(sub("left"), sub("right"));
        case "BinaryExpression": return expression.operator === "+" ? either(sub("left"), sub("right")) : none();
        case "TemplateLiteral": return union(list(expression.expressions).map((one) => evaluate(one, scope)));
        case "ArrowFunctionExpression": case "FunctionExpression": return { ...none(), calls: [{ node: expression, scope, foreign: called !== null }] };
        case "ArrayExpression": {
          const value = none();
          const items = list(expression.elements);
          items.forEach((item, index) => {
            if (item.type !== "SpreadElement") return void value.parts.set(String(index), evaluate(item, scope));
            const spread = evaluate(node(item.argument), scope);
            // Each on its own, so that the paragraphs of a hint can be counted; the rows of a part of the catalogue are any of them.
            for (const [name, part] of spread.parts) value.parts.set(`${index}/${name}`, part);
            const rows = member({ ...spread, parts: new Map() }, ANY, here(item.start));
            if (weight(rows) > 0) value.parts.set(ANY, either(value.parts.get(ANY) ?? none(), rows));
          });
          return value;
        }
        case "ObjectExpression": {
          let value = none();
          for (const property of list(expression.properties)) {
            if (property.type === "SpreadElement") value = either(value, evaluate(node(property.argument), scope));
            else {
              const key = property.computed ? ANY : name(property.key);
              value.parts.set(key, either(value.parts.get(key) ?? none(), evaluate(node(property.value), scope)));
            }
          }
          return value;
        }
        case "MemberExpression": {
          const object = node(expression.object)!;
          const computed = node(expression.property)!;
          const named = !expression.computed || computed.type === "Literal";
          if (named && name(computed) === "t" && (/i18n/i.test(name(object)) || (object.type === "CallExpression" && /getI18n/.test(name(object.callee))))) return { ...none(), paths: new Map([["", here(expression.start)]]) };
          const on = evaluate(object, scope);
          const keys = named ? [name(computed)] : [...evaluate(computed, scope).words];
          const picked = union(keys.map((key) => member(on, key, here(expression.start))));
          return named || weight(picked) > 0 ? picked : member(on, ANY, `${here(expression.start)}?`);
        }
        case "Literal": return typeof expression.value === "string" ? { ...none(), words: new Set([expression.value]) } : none();
        case "CallExpression": {
          const callee = node(expression.callee)!;
          const args = list(expression.arguments);
          const values = (): Value[] => args.map((arg) => evaluate(arg, scope));
          const source = callee.type === "MemberExpression" ? `${name(callee.object)}.${name(callee.property)}` : name(callee);
          if (source === "$derived.by") return union(evaluate(args[0] ?? null, scope).calls.map((one) => call(one, [])));
          if (/^\$/.test(source)) return evaluate(args[0] ?? null, scope);
          const local = evaluate(callee.type === "Identifier" ? callee : null, scope);
          if (local.calls.length > 0) {
            const given = values();
            const before = called;
            return union(local.calls.map((one) => {
              if (one.foreign) called = here(expression.start);
              const value = call(one, given);
              called = before;
              return value;
            }));
          }
          if (callee.type === "MemberExpression") {
            const on = name(callee.object) === "Object" ? (values()[0] ?? none()) : evaluate(node(callee.object), scope);
            const method = name(callee.property);
            const each = (): Value => member(on, ANY, here(expression.start));
            if (/^(map|flatMap)$/.test(method)) return { ...none(), parts: new Map([[ANY, union(evaluate(args[0] ?? null, scope).calls.map((one) => call(one, [each()])))]]) };
            if (method === "entries") return { ...none(), parts: new Map([[ANY, { ...none(), parts: new Map([["1", each()]]) }]]) };
            if (/^(find|findLast|at|get|pop|shift|join)$/.test(method)) return each();
            if (name(callee.object) === "Object") return on;
            const held = member(on, method, here(expression.start));
            if (held.calls.length > 0) return union(held.calls.map((one) => call(one, values())));
            return on;
          }
          // Another file's function: what it is given can come back (`fmt(text, values)`). A whole part of the catalogue cannot be a text.
          return union(values());
        }
        default: return none();
      }
    }

    /** Every name the statements give a meaning, and what is assigned to one later. */
    function declare(statements: Node[], scope: Scope, by = at): void {
      const later = new Map<string, (() => Value)[]>();
      const assigned = (at: unknown, inside: Scope): void => {
        if (Array.isArray(at)) return at.forEach((one) => assigned(one, inside));
        const one = node(at);
        if (!one) return;
        const target = node(one.left);
        if (one.type === "AssignmentExpression" && target?.type === "Identifier") later.set(String(target.name), [...(later.get(String(target.name)) ?? []), () => evaluate(node(one.right), inside)]);
        for (const [field, value] of Object.entries(one)) if (field !== "loc" && typeof value === "object") assigned(value, inside);
      };
      assigned(statements, scope);
      for (const raw of statements) {
        const statement = raw.type === "ExportNamedDeclaration" ? (node(raw.declaration) ?? raw) : raw;
        if (statement.type === "ImportDeclaration") {
          const path = found(String(node(statement.source)?.value ?? ""), by);
          for (const one of path ? list(statement.specifiers) : []) {
            if (path!.endsWith(".svelte")) {
              if (by === at && one.type === "ImportDefaultSpecifier") imports.set(name(one.local), path!);
            } else if (one.type === "ImportSpecifier") scope.names.set(name(one.local), () => look(module(path!), name(one.imported)));
          }
        }
        if (statement.type === "FunctionDeclaration") scope.names.set(name(statement.id), () => ({ ...none(), calls: [{ node: statement, scope, foreign: by !== at }] }));
        if (statement.type !== "VariableDeclaration") continue;
        for (const one of list(statement.declarations)) {
          const init = node(one.init);
          const props = init?.type === "CallExpression" && name(init.callee) === "$props";
          const read = (): Value => (props ? { ...none(), parts: new Map([...given].filter(([key]) => key.startsWith(`${at}#`)).map(([key, value]) => [key.slice(at.length + 1), value])) } : evaluate(init, scope));
          bind(scope, node(one.id), () => union([read(), ...(later.get(name(one.id)) ?? []).map((value) => value())]));
        }
      }
    }

    function module(path: string): Scope {
      const known = scopes.get(path);
      if (known) return known;
      const scope: Scope = { names: new Map(), up: null };
      scopes.set(path, scope);
      declare(moduleOf(path), scope, path);
      return scope;
    }

    /** The keys an expression can show, without the lists in it. */
    const keys = (value: Value): string[] => [...value.paths.keys()].filter((path) => typeof under(path) === "string").map((path) => path.replaceAll("/", "."));
    const paragraphs = (value: Value): string[][] => [...value.parts.values()].flatMap((part) => [keys(part), ...paragraphs(part)]).filter((one) => one.length > 0);
    /** The paragraphs of a circled i that has its own markup, while that is read. */
    let written: string[][] | null = null;

    type Where = { hint: boolean; hidden: boolean; muted: boolean };
    const draw = (value: Value, where: Where): void => {
      if (where.hidden) return;
      if (where.hint && written) written.push(...[keys(value), ...paragraphs(value)].filter((one) => one.length > 0));
      for (const [path, place] of value.paths) {
        if (typeof under(path) !== "string") continue;
        const loose = place.endsWith("?");
        const cut = place.lastIndexOf(":");
        const origin = place.slice(0, cut);
        if (!ours(origin)) continue;
        const entry = { key: path.replaceAll("/", "."), at: origin, line: Number.parseInt(place.slice(cut + 1), 10), muted: where.muted, loose };
        (where.hint ? out.hints : out.open).push(entry);
      }
      for (const part of value.parts.values()) draw(part, where);
    };
    const attribute = (attr: Node, scope: Scope): Value => {
      const value = attr.value;
      return Array.isArray(value) ? union(list(value).map((part) => evaluate(node(part.expression), scope))) : evaluate(node(node(value)?.expression), scope);
    };

    const walk = (fragment: unknown, outer: Scope, where: Where): void => {
      const scope: Scope = { names: new Map(), up: outer };
      const nodes = list(node(fragment)?.nodes);
      const used = new Set<string>();
      for (const one of nodes) if (one.type === "SnippetBlock") scope.names.set(name(one.expression), () => (used.add(name(one.expression)), { ...none(), calls: [{ node: one, scope }] }));
      for (const one of nodes)
        if (one.type === "ConstTag") for (const declared of list(node(one.declaration)?.declarations)) bind(scope, node(declared.id), () => evaluate(node(declared.init), scope));
      for (const one of nodes) visit(one, scope, where);
      // One a component is handed by its name is drawn where that component stands.
      for (const one of nodes) if (one.type === "SnippetBlock" && !used.has(name(one.expression))) snippet({ node: one, scope }, [], where);
    };
    const snippet = (callee: Callable, args: Value[], where: Where): void => {
      if (depth > DEPTH) return;
      depth += 1;
      const scope: Scope = { names: new Map(), up: callee.scope };
      list(callee.node.parameters).forEach((param, index) => bind(scope, param, () => args[index] ?? none()));
      walk(callee.node.body, scope, where);
      depth -= 1;
    };

    const visit = (one: Node, scope: Scope, where: Where): void => {
      switch (one.type) {
        case "ExpressionTag": case "HtmlTag": return draw(evaluate(node(one.expression), scope), where);
        case "IfBlock": walk(one.consequent, scope, where); return walk(one.alternate, scope, where);
        case "KeyBlock": return walk(one.fragment, scope, where);
        case "AwaitBlock": for (const part of ["pending", "then", "catch"]) walk(one[part], scope, where); return;
        case "EachBlock": {
          const inner: Scope = { names: new Map(), up: scope };
          bind(inner, node(one.context), () => member(evaluate(node(one.expression), scope), ANY, here(one.start)));
          walk(one.body, inner, where);
          return walk(one.fallback, scope, where);
        }
        case "RenderTag": {
          const expression = node(node(one.expression)?.type === "ChainExpression" ? node(one.expression)!.expression : one.expression)!;
          const args = list(expression.arguments).map((arg) => evaluate(arg, scope));
          for (const callee of evaluate(node(expression.callee), scope).calls) snippet(callee, args, where);
          return;
        }
        case "RegularElement": case "Component": case "SvelteElement": case "SvelteFragment": case "SvelteComponent": case "TitleElement": case "SvelteHead": case "SvelteBoundary": {
          const attributes = list(one.attributes);
          const classes = attributes.filter((attr) => attr.name === "class").map((attr) => source.slice(attr.start, attr.end)).join(" ");
          const tag = String(one.name ?? "");
          const target = one.type === "Component" ? imports.get(tag) : undefined;
          const hint = target !== undefined && HINTS.test(target);
          const menu = hint && target.includes("menu-row");
          const inner: Where = {
            hint: where.hint || (hint && !menu),
            hidden: where.hidden || ALWAYS_HIDDEN.test(classes) || one.type === "SvelteHead" || attributes.some((attr) => attr.name === "hidden" && attr.value === true),
            muted: where.muted || /\btext-muted-foreground\b/.test(classes) || /\.Description$/.test(tag),
          };
          for (const attr of attributes) {
            if (attr.type !== "Attribute") continue;
            const value = attribute(attr, scope);
            if (one.type !== "Component") continue;
            if (hint) {
              if (attr.name !== "text") continue;
              draw(value, { ...inner, hint: true });
              if (ours(at)) out.stacks.push({ at, line: one.start, whole: keys(value), paragraphs: paragraphs(value) });
            } else if (target) next.set(`${target}#${String(attr.name)}`, either(next.get(`${target}#${String(attr.name)}`) ?? none(), value));
            for (const callee of value.calls) if (callee.node.type === "SnippetBlock") snippet(callee, [], inner);
          }
          if (inner.hint && PRESSABLE.test(tag)) out.pressable.push(here(one.start));
          if (!hint || menu || written) return walk(one.fragment, scope, inner);
          written = [];
          walk(one.fragment, scope, inner);
          if (written.length > 0 && ours(at)) out.stacks.push({ at, line: one.start, whole: [], paragraphs: written });
          written = null;
          return;
        }
      }
    };

    const top: Scope = { names: new Map(), up: null };
    for (const script of [tree.module, tree.instance]) declare(list(node(node(script)?.content)?.body), top);
    if (!HINTS.test(at)) walk(tree.fragment, top, { hint: false, hidden: false, muted: false });
  }

  const size = (all: Map<string, Value>): number => [...all.values()].reduce((sum, value) => sum + weight(value), all.size);
  const weight = (value: Value): number => value.paths.size + value.words.size + value.calls.length + [...value.parts.values()].reduce((sum, part) => sum + weight(part), value.parts.size);
  // A property may be handed on by the component that gets it: each pass takes it one component further.
  for (let pass = 0, before = -1; pass < 6 && size(given) !== before; pass += 1) {
    before = size(given);
    out = { open: [], hints: [], stacks: [], pressable: [] };
    next = new Map();
    for (const [at, tree] of trees) file(at, tree);
    given = next;
  }
  const lineOf = (at: string, start: number): number => files.get(at)!.slice(0, start).split("\n").length;
  const once = (all: Drawn[]): Drawn[] => {
    const seen = new Map<string, Drawn>();
    for (const one of all) {
      if (one.loose && spelled.has(`${one.at} ${one.key.replaceAll(".", "/")}`)) continue;
      const id = `${one.key} ${one.at}`;
      const known = seen.get(id);
      seen.set(id, known ? { ...known, muted: known.muted || one.muted } : one);
    }
    return [...seen.values()].map((one) => ({ ...one, line: lineOf(one.at, one.line) }));
  };
  return { open: once(out.open), hints: once(out.hints), stacks: out.stacks.map((one) => ({ ...one, line: lineOf(one.at, one.line) })), pressable: [...new Set(out.pressable)].map((place) => place.replace(/(\d+)$/, (start) => String(lineOf(place.slice(0, place.lastIndexOf(":")), Number(start))))) };
}
