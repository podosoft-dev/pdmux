import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { WORKFLOW_TEMPLATE_IDS, workflowTemplate } from "../src/lib/workflows/templates";

/** The server's rule (`startApproval` of the workflow engine): a webhook's run waits for a person unless the definition says not to. */
const waitsToStart = (id: (typeof WORKFLOW_TEMPLATE_IDS)[number]): boolean => {
  const made = workflowTemplate(id, english.workflows.templates);
  return made.requireStartApproval ?? made.nodes.some((node) => node.type === "trigger.webhook");
};

describe("[TC-PDAUTO-452] a template whose run waits for a start approval says so on its card", () => {
  it("the alert's and the issue's webhook templates say it in both languages, and no other template does", () => {
    const waiting = WORKFLOW_TEMPLATE_IDS.filter(waitsToStart);
    expect(waiting).toEqual(["issueToSession", "alertInvestigation"]);
    // The issue template's card ends with the sentence; every card that says it uses the same words.
    const sentence = (copy: typeof korean): string => copy.workflows.templates.issueToSession.description.split(/(?<=\.) /u).at(-1) ?? "";
    expect(sentence(english)).toBe("Waits for approval before it starts.");
    for (const copy of [english, korean]) expect(WORKFLOW_TEMPLATE_IDS.filter((id) => copy.workflows.templates[id].description.includes(sentence(copy)))).toEqual(waiting);
  });
});
