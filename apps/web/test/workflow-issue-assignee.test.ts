import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { wouldSendOf, wouldSendRows } from "../src/lib/workflows/dry-run-view";
import { nodeSummary } from "../src/lib/workflows/node-form";
import { issueStepSentence } from "../src/lib/workflows/queue-text";

const languages = [["en", en], ["ko", ko]] as const;
const node = (assignee: string) => ({ id: "back", type: "issue.update", config: { connection: "github", issue: "acme/app#1", assignee }, position: { x: 0, y: 0 } });
const held = (assignee: string | null) => wouldSendOf({ sent: false, wouldSend: { kind: "issue", key: "acme/app#1", addLabels: [], removeLabels: [], assignee, status: null, comment: null } });

describe("[TC-PDWEB-424] the screens say that a step clears the assignee, in both languages", () => {
  it("[TC-PDWEB-424] a dry run's rows and the node's card use words, and a name stays a name", () => {
    for (const [locale, messages] of languages) {
      const copy = messages.workflows as never;
      const row = (assignee: string | null) => wouldSendRows(held(assignee)!, copy).find((each) => each.key === "assignee")?.text;
      expect(row("@none"), locale).toBe(messages.workflows.dryRun.clearsAssignee);
      expect(row("@me"), locale).toBe("@me");
      expect(row(null), locale).toBeUndefined();
      expect(nodeSummary(node("@none") as never, copy), locale).toBe(messages.workflows.sheet.assigneeCleared);
      expect(nodeSummary(node("@me") as never, copy), locale).toBe("@me");
      expect(nodeSummary(node("ana") as never, copy), locale).toBe("@ana");
    }
    expect(ko.workflows.dryRun.clearsAssignee).toMatch(/[\uac00-\ud7a3]/);
    expect(ko.workflows.sheet.assigneeCleared).toMatch(/[\uac00-\ud7a3]/);
  });

  it("[TC-PDWEB-424] a run's step says it cleared the assignee, and nothing when it left the assignee alone", () => {
    for (const [locale, messages] of languages) {
      expect(issueStepSentence({ key: "acme/app#1", assignee: null, unassigned: true }, messages.workflows as never), locale).toBe(messages.workflows.runView.unassigned);
      expect(issueStepSentence({ key: "acme/app#1", assignee: null }, messages.workflows as never), locale).toBeNull();
    }
  });
});
