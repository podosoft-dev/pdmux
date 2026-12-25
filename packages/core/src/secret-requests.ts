/**
 * Secret requests: an AI asks for a secret value through MCP, and a person enters it on a page of pdmux.
 *
 * The shapes the page's routes answer with and what the page and the server judge alike (docs/CONTRACTS.md C12).
 * ⚠ A VALUE IS IN NONE OF THEM. It goes in with one request of the person's and is never answered again, nor its
 * length, nor a part of it.
 */
import type { HostCredentialInput, HostCredentialPreviewHost } from './host-credentials.js';
import { connectionTarget } from './http-connections.js';
import type { HttpConnectionKind, JiraDeployment } from './issue-tracker.js';

/** What can be asked for. A new kind joins here, with its part of `SecretRequestDetail`. */
export const SECRET_REQUEST_KINDS = [
	'http-connection-header',
	'notification-target',
	'vm-provider',
	'cloudflare-token',
	'host-credential',
	/** The other way round: nothing is entered, and the person is shown what the server makes. */
	'workflow-webhook',
] as const;
export type SecretRequestKind = (typeof SECRET_REQUEST_KINDS)[number];

/**
 * How a request stands. Only `waiting` takes a value; every other one is an end, and the AI has to ask again.
 * - `stored`: the person entered the value
 * - `expired`: nobody did in time
 * - `replaced`: the same place was asked for again
 * - `address-changed`: the address the value would go to is not the one that was asked for
 * - `target-gone`: what it was for was deleted, or cannot be made any more as it was asked for
 * - `key-unusable`: the key that asked was revoked, ran out, is no administrator's any more or lost the extra permission the kind needs
 */
export const SECRET_REQUEST_STATES = ['waiting', 'stored', 'expired', 'replaced', 'address-changed', 'target-gone', 'key-unusable'] as const;
export type SecretRequestState = (typeof SECRET_REQUEST_STATES)[number];

export const SECRET_REQUEST_LIMITS = {
	/** How long a request takes a value. */
	minutes: 15,
	/** Requests of one key that wait at the same time. */
	waiting: 5,
	/** Requests of one key within `keptDays`, those that ended included. */
	kept: 100,
	/** How long one is kept after its end. */
	keptDays: 7,
} as const;

/** `bearer`: the server puts `Bearer ` in front of the value, unless it is there already. `raw`: sent as it was entered. */
export const SECRET_HEADER_FORMATS = ['bearer', 'raw'] as const;
export type SecretHeaderFormat = (typeof SECRET_HEADER_FORMATS)[number];

/**
 * Whether the address belongs to the service the value is for.
 * - `official`: the service's own address (GitHub, Atlassian, Telegram, Pushover, ntfy.sh), whatever the connection's kind says
 * - `not-official`: it says GitHub or Jira Cloud, and the address is another one. ⚠ The person has to say that it is right.
 * - `unknown`: nothing says which address would be right
 */
export type SecretAddressCheck = 'official' | 'not-official' | 'unknown';

/** One value the person enters. `values` of the store request has it under `name`. */
export interface SecretRequestField {
	name: string;
	/** Characters, as an input's `maxlength` counts them. */
	maxLength: number;
}

/** What a request of the kind `http-connection-header` is about. */
export interface HttpConnectionHeaderDetail {
	kind: 'http-connection-header';
	/** The header's name. */
	header: string;
	format: SecretHeaderFormat;
	/** The connection as it is now, or null once it is gone. */
	connection: { kind: HttpConnectionKind; deployment: JiraDeployment | null; methods: string[]; internal: boolean } | null;
}

/** `create`: the value makes it, and until then it is nowhere. `replace`: it is there, and only its secret is written. */
export type SecretItemAction = 'create' | 'replace';

