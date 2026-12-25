/**
 * The facts of a secret request, by its kind: `main` is what decides whether to enter the value, `more` is the rest.
 * Every value somebody else wrote is handed on as text.
 */
import type { SecretRequestView } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";

export interface Fact {
  id: string;
  label: string;
  value: string;
  /** Said beside the value, such as that the request chose this name. */
  note?: string;
}

/** The channel's own name, or the type as it came. */
export const channelName = (words: Messages["secretRequest"], type: string): string =>
  (words.channels as Record<string, string>)[type] ?? type;

type Catalog = Pick<Messages, "secretRequest" | "hostCredentials">;

const named = (map: object, key: string): string => (map as Record<string, string>)[key] ?? key;

function targetLabel(words: Messages["secretRequest"], kind: SecretRequestView["kind"]): string | null {
  switch (kind) {
    case "notification-target":
      return words.facts.notificationTarget;
    case "vm-provider":
      return words.facts.vmProvider;
    case "host-credential":
      return words.facts.credential;
    // The page names these two as large as an address already.
    case "workflow-webhook":
    case "cloudflare-token":
      return null;
    default:
      return words.facts.target;
  }
}

/**
 * Whether the name is one the asking side chose and no person has taken up: of something that is new, and of a
 * connection that holds no value yet.
 */
function namedByRequest(view: SecretRequestView): boolean {
  if (view.kind === "http-connection-header") return view.state === "waiting" && !view.replaces;
  return view.kind !== "workflow-webhook" && view.target.id === null;
}

/** What the kind adds to the facts that are always there. */
function kindFacts(view: SecretRequestView, t: Catalog): { main: Fact[]; more: Fact[] } {
  const words = t.secretRequest;
  const facts = words.facts;
  const main: Fact[] = [];
  const more: Fact[] = [];
  const add = (list: Fact[], id: string, label: string, value: string | number | null | undefined): void => {
    if (value !== null && value !== undefined && value !== "") list.push({ id, label, value: String(value) });
  };
  const { detail } = view;
  switch (detail.kind) {
    case "http-connection-header":
      if (detail.connection?.internal) add(main, "internal", facts.internal, facts.internalYes);
      // ⚠ In the open: a server may repeat in its answers what it does not take for a token.
      add(detail.header.toLowerCase() === "authorization" ? more : main, "header", facts.header, detail.header);
      add(more, "methods", facts.methods, detail.connection?.methods.join(", "));
      break;
    case "notification-target":
      add(main, "action", facts.action, detail.action === "create" ? words.action.createTarget : words.action.replaceTarget);
      // ⚠ In the open: a chat's number or a topic decides who receives, and an AI wrote it.
      for (const [key, value] of Object.entries(detail.target?.settings ?? {})) add(main, key, named(words.setting, key), value);
      if (detail.target && !detail.target.enabled) add(main, "off", facts.off, facts.offValue);
      break;
    case "vm-provider": {
      add(main, "action", facts.action, detail.action === "create" ? words.action.createProvider : words.action.replaceProvider);
      const provider = detail.provider;
      if (!provider) break;
      const { defaults } = provider;
      add(main, "tokenId", facts.tokenId, provider.tokenId);
      add(main, "ca", facts.ca, provider.caFingerprint ?? facts.caSystem);
      add(main, "enrollUrl", facts.enrollUrl, provider.enrollUrl);
      add(more, "platform", facts.platform, provider.platform);
      add(more, "node", facts.node, defaults.node);
      add(more, "template", facts.template, defaults.template && fmt(facts.templateValue, defaults.template));
      add(more, "storage", facts.storage, defaults.storage);
      add(more, "pool", facts.pool, defaults.pool);
      add(more, "vmidRange", facts.vmidRange, `${defaults.vmidMin}–${defaults.vmidMax}`);
      add(more, "cores", facts.cores, defaults.cores);
      add(more, "memory", facts.memory, defaults.memoryMb);
      add(more, "disk", facts.disk, defaults.diskGb);
      add(more, "fullClone", facts.fullClone, defaults.fullClone ? facts.yes : facts.no);
      add(more, "sleepTag", facts.sleepTag, provider.sleepRequiresTag);
      add(more, "backup", facts.backup, provider.backupBeforeSleep);
      break;
    }
    case "cloudflare-token":
      if (detail.connection) {
        const { zoneName: zone, baseDomain: domain, accessPolicyName: policy } = detail.connection;
        add(main, "current", facts.current, fmt(facts.currentValue, { zone, domain, policy }));
      }
      break;
    case "host-credential": {
      const { kind, target } = detail.credential;
      const place = kind === "login" ? named(t.hostCredentials.logins, target) : target || fmt(t.hostCredentials.ownFile, { name: view.target.name });
      add(main, "place", facts.place, `${named(t.hostCredentials.kinds, kind)}: ${place}`);
      break;
    }
    case "workflow-webhook":
      // Both ways: without one, whoever has the address starts the workflow.
      if (view.state === "waiting" && detail.workflow) add(main, "signature", facts.signature, detail.workflow.signature ? facts.signatureMade : facts.signatureNone);
      break;
  }
  return { main, more };
}

export function requestFacts(view: SecretRequestView, t: Catalog, time: (value: string) => string): { main: Fact[]; more: Fact[] } {
  const words = t.secretRequest;
  const kind = kindFacts(view, t);
  const main: Fact[] = [];
  const label = targetLabel(words, view.kind);
  if (label) main.push({ id: "target", label, value: view.target.name, ...(namedByRequest(view) ? { note: words.facts.givenName } : {}) });
  main.push({ id: "key", label: words.facts.key, value: view.requestedBy.keyName });
  if (view.state === "waiting") {
    const webhook = view.kind === "workflow-webhook";
    main.push({
      id: "replaces",
      label: webhook ? words.facts.address : words.facts.stored,
      value: view.replaces ? (webhook ? words.facts.addressReplaced : words.facts.replaces) : words.facts.nothingStored,
    });
  }
  // The targets of the notifier are the whole server's, whatever organization the request names.
  const organization = view.kind === "notification-target" ? words.facts.wholeServer : (view.organization?.name ?? words.facts.ownHosts);
  return {
    main: [...main, ...kind.main],
    more: [
      ...kind.more,
      { id: "asked", label: words.facts.asked, value: time(view.createdAt) },
      { id: "organization", label: words.facts.organization, value: organization },
    ],
  };
}
