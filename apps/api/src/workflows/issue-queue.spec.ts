import { describe, expect, it } from "bun:test";
import { SkipReport } from "./issue-queue";

describe("[TC-PDFLOW-244] the report of what issue.find passed over", () => {
  it("says the bound was reached only when something was passed over for a reason that is about the issue, not the run's own subject", () => {
    const subjectOnly = new SkipReport(0);
    subjectOnly.add("acme/app#2", "subject");
    subjectOnly.reachedBound();
    expect(subjectOnly.toOutput()).toMatchObject({ skipped: { total: 1, reasons: { subject: 1, held: 0 } } });
    expect((subjectOnly.toOutput() as unknown as { skipped: Record<string, unknown> }).skipped).not.toHaveProperty("boundReached");
    const mixed = new SkipReport(0);
    mixed.add("acme/app#2", "subject");
    mixed.add("acme/app#3", "held");
    mixed.reachedBound();
    expect(mixed.toOutput()).toMatchObject({ skipped: { boundReached: true } });
  });
});