/** What a request of the kind `notification-target` is about. */
export interface NotificationTargetDetail {
	kind: 'notification-target';
	action: SecretItemAction;
	/** The channel's type: `telegram`, `slack`, `webhook` and so on. */
	channel: string;
	/**
	 * Why `address` is null: `entered`, the address is itself what the person enters; `stored`, it is a secret that is
	 * stored and stays as it is. Null when the address is shown.
	 */
	addressHidden: 'entered' | 'stored' | null;
	/** What is not secret, as it will be stored or is now; null once the target is gone. */
	target: { enabled: boolean; settings: Record<string, string> } | null;
}

/** What a request of the kind `vm-provider` is about. ⚠ Storing the value sends it to the address once, to try it. */
export interface VmProviderDetail {
	kind: 'vm-provider';
	action: SecretItemAction;
	/**
	 * Whether its machines may receive host credentials once the value is stored. False: an administrator still has to
	 * open the provider in the settings and save it.
	 */
	confirmed: boolean;
	/** As it will be stored or is now; null once the provider is gone. */
	provider: {
		platform: string;
		tokenId: string;
		/** SHA-256 of the trusted CA; null trusts the system's. */
		caFingerprint: string | null;
		/** The address a new machine is told to reach pdmux at; null is the server's own. */
		enrollUrl: string | null;
		defaults: {
			node: string | null;
			template: { node: string; vmid: number } | null;
			storage: string | null;
			pool: string | null;
			vmidMin: number;
			vmidMax: number;
			cores: number;
			memoryMb: number;
			diskGb: number | null;
			fullClone: boolean;
		};
		sleepRequiresTag: string | null;
		backupBeforeSleep: string | null;
	} | null;
}

/** What a request of the kind `cloudflare-token` is about. Its fields but `apiToken` are chosen from `SecretRequestChoices`. */
export interface CloudflareTokenDetail {
	kind: 'cloudflare-token';
	/** What is connected now and would be replaced, or null. */
	connection: { zoneName: string; baseDomain: string; accessPolicyName: string } | null;
}

/** What a request of the kind `host-credential` is about. */
export interface HostCredentialDetail {
	kind: 'host-credential';
	/** What is stored with the value. With a tag among the targets, a host that gets it later receives the value too. */
	credential: Required<Pick<HostCredentialInput, 'kind' | 'target' | 'targets' | 'replaceExisting'>>;
	/** The hosts it is assigned to now, and what becomes of it on each. Empty when it cannot be made or was deleted. */
	hosts: HostCredentialPreviewHost[];
}

/** What a request of the kind `workflow-webhook` is about: a new address for the webhook that starts a workflow. */
export interface WorkflowWebhookDetail {
	kind: 'workflow-webhook';
	/** The workflow as it is now, or null once it is gone or starts from something else. `signature`: a signing secret is made too. */
	workflow: { enabled: boolean; signature: boolean } | null;
}

export type SecretRequestDetail =
	| HttpConnectionHeaderDetail
	| NotificationTargetDetail
	| VmProviderDetail
	| CloudflareTokenDetail
	| HostCredentialDetail
	| WorkflowWebhookDetail;

/** `GET /secret-requests/:id`. */
export interface SecretRequestView {
	id: string;
	kind: SecretRequestKind;
	state: SecretRequestState;
	/** Where the value goes, in full, as it was when the AI asked; null when the address is a secret itself. */
	address: string | null;
	addressCheck: SecretAddressCheck;
	/** What the value is for. `id` is null while it does not exist yet: it is made when the value comes. */
	target: { type: string; id: string | null; name: string };
	/** Whether a value is stored there now, which this one would replace. False once the request ended. */
	replaces: boolean;
	fields: SecretRequestField[];
	detail: SecretRequestDetail;
	/**
	 * Stands for what is shown here of where the value goes and what becomes of it. The page sends it back with the value,
	 * and the server stores nothing once any of that is different (`SECRET_REQUEST_CHANGED`).
	 */
	digest: string;
	/** The name the person gave the key that asked. */
	requestedBy: { keyName: string };
	/** The organization it is stored in, which may not be the one the person has open; null for their own machines. */
	organization: { id: string; name: string } | null;
	createdAt: string;
	expiresAt: string;
	/** When it was stored or replaced; null for every other state. */
	endedAt: string | null;
}

