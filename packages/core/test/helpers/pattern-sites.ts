import ts from 'typescript';

export const PATTERN_METHODS = new Set(['match', 'matchAll', 'search', 'replace', 'replaceAll', 'split']);

const literal = (node: ts.Node | undefined): boolean => !!node && (ts.isStringLiteralLike(node) || ts.isRegularExpressionLiteral(node));

/**
 * Where a source file could run a regular expression an author wrote. Two plain rules:
 *  1. any reference to `RegExp` (an identifier or a property, called or not; a type position is not one);
 *  2. any use of `match`, `matchAll`, `search`, `replace`, `replaceAll` or `split` as a property (dot or
 *     string key) unless it is called directly with a string or regular-expression literal first argument.
 * A computed member call on a value (`text[how](p)`) whose key is not a literal and whose first argument is not a literal is a site too,
 * "needs a reviewed entry". Known limits, not chased: `globalThis['RegExp']`, a destructured `match`, and `/x/.constructor`.
 * Returned as the text of the call, or of the reference when it is not called. A tripwire against accident,
 * not against intent: code that wants to hide a pattern can, and review is what stops that.
 */
export function patternSites(name: string, text: string): string[] {
	const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
	const found: string[] = [];
	const flat = (node: ts.Node): string => `${name}:${node.getText(source).replace(/\s+/g, ' ')}`;
	const visit = (node: ts.Node): void => {
		const parent = node.parent;
		const isRegExp = (ts.isIdentifier(node) && node.text === 'RegExp' && !(parent && ts.isTypeReferenceNode(parent))) || (ts.isPropertyAccessExpression(node) && node.name.text === 'RegExp');
		if (isRegExp && !(ts.isPropertyAccessExpression(parent) && parent.name === node)) {
			// Report the whole call when it is the callee: `new RegExp(x)` rather than `RegExp`.
			const call = parent && (ts.isNewExpression(parent) || ts.isCallExpression(parent)) && parent.expression === node ? parent : node;
			found.push(flat(call));
		}
		const method =
			(ts.isPropertyAccessExpression(node) && PATTERN_METHODS.has(node.name.text)) ||
			(ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && PATTERN_METHODS.has(node.argumentExpression.text));
		const computed = ts.isCallExpression(node) && ts.isElementAccessExpression(node.expression) && !ts.isStringLiteralLike(node.expression.argumentExpression) && !literal(node.arguments[0]);
		if (computed) found.push(flat(node));
		if (method) {
			const called = parent && ts.isCallExpression(parent) && parent.expression === node;
			if (!called || !literal((parent as ts.CallExpression).arguments[0])) found.push(flat(called ? parent : node));
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return found;
}
