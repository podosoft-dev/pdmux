/**
 * What the host page says when a host's agent could not put its own systemd service right
 * (docs/OPERATIONS.md): what the missing setting costs, why the agent could not add it, and
 * the one command a person can run instead.
 *
 * The agent says it as a diagnostic: the code is `service.<why>`, and the message ends with
 * `<unit> needs <setting> and <setting>.` A host that is fine, repaired itself or had the
 * repair switched off sends none.
 *
 * ⚠ THE COMMAND IS BUILT HERE, NEVER COPIED FROM THE MESSAGE. A person pastes it into a root
 * shell, and the message came from a host. Only a unit name of the installer's own form and
 * the two known settings go into it; anything else shows the sentences without a command.
 */
import type { AgentDiagnostic } from "@pdmux/protocol";
import type { Messages } from "#lib/i18n/messages.js";

const PREFIX = "service.";
const SETTINGS = ["OOMPolicy=continue", "KillMode=process"] as const;
const NEEDS = / (pdmux-agent(?:-[a-z0-9][a-z0-9-]{0,15})?\.service) needs ([A-Za-z= ]+)\.$/;

/** The reasons a person with root can do something about, where sudo was all that was missing. */
const BY_HAND: readonly string[] = ["sudo_refused", "not_admin", "no_sudo"];

export interface ServiceNotice {
  costs: string[];
  why: string;
  /** What to do: run the command, or ask `doctor` on the host when there is none to give. */
  todo: string;
  command: string | null;
}

export function serviceNotice(diagnostics: readonly AgentDiagnostic[], t: Messages): ServiceNotice | null {
  const entry = diagnostics.find((each) => each.code.startsWith(PREFIX));
  if (!entry) return null;
  const words = t.dash.service;
  const reason = entry.code.slice(PREFIX.length);
  const needs = NEEDS.exec(entry.message);
  const named = needs?.[2]?.split(" and ") ?? [];
  const settings = SETTINGS.filter((setting) => named.includes(setting));
  const command = needs?.[1] && settings.length > 0 && BY_HAND.includes(reason) ? serviceCommand(needs[1], settings, reason !== "no_sudo") : null;
  const costs = settings.map((setting) => (setting === "KillMode=process" ? words.cost.KillMode : words.cost.OOMPolicy));
  return {
    costs: costs.length > 0 ? costs : [words.cost.other],
    why: Object.entries(words.why).find(([key]) => key === reason)?.[1] ?? words.why.other,
    todo: command === null ? words.doctor : reason === "no_sudo" ? words.runRoot : words.run,
    command,
  };
}

/** The same command `pdmux-agent doctor` prints (agent/internal/cli/service_repair.go). */
function serviceCommand(unit: string, settings: readonly string[], sudo: boolean): string {
  const folder = `/etc/systemd/system/${unit}.d`;
  const lines = settings.map((setting) => `${setting}\\n`).join("");
  return `${sudo ? "sudo " : ""}sh -c 'umask 022; mkdir -p ${folder} && printf "[Service]\\n${lines}" > ${folder}/50-pdmux-agent.conf && systemctl daemon-reload'`;
}
