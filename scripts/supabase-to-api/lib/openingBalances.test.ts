import { describe, expect, it } from "vitest";
import { planOpeningBalances } from "./openingBalances.mjs";

describe("cutover opening balance planner", () => {
  const tenant = { id: "t1", slug: "kijani-high", country: "KE" };
  const plannedLearners = [
    { sourceId: "s1", key: "learner:s1", archive: false, body: { admission_no: "KH-001" } },
    { sourceId: "s2", key: "learner:s2", archive: false, body: { admission_no: "KH-002" } },
    { sourceId: "s3", key: "learner:s3", archive: false, body: { admission_no: "KH-003" } },
    { sourceId: "s4", key: "learner:s4", archive: true, body: { admission_no: "KH-004" } },
  ];

  it("aggregates balances per learner in integer minor units and separates credits and non-whole shillings", () => {
    const plan = planOpeningBalances({
      tenant,
      plannedLearners,
      feeInvoices: [
        { student_id: "s1", total_cents: 150000, paid_cents: 50000 }, // +100000 owed
        { student_id: "s1", total_cents: 50000, paid_cents: 0 }, // +50000 owed -> total 150000
        { student_id: "s2", total_cents: 100000, paid_cents: 120000 }, // -20000 credit
        { student_id: "s3", total_cents: 10050, paid_cents: 0 }, // non-whole shilling -> blocked
        { student_id: "s4", total_cents: 30000, paid_cents: 0 }, // archived learner -> blocked
      ],
    });

    expect(plan.eligible).toBe(true);
    expect(plan.owed).toHaveLength(1);
    expect(plan.owed[0]).toMatchObject({
      key: "opening_balance:s1",
      learnerKey: "learner:s1",
      amountMinor: 150000,
    });
    expect(plan.credits).toEqual([
      {
        sourceStudentId: "s2",
        learnerKey: "learner:s2",
        creditMinor: 20000,
        reason: "overpayment_credit_for_office_review",
      },
    ]);
    expect(plan.blocked.map((b) => b.reason).sort()).toEqual([
      "learner_is_archived",
      "non_whole_shilling_balance_requires_override",
    ]);
    expect(plan.stats).toEqual({
      learnersWithInvoices: 4,
      owedCount: 1,
      owedTotalMinor: 150000,
      creditCount: 1,
      creditTotalMinor: 20000,
      settledCount: 0,
      blockedCount: 2,
    });
  });

  it("refuses non-KES schools cleanly", () => {
    const plan = planOpeningBalances({
      tenant: { id: "t2", slug: "kampala-school", country: "UG" },
      plannedLearners: [],
      feeInvoices: [{ student_id: "s1", total_cents: 100000, paid_cents: 0 }],
    });
    expect(plan.eligible).toBe(false);
    expect(plan.reason).toBe("school_currency_not_kes");
    expect(plan.owed).toHaveLength(0);
  });

  it("matches mapping.mjs learners using key 'learner:<id>' when sourceId is omitted", () => {
    const plan = planOpeningBalances({
      tenant,
      plannedLearners: [{ key: "learner:stu-1", archive: false, body: { admission_no: "KH-001" } }],
      feeInvoices: [{ student_id: "stu-1", total_cents: 2500000, paid_cents: 1000000 }],
    });
    expect(plan.eligible).toBe(true);
    expect(plan.stats).toMatchObject({ owedCount: 1, owedTotalMinor: 1500000, blockedCount: 0 });
  });
});
