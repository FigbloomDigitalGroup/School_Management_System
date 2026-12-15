import { describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import { createOpeningBalanceInvoice } from "../src/modules/finance/invoices.js";

describe("createOpeningBalanceInvoice", () => {
  const tenantId = "11111111-1111-4111-8111-111111111111";
  const actorUserId = "22222222-2222-4222-8222-222222222222";
  const learnerId = "33333333-3333-4333-8333-333333333333";
  const termId = "44444444-4444-4444-8444-444444444444";
  const invoiceId = "55555555-5555-4555-8555-555555555555";

  it("rejects non-whole shillings and non-positive amounts", async () => {
    const tx = {} as Tx;
    await expect(
      createOpeningBalanceInvoice(tx, {
        tenantId,
        actorUserId,
        learnerId,
        termId,
        amountMinor: 1550,
        dueOn: "2026-12-31",
      }),
    ).rejects.toThrow(/whole shillings/);
    await expect(
      createOpeningBalanceInvoice(tx, {
        tenantId,
        actorUserId,
        learnerId,
        termId,
        amountMinor: 0,
        dueOn: "2026-12-31",
      }),
    ).rejects.toThrow(/whole/i);
  });

  it("creates an invoice + opening balance charge and audits it", async () => {
    const queries: string[] = [];
    const tx = {
      async query(sql: string) {
        queries.push(sql);
        if (sql.includes("FROM learners")) {
          return { rowCount: 1, rows: [{ id: learnerId, active: true, archived_at: null }] };
        }
        if (sql.includes("FROM academic_terms")) {
          return {
            rowCount: 1,
            rows: [
              {
                id: termId,
                tenant_id: tenantId,
                academic_year_id: "66666666-6666-4666-8666-666666666666",
                index: 1,
                name: "Opening Balances",
                starts_on: "2026-12-01",
                ends_on: "2026-12-31",
                is_current: false,
                created_at: new Date(),
                updated_at: new Date(),
              },
            ],
          };
        }
        if (sql.includes("FROM finance_invoices") && sql.includes("voided_at IS NULL")) {
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes("INSERT INTO finance_invoices")) {
          return { rowCount: 1, rows: [{ id: invoiceId }] };
        }
        if (sql.includes("INSERT INTO finance_charges") || sql.includes("INSERT INTO security_audit_events")) {
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes("FROM finance_invoices i")) {
          return {
            rowCount: 1,
            rows: [
              {
                id: invoiceId,
                tenant_id: tenantId,
                learner_id: learnerId,
                term_id: termId,
                due_on: "2026-12-31",
                lines_minor: "0",
                charges_minor: "150000",
                adjustments_minor: "0",
                total_minor: "150000",
                paid_minor: "0",
                unapplied_minor: "0",
                status: "unpaid",
                billing_run_id: null,
                created_at: new Date("2026-12-07T00:00:00Z"),
                voided_at: null,
                void_reason: null,
              },
            ],
          };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    } as unknown as Tx;

    const inv = await createOpeningBalanceInvoice(tx, {
      tenantId,
      actorUserId,
      learnerId,
      termId,
      amountMinor: 150_000,
      dueOn: "2026-12-31",
      ip: null,
    });
    expect(inv.id).toBe(invoiceId);
    expect(inv.total_minor).toBe(150_000);
    expect(inv.balance_minor).toBe(150_000);
    expect(queries.some((q) => q.includes("INSERT INTO finance_charges"))).toBe(true);
    expect(queries.some((q) => q.includes("INSERT INTO security_audit_events"))).toBe(true);
  });
});
