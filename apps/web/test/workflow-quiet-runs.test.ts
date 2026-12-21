import { render } from "svelte/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { FLEET_FIELD_GROUPS, FLEET_NUMBER_BOUNDS, FLEET_SETTING_FALLBACK, draftFrom, parseNumberField } from "../src/lib/dashboard/fleet-settings";
import WorkflowsCard from "../src/lib/dashboard/overview/workflows-card.svelte";
import { workflowsApi } from "../src/lib/workflows/api";
import type { WorkflowRunView } from "../src/lib/workflows/types";

const get = vi.hoisted(() => vi.fn());
vi.mock("#lib/api.js", () => ({ api: { get, post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));

function run(id: string): WorkflowRunView {
  return { id, workflowId: "w1", workflowName: "Nightly check", status: "failed", trigger: "schedule", version: 1, createdAt: "2026-12-14T01:00:00.000Z", startedAt: "2026-12-14T01:00:00.000Z", finishedAt: "2026-12-14T01:00:01.000Z" } as WorkflowRunView;
}

const card = (props: { runs: WorkflowRunView[]; quietHidden?: number; showQuiet?: boolean }): string =>
  render(WorkflowsCard, { props: { state: "ok", now: Date.parse("2026-12-14T02:00:00.000Z"), onShowQuiet: () => {}, ...props } }).body;

describe("[TC-PDWEB-282] the run lists leave out runs that only checked, say how many, and never say there are no runs while some are hidden", () => {
  beforeEach(() => get.mockReset());

  it("asks the server for check-only runs only when the person asks, and reads a server from before the count as none hidden", async () => {
    get.mockResolvedValue({ runs: [run("a")] });
    expect(await workflowsApi.runs("w1", 50, "", false)).toEqual({ runs: [run("a")], quietHidden: 0 });
    expect(get.mock.calls[0]?.[0]).not.toContain("checkOnly");
    get.mockResolvedValue({ runs: [run("a")], quietHidden: 300 });
    expect((await workflowsApi.runs("w1", 50, "OPS-1", true)).quietHidden).toBe(300);
    expect(get.mock.calls[1]?.[0]).toContain("checkOnly=show");
    expect(get.mock.calls[1]?.[0]).toContain("subject=OPS-1");
    await workflowsApi.recent(100);
    await workflowsApi.recent(100, true);
    expect(get.mock.calls[2]?.[0]).not.toContain("checkOnly");
    expect(get.mock.calls[3]?.[0]).toContain("checkOnly=show");
  });

  it("the home card shows the three real runs, says 300 are hidden and offers the one control; with nothing else it does not say no runs", () => {
    const some = card({ runs: [run("a"), run("b"), run("c")], quietHidden: 300 });
    expect(some).toContain('data-testid="overview-workflows-quiet-switch"');
    expect(some).toContain("300 hidden");
    expect(some).toContain("overview-workflows-quiet-count");
    expect(some.match(/data-testid="overview-run"/g)).toHaveLength(3);
    const only = card({ runs: [], quietHidden: 300 });
    expect(only).toContain("No runs are shown. 300 that only checked are hidden.");
    expect(only).not.toContain(english.overview.workflows.empty);
    expect(only).toContain('data-testid="overview-workflows-quiet-switch"');
    // Nothing hidden and nothing to show: the plain empty sentence, and no control that would do nothing.
    const none = card({ runs: [], quietHidden: 0 });
    expect(none).toContain(english.overview.workflows.empty);
    expect(none).not.toContain("overview-workflows-quiet");
    // With them shown the control stays so they can be hidden again, and the count is gone.
    const shown = card({ runs: [run("a")], quietHidden: 0, showQuiet: true });
    expect(shown).toContain('data-testid="overview-workflows-quiet-switch"');
    expect(shown).not.toContain("overview-workflows-quiet-count");
  });

  it("says the same in Korean, without a count that is not there", () => {
    const runs = korean.workflows.runs;
    expect(runs.emptyQuiet).toContain("{count}");
    expect(runs.searchEmptyQuiet).toContain("{count}");
    expect(runs.quietCount).toContain("{count}");
    expect(Object.keys(runs).filter((key) => key.startsWith("quiet") || key.endsWith("Quiet")).sort()).toEqual(
      Object.keys(english.workflows.runs).filter((key) => key.startsWith("quiet") || key.endsWith("Quiet")).sort(),
    );
  });
});

describe("[TC-PDWEB-283] the setting for runs that only checked says what it removes and how long the newest check is kept", () => {
  it("sits with the stored history, runs from a day to a month, and reads an API from before it as the default of one day", () => {
    expect(FLEET_FIELD_GROUPS.find((group) => group.id === "history")?.keys).toContain("workflowQuietRunRetentionDays");
    expect(FLEET_NUMBER_BOUNDS.workflowQuietRunRetentionDays).toEqual({ min: 1, max: 30 });
    expect(parseNumberField("workflowQuietRunRetentionDays", "0")).toEqual({ ok: false, reason: "range" });
    expect(parseNumberField("workflowQuietRunRetentionDays", "31")).toEqual({ ok: false, reason: "range" });
    const { workflowQuietRunRetentionDays: _kept, ...older } = FLEET_SETTING_FALLBACK;
    expect(draftFrom(older).workflowQuietRunRetentionDays).toBe("1");
    expect(draftFrom({ ...older, workflowQuietRunRetentionDays: 14 }).workflowQuietRunRetentionDays).toBe("14");
  });

  it("[TC-PDWEB-546] explains in both languages what is removed, what is kept, and that the newest check of each workflow stays longer, for 30 days at most", () => {
    const en = english.dash.fleet.field.workflowQuietRunRetentionDays;
    expect(en.why).toContain("only checked");
    expect(en.why).toContain("30 days");
    expect(en.why).toContain("newest check of each workflow outlives this setting, for 30 days at most");
    const ko = korean.dash.fleet.field.workflowQuietRunRetentionDays;
    // The same three facts as the English: the 30 days, and that the newest check is kept (a sentence of its own, as long as the English).
    expect(ko.why.match(/30/g)).toHaveLength(2);
    // The list's own explanation says the same, and nothing says "always" of a run the 30 days end.
    expect(english.workflows.runs.quietHint).toContain("for 30 days at most");
    expect(korean.workflows.runs.quietHint).toContain("30");
    for (const text of [en.why, english.workflows.runs.quietHint]) expect(text).not.toContain("always");
    expect(ko.why).not.toBe(en.why);
    expect(ko.why.split(/[.。]/).length).toBeGreaterThanOrEqual(en.why.split(".").length - 1);
  });
});

describe("[TC-PDWEB-317] the workflow list says its numbers leave out runs that only checked", () => {
  it("says it in the help beside the period's column, its one column of counts, in both languages", () => {
    expect(english.workflows.outcomes.help).toMatch(/runs that only checked are not counted/);
    // The last day's column said it in its header; that column is gone, and so are its words.
    expect(english.workflows.columns).not.toHaveProperty("last24h");
    expect(korean.workflows).not.toHaveProperty("last24h");
    // As many sentences as the English, none of them the English left in.
    const help = (catalog: typeof english): string[] => (catalog as typeof english).workflows.outcomes.help.split("\n");
    expect(help(korean as unknown as typeof english)).toHaveLength(help(english).length);
    expect(korean.workflows.outcomes.help).not.toMatch(/only checked/);
  });
});

describe("[TC-PDWEB-317] the read-only mark on a command says what it does to the run's record", () => {
  it("names the lists, the day and that the product cannot check the mark, in both languages", () => {
    const hint = (catalog: typeof english): string => catalog.workflows.fieldRules.readOnly;
    expect(hint(english)).toMatch(/left out of the lists and counts/);
    expect(hint(english)).toMatch(/deleted after a day/);
    expect(hint(english)).toMatch(/cannot check the mark/);
    // The Korean is its own sentence with the same three facts, not the English left in.
    expect(hint(korean)).not.toMatch(/left out/);
    expect(hint(korean)).toMatch(/\uBAA9\uB85D/);
    expect(hint(korean)).toMatch(/\uD558\uB8E8 \uB4A4\uC5D0 \uC9C0\uC6CC/);
    expect(hint(korean)).toMatch(/\uD655\uC778\uD558\uC9C0 \uBABB\uD569\uB2C8\uB2E4/);
  });
});