/** `POST /secret-requests/:id/value`. */
export interface SecretRequestStoreInput {
	/** By `SecretRequestField.name`, every one of them and no other. */
	values: Record<string, string>;
	/** `SecretRequestView.digest` of what the person was shown. */
	digest: string;
	/** The person said that a `not-official` address is right. */
	addressConfirmed?: boolean;
}

export interface SecretRequestStored {
	id: string;
	state: 'stored';
	/** Whether a value that was there before is gone now. */
	replaced: boolean;
	storedAt: string;
	/** Of `workflow-webhook` alone, and in this one answer: neither can be read again. */
	webhook?: NewWebhook;
}

/** What the server made for the person to see once. */
export interface NewWebhook {
	/** The path under the web origin. ⚠ Whoever has it can send to the workflow. */
	url: string;
	/** The HMAC-SHA256 key, when the trigger asks for signatures. */
	secret: string | null;
}

/** `POST /secret-requests/:id/choices`: what the token that was entered can reach. Nothing is stored. */
export interface SecretRequestChoices {
	zones: { id: string; name: string; accountId: string; accountName: string }[];
	/** One is right for a zone only when their `accountId` is the same. */
	policies: { id: string; name: string; accountId: string }[];
}

/** Why a value was not taken: `details.problem` of `SECRET_VALUE_INVALID`. */
export type SecretValueProblem = 'empty' | 'line-break' | 'characters' | 'too-long' | 'too-short' | 'not-url' | 'private-address';

/** The header's value as it is sent, from what the person entered; or what is wrong with that. `max` counts the whole value. */
export function secretHeaderValue(entered: string, format: SecretHeaderFormat, max: number): { ok: true; value: string } | { ok: false; problem: SecretValueProblem } {
	if (/[\r\n]/.test(entered)) return { ok: false, problem: 'line-break' };
	// What a header may carry. The HTTP client refuses the rest only when the request is made.
	if (/[^\t\x20-\x7e\x80-\xff]/.test(entered)) return { ok: false, problem: 'characters' };
	const text = entered.trim();
	const bare = format === 'bearer' ? text.replace(/^bearer(?:[ \t]|$)/i, '').trim() : text;
	if (bare === '') return { ok: false, problem: 'empty' };
	const value = format === 'bearer' ? `Bearer ${bare}` : text;
	return value.length > max ? { ok: false, problem: 'too-long' } : { ok: true, value };
}

/**
 * The service whose own address this is, by the address alone: ⚠ an AI chooses the connection's kind. By the host, so that
 * no port, path or last dot makes it another one. Null for every other address.
 */
export function serviceAt(baseUrl: string): 'GitHub' | 'Jira Cloud' | null {
	const target = connectionTarget(baseUrl);
	if (!target) return null;
	const host = new URL(target.origin).hostname.replace(/\.$/, '');
	if (host === 'api.github.com') return 'GitHub';
	return host === 'api.atlassian.com' || host.endsWith('.atlassian.net') ? 'Jira Cloud' : null;
}

/** See `SecretAddressCheck`. ⚠ The whole address counts: another port, or a path, may be somebody else's server. */
export function connectionAddressCheck(kind: HttpConnectionKind, deployment: JiraDeployment | null, baseUrl: string): SecretAddressCheck {
	const target = connectionTarget(baseUrl);
	const own = target !== null && (
		(target.origin === 'https://api.github.com' && target.basePath === '') ||
		(target.origin === 'https://api.atlassian.com' && target.basePath.startsWith('/ex/jira/')) ||
		(/^https:\/\/[a-z0-9-]+\.atlassian\.net$/.test(target.origin) && target.basePath === '')
	);
	const says = kind === 'github' || (kind === 'jira' && deployment === 'cloud');
	if (!says) return own ? 'official' : 'unknown';
	return own && (serviceAt(baseUrl) === 'GitHub') === (kind === 'github') ? 'official' : 'not-official';
}
