import { describe, expect, it } from "vitest";
import { serviceNotice } from "../src/lib/hosts/service-words.js";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import type { Messages } from "../src/lib/i18n/messages.js";

const t = en as unknown as Messages;
const tKo = ko as unknown as Messages;

// The agent's own sentences (serviceMessage in agent/internal/cli/service_repair.go).
const COST = "A program that runs out of memory stops the agent, and a restart of the agent ends the programs in its terminals.";
const WHY = "The agent cannot change that itself: sudo asks for a password or does not allow it.";
const said = (reason: string, tail: string) => [
  { level: "warn" as const, code: "git.missing", message: "git is not installed; repository snapshots are skipped." },
  { level: "warn" as const, code: `service.${reason}`, message: `${COST} ${WHY} ${tail}` },
];
const BOTH = "pdmux-agent.service needs OOMPolicy=continue and KillMode=process.";

describe("[TC-PDAGENT-439] what the host page says about a service the agent could not fix", () => {
  it("[TC-PDAGENT-439] says what it costs, why, and the one command, in both languages", () => {
    const notice = serviceNotice(said("sudo_refused", BOTH), t);
    expect(notice).toEqual({
      costs: [en.dash.service.cost.OOMPolicy, en.dash.service.cost.KillMode],
      why: en.dash.service.why.sudo_refused,
      todo: en.dash.service.run,
      command:
        "sudo sh -c 'umask 022; mkdir -p /etc/systemd/system/pdmux-agent.service.d && printf \"[Service]\\nOOMPolicy=continue\\nKillMode=process\\n\" > /etc/systemd/system/pdmux-agent.service.d/50-pdmux-agent.conf && systemctl daemon-reload'",
    });
    const korean = serviceNotice(said("not_admin", "pdmux-agent-dev.service needs KillMode=process."), tKo);
    expect(korean).toMatchObject({ costs: [ko.dash.service.cost.KillMode], why: ko.dash.service.why.not_admin, todo: ko.dash.service.run });
    expect(korean?.command).toContain("/pdmux-agent-dev.service.d/50-pdmux-agent.conf");
    expect(korean?.command).not.toContain("OOMPolicy");
  });

  it("[TC-PDAGENT-439] leaves sudo out where the host has none, and gives no command where one would not help", () => {
    const none = serviceNotice(said("no_sudo", BOTH), t);
    expect(none?.command).toMatch(/^sh -c /);
    expect(none?.todo).toBe(en.dash.service.runRoot);
    for (const reason of ["repair_failed", "not_applied", "a_later_reason"]) {
      expect(serviceNotice(said(reason, BOTH), t)).toMatchObject({ command: null, todo: en.dash.service.doctor });
    }
    expect(serviceNotice(said("a_later_reason", BOTH), t)?.why).toBe(en.dash.service.why.other);
  });

  it("[TC-PDAGENT-439] puts nothing a host made up into the command", () => {
    for (const tail of [
      "pdmux-agent.service;reboot needs OOMPolicy=continue.",
      "pdmux-agent-$(id).service needs OOMPolicy=continue.",
      "ssh.service needs OOMPolicy=continue.",
      "pdmux-agent-'x.service needs OOMPolicy=continue.",
      "pdmux-agent.service needs ExecStart=x.",
      "pdmux-agent.service needs OOMPolicy=continue and rm.; reboot",
      "",
    ]) {
      expect(serviceNotice(said("sudo_refused", tail), t)?.command, tail).toBeNull();
    }
    expect(serviceNotice(said("sudo_refused", "pdmux-agent.service needs OOMPolicy=continue and ExecStart=x."), t)?.command).not.toContain("ExecStart");
    expect(serviceNotice(said("sudo_refused", "nothing to read"), t)?.costs).toEqual([en.dash.service.cost.other]);
  });

  it("[TC-PDAGENT-439] says nothing for a host whose service is fine", () => {
    expect(serviceNotice(said("sudo_refused", BOTH).slice(0, 1), t)).toBeNull();
    expect(serviceNotice([], t)).toBeNull();
  });
});
