import { describe, expect, it } from "vitest";
import type { UpdateStatus } from "@pdmux/protocol";
import { updateFailure } from "../src/lib/dashboard/agent-update.js";
import type { HostView } from "../src/lib/dashboard/types.js";
import { keptNotice, serviceNotice, sessionsKept } from "../src/lib/hosts/service-words.js";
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

describe("[TC-PDWEB-618] what the host page says about a Mac whose terminals are slowed down", () => {
  // The agent's own sentences (agent/internal/cli/launchd_class.go).
  const slowed = "Programs in this host's terminals are slowed down: macOS runs the agent as a background job. ";

  it("[TC-PDWEB-618] says why, what to do and that programs end by it, in both languages, with no command", () => {
    for (const [words, messages] of [[en, t], [ko, tKo]] as const) {
      const { cost, why, restart, doctor } = words.dash.service;
      const notice = (code: string) => serviceNotice([{ level: "warn", code, message: slowed }], messages);
      expect(notice("service.slow_restart")).toEqual({ costs: [cost.slow], why: why.not_read_again, todo: restart, command: null });
      expect(notice("service.slow_not_fixed")).toEqual({ costs: [cost.slow], why: why.repair_failed, todo: doctor, command: null });
    }
    expect(en.dash.service.restart).toMatch(/^Save your work, then restart.* end\.$/);
  });

  it("[TC-PDWEB-618] makes no command of what the message says", () => {
    expect(serviceNotice([{ level: "warn", code: "service.slow_restart", message: `${slowed}pdmux-agent.service needs KillMode=process.` }], t)?.command).toBeNull();
  });
});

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

describe("[TC-PDWEB-482] what the host page says about an update that was given up to keep the sessions", () => {
  // What an agent of 0.1.49 sends: its own words, then the new binary's line (updateRefusal in
  // agent/internal/cli/update_guard.go).
  const failed = (line: string, over: Partial<UpdateStatus> = {}) =>
    ({ phase: "failed", code: "VERIFY_FAILED", targetVersion: "0.1.51", message: `the new binary failed its connection check (exit 1): ${line}`, ...over }) as UpdateStatus;
  const line = (why: string, unit: string, text = "The agent cannot change that itself: sudo asks for a password or does not allow it", needs = "OOMPolicy=continue and KillMode=process") =>
    `This update would end the sessions that are open on this host (service.${why}). ${text}. ${unit} needs ${needs}.`;

  it("[TC-PDWEB-482] says why and the one command, in both languages", () => {
    const update = failed(line("sudo_refused", "pdmux-agent.service"));
    expect(keptNotice(update, t)).toEqual({
      costs: [en.dash.service.cost.OOMPolicy, en.dash.service.cost.KillMode],
      why: en.dash.service.why.sudo_refused,
      todo: en.dash.service.update.run,
      command:
        "sudo sh -c 'umask 022; mkdir -p /etc/systemd/system/pdmux-agent.service.d && printf \"[Service]\\nOOMPolicy=continue\\nKillMode=process\\n\" > /etc/systemd/system/pdmux-agent.service.d/50-pdmux-agent.conf && systemctl daemon-reload'",
    });
    expect(keptNotice(update, tKo)).toMatchObject({ why: ko.dash.service.why.sudo_refused, todo: ko.dash.service.update.run });
    const host = { agentVersion: "0.1.49", lastUpdate: update } as HostView;
    expect(updateFailure(host, en.dash.agent)).toEqual({ word: en.dash.agent.chip.failed, code: "SESSIONS_OPEN", sentence: en.dash.agent.reason.SESSIONS_OPEN });
    expect(updateFailure(host, ko.dash.agent)?.sentence).toBe(ko.dash.agent.reason.SESSIONS_OPEN);
  });

  it("[TC-PDWEB-482] gives the command for root where there is no sudo, and the account's own for its own service", () => {
    expect(keptNotice(failed(line("no_sudo", "pdmux-agent.service")), t)).toMatchObject({ todo: en.dash.service.update.root, command: expect.stringMatching(/^sh -c .*\/etc\/systemd\/system\//) });
    const user = keptNotice(failed(line("off", "pdmux-agent-dev.service (--user)", `The config file's "serviceRepair" is false`, "KillMode=process")), t);
    expect(user).toMatchObject({ why: en.dash.service.why.off, todo: en.dash.service.update.user });
    expect(user?.command).toBe(
      "sh -c 'umask 022; mkdir -p ~/.config/systemd/user/pdmux-agent-dev.service.d && printf \"[Service]\\nKillMode=process\\n\" > ~/.config/systemd/user/pdmux-agent-dev.service.d/50-pdmux-agent.conf && systemctl --user daemon-reload'",
    );
    for (const why of ["repair_failed", "not_applied", "not_known", "a_later_reason"]) {
      expect(keptNotice(failed(line(why, "pdmux-agent.service")), t)?.command).toContain("KillMode=process");
    }
    expect(keptNotice(failed(line("a_later_reason", "pdmux-agent.service")), t)?.why).toBe(en.dash.service.why.other);
  });

  it("[TC-PDAGENT-540] says what to add to a service that pdmux did not install, and takes no name of it into a command", () => {
    for (const tail of ['Open it with "sudo systemctl edit my-pdmux.service". my-pdmux.service needs', "That service needs", "x;reboot.service needs"]) {
      const update = failed(`This update would end the jobs that run on this host (service.not_ours). pdmux did not install this service and does not change it. ${tail} KillMode=process.`);
      for (const [words, catalog] of [[t, en], [tKo, ko]] as const) {
        const { cost, why, update: todo } = catalog.dash.service;
        expect(keptNotice(update, words)).toEqual({ costs: [cost.KillMode], why: why.not_ours, todo: todo.notOurs, command: null });
        expect(updateFailure({ agentVersion: "0.1.49", lastUpdate: update } as HostView, catalog.dash.agent)?.sentence).toBe(catalog.dash.agent.reason.SESSIONS_OPEN);
      }
    }
    expect(sessionsKept(failed("This update would end the jobs that run on this host (service.not_ours). x. ssh.service needs ExecStart=reboot."))).toBeNull();
  });

  it("[TC-PDWEB-482] leaves every other outcome as it was, and takes no command from a host", () => {
    for (const update of [
      null,
      failed("verify failed: no connection within 8000ms"),
      failed(line("off", "pdmux-agent.service"), { code: "SWAP_FAILED" }),
      failed(line("off", "pdmux-agent.service"), { phase: "done" }),
      failed(line("off", "pdmux-agent.service;reboot")),
      failed(line("off", "ssh.service")),
      failed(`${line("off", "pdmux-agent.service")} reboot`),
      failed(line("off", "pdmux-agent.service", "x", "ExecStart=reboot")),
      failed(line("off", "pdmux-agent.service", "x", "OOMPolicy=continue")),
    ]) {
      expect(sessionsKept(update)).toBeNull();
      expect(keptNotice(update, t)).toBeNull();
    }
    const host = { agentVersion: "0.1.49", lastUpdate: failed("verify failed: no connection") } as HostView;
    expect(updateFailure(host, en.dash.agent)).toMatchObject({ code: "VERIFY_FAILED", sentence: en.dash.agent.reason.VERIFY_FAILED });
  });
});
