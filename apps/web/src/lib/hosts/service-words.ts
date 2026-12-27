/**
 * What the host page says when a host's agent could not put its own service right
 * (docs/OPERATIONS.md). Under systemd: what the missing setting costs, why the agent could not
 * add it, and the one command a person can run instead. On macOS: that the terminals are slowed
 * down until macOS reads the service's file again.
 *
 * The agent says it as a diagnostic: the code is `service.<why>`, and the message ends with
 * `<unit> needs <setting> and <setting>.` A host that is fine, repaired itself or had the
 * repair switched off sends none.
 *
 * ⚠ THE COMMAND IS BUILT HERE, NEVER COPIED FROM THE MESSAGE. A person pastes it into a root
 * shell, and the message came from a host. Only a unit name of the installer's own form and
 * the two known settings go into it; anything else shows the sentences without a command.
 */
import type { AgentDiagnostic, UpdateStatus } from "@pdmux/protocol";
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
  const slow = slowNotice(reason, words);
  if (slow) return slow;
  const needs = NEEDS.exec(entry.message);
  const named = needs?.[2]?.split(" and ") ?? [];
  const settings = SETTINGS.filter((setting) => named.includes(setting));
  const command = needs?.[1] && settings.length > 0 && BY_HAND.includes(reason) ? serviceCommand(needs[1], settings, reason !== "no_sudo") : null;
  const costs = settings.map(costOf(words));
  return {
    costs: costs.length > 0 ? costs : [words.cost.other],
    why: Object.entries(words.why).find(([key]) => key === reason)?.[1] ?? words.why.other,
    todo: command === null ? words.doctor : reason === "no_sudo" ? words.runRoot : words.run,
    command,
  };
}

/**
 * A Mac whose agent runs in launchd's background class (agent/internal/cli/launchd_class.go).
 * No command: only a restart of the Mac ends all that was started in it.
 */
function slowNotice(reason: string, words: Messages["dash"]["service"]): ServiceNotice | null {
  const said = { costs: [words.cost.slow], command: null };
  if (reason === "slow_restart") return { ...said, why: words.why.not_read_again, todo: words.restart };
  if (reason === "slow_not_fixed") return { ...said, why: words.why.repair_failed, todo: words.doctor };
  return null;
}

/**
 * The line a new agent binary fails an update with when the restart would end the host's sessions
 * (`updateRefusal`, agent/internal/cli/update_guard.go). Agents that know nothing of it pass it on
 * as why the new binary failed, so the code is `VERIFY_FAILED` like any other.
 */
const KEPT = /\(service\.([a-z_]{1,32})\)\. .* (pdmux-agent(?:-[a-z0-9][a-z0-9-]{0,15})?\.service)( \(--user\))? needs ((?:OOMPolicy=continue and )?KillMode=process)\.$/;

/**
 * The same line from a service that somebody wrote or renamed. Its name is not the installer's, so it
 * goes into no command here: the line on the host has the command.
 */
const KEPT_NOT_OURS = /\(service\.not_ours\)\. .* needs (KillMode=process)\.$/;

/** Why an update was given up to keep the host's sessions. Null for every other outcome. */
export function sessionsKept(update: Pick<UpdateStatus, "phase" | "code" | "message"> | null): { why: string; unit: string | null; user: boolean; settings: string[] } | null {
  if (update?.phase !== "failed" || update.code !== "VERIFY_FAILED") return null;
  const notOurs = KEPT_NOT_OURS.exec(update.message ?? "");
  if (notOurs) return { why: "not_ours", unit: null, user: false, settings: [notOurs[1]!] };
  const said = KEPT.exec(update.message ?? "");
  return said ? { why: said[1]!, unit: said[2]!, user: said[3] !== undefined, settings: said[4]!.split(" and ") } : null;
}

/**
 * The same card for a host whose update was given up. The agent there may be too old to say
 * anything about its service itself, so here the command is always given, but for a service that is
 * not the installer's.
 */
export function keptNotice(update: UpdateStatus | null, t: Messages): ServiceNotice | null {
  const kept = sessionsKept(update);
  if (!kept) return null;
  const words = t.dash.service;
  const root = kept.why === "no_sudo";
  const costs = kept.settings.map(costOf(words));
  if (kept.unit === null) return { costs, why: words.why.not_ours, todo: words.update.notOurs, command: null };
  return {
    costs,
    why: Object.entries(words.why).find(([key]) => key === kept.why)?.[1] ?? words.why.other,
    todo: kept.user ? words.update.user : root ? words.update.root : words.update.run,
    command: serviceCommand(kept.unit, kept.settings, !root, kept.user),
  };
}

const costOf = (words: Messages["dash"]["service"]) => (setting: string) => (setting === "KillMode=process" ? words.cost.KillMode : words.cost.OOMPolicy);

/** The same command `pdmux-agent doctor` prints (agent/internal/cli/service_repair.go). */
function serviceCommand(unit: string, settings: readonly string[], sudo: boolean, user = false): string {
  const folder = `${user ? "~/.config/systemd/user" : "/etc/systemd/system"}/${unit}.d`;
  const lines = settings.map((setting) => `${setting}\\n`).join("");
  return `${sudo && !user ? "sudo " : ""}sh -c 'umask 022; mkdir -p ${folder} && printf "[Service]\\n${lines}" > ${folder}/50-pdmux-agent.conf && systemctl ${user ? "--user " : ""}daemon-reload'`;
}
