/**
 * An approval's facts and its named approvers.
 *
 * Facts are short lines from earlier steps that the card lists under its message (the verdicts of
 * a check, a branch name), each `{ label, labels?, value }` where `value` is a template. They are
 * filled when the approval opens and stored with it, so the card shows what the steps said then.
 *
 * Approvers are members a workflow names, by user id, who may answer the approval besides the
 * run's owner and the organization's administrators. Whether each one is still a member is the
 * server's question, asked from its database when the workflow is saved and when they answer.
 */
import { cutText } from './workflow-task.js';
import { renderTemplate, type TemplateContext } from './workflow-template.js';
import { dropUnsafeText } from './unsafe-text.js';

/** Most facts one approval lists. */
export const APPROVAL_FACTS_MAX = 8;
/** Characters (code points) a filled fact keeps: one line on a card. */
export const APPROVAL_FACT_VALUE_MAX = 200;
/** Characters of a fact's value template, as written. */
export const APPROVAL_FACT_TEMPLATE_MAX = 1_000;
/** Most members one approval names as approvers. */
export const APPROVAL_APPROVERS_MAX = 10;
/** A user id as the auth tables hold it. */
export const APPROVER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** A fact as the definition writes it: a label, its translations, and the template that fills it. */
export interface ApprovalFactSpec {
	label: string;
	labels?: Record<string, string>;
	value: string;
}

/** A fact as the card shows it. `value` is null when its template named nothing: the card says "not given". */
export interface ApprovalFact {
	label: string;
	labels?: Record<string, string>;
	value: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The facts an approval's config lists, well-formed ones only (a saved definition has no other). */
export function approvalFactSpecs(config: Record<string, unknown>): ApprovalFactSpec[] {
	const facts = config.facts;
	if (!Array.isArray(facts)) return [];
	const out: ApprovalFactSpec[] = [];
	for (const fact of facts.slice(0, APPROVAL_FACTS_MAX)) {
		if (!isRecord(fact) || typeof fact.label !== 'string' || typeof fact.value !== 'string') continue;
		const labels = isRecord(fact.labels) ? Object.fromEntries(Object.entries(fact.labels).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : null;
		out.push({ label: fact.label, ...(labels && Object.keys(labels).length > 0 ? { labels } : {}), value: fact.value });
	}
	return out;
}

/** The user ids an approval names as approvers, each once. */
export function approvalApprovers(config: Record<string, unknown>): string[] {
	const approvers = config.approvers;
	if (!Array.isArray(approvers)) return [];
	return [...new Set(approvers.filter((id): id is string => typeof id === 'string' && APPROVER_ID_PATTERN.test(id)))].slice(0, APPROVAL_APPROVERS_MAX);
}

/**
 * One line of at most `APPROVAL_FACT_VALUE_MAX` code points: every run of line breaks and tabs, with the spaces around it, is
 * one space. ⚠ A FACT IS SHARED TEXT: a step's output (a webhook's body among them) is drawn on other people's cards, so what
 * is not shown but still read, or turns the text after it around (direction overrides, zero-width characters), is dropped by
 * the rule every shared text follows (`unsafe-text.ts`) before the cut.
 */
export function oneLineFact(text: string): string {
	const line = text.replace(/[ ]*[\r\n\t\v\f\u0085\u2028\u2029][\r\n\t\v\f\u0085\u2028\u2029 ]*/g, ' ');
	return cutText(dropUnsafeText(line, { lines: false }).trim(), APPROVAL_FACT_VALUE_MAX).trimEnd();
}

/**
 * The facts filled from what the run knows now. ⚠ A FACT NEVER FAILS THE STEP: a template that names
 * nothing (a step that did not run, a key it did not write) gives `value: null`, which the card words
 * as "not given" in the reader's language. The definition was checked on save, so a syntax error does
 * not reach here; if one did, it reads the same way.
 */
export function fillApprovalFacts(config: Record<string, unknown>, context: TemplateContext): ApprovalFact[] {
	return approvalFactSpecs(config).map((fact) => {
		const rendered = renderTemplate(fact.value, context);
		return { label: fact.label, ...(fact.labels ? { labels: fact.labels } : {}), value: rendered.ok ? oneLineFact(rendered.value) : null };
	});
}
