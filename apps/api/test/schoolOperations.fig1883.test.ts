import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { canTransitionExeat, wholeShillingArrearsMinor } from "../src/http/routes/schoolOperations.js";

const API_ROOT = resolve(import.meta.dirname, "..");

const NEW_TABLES = [
  "finance_arrears_carry_forwards",
  "learner_exeats",
  "library_books",
  "library_loans",
  "boarding_houses",
  "boarding_allocations",
] as const;

const NEW_EVENTS = [
  "finance.arrears.carried_forward",
  "learner.nemis.updated",
  "learner.exeat.requested",
  "learner.exeat.decided",
  "learner.exeat.status_changed",
  "library.book.created",
  "library.loan.issued",
  "library.loan.returned",
  "boarding.house.created",
  "boarding.allocation.created",
  "boarding.allocation.vacated",
] as const;

const EXPECTED_OPERATION_IDS = [
  "carryForwardArrears",
  "listLearnersNemisExport",
  "updateLearnerNemis",
  "listExeats",
  "createExeat",
  "updateExeatStatus",
  "listLibraryBooks",
  "createLibraryBook",
  "listLibraryLoans",
  "issueLibraryLoan",
  "returnLibraryLoan",
  "listBoardingHouses",
  "createBoardingHouse",
  "listBoardingAllocations",
  "allocateBoardingBed",
  "vacateBoardingAllocation",
] as const;

describe("FIG-1883 pure helpers", () => {
  it("computes whole-shilling carry-forward amounts cleanly", () => {
    expect(wholeShillingArrearsMinor(10_000, 10_000)).toBe(0);
    expect(wholeShillingArrearsMinor(10_000, 12_000)).toBe(0);
    expect(wholeShillingArrearsMinor(10_099, 10_000)).toBe(0);
    expect(wholeShillingArrearsMinor(15_350, 5_000)).toBe(10_300);
    expect(wholeShillingArrearsMinor(200_000_000_000, 0)).toBe(100_000_000_000);
  });

  it("enforces valid exeat workflow transitions", () => {
    expect(canTransitionExeat("requested", "approved")).toBe(true);
    expect(canTransitionExeat("requested", "rejected")).toBe(true);
    expect(canTransitionExeat("requested", "cancelled")).toBe(true);
    expect(canTransitionExeat("requested", "returned")).toBe(false);
    expect(canTransitionExeat("approved", "out")).toBe(true);
    expect(canTransitionExeat("approved", "cancelled")).toBe(true);
    expect(canTransitionExeat("approved", "returned")).toBe(false);
    expect(canTransitionExeat("out", "returned")).toBe(true);
    expect(canTransitionExeat("out", "approved")).toBe(false);
    expect(canTransitionExeat("returned", "out")).toBe(false);
    expect(canTransitionExeat("rejected", "approved")).toBe(false);
    expect(canTransitionExeat("cancelled", "requested")).toBe(false);
  });
});

describe("FIG-1883 migration 173, RLS catalogue, audit fixture & OpenAPI contracts", () => {
  it("defines forced RLS, tenant + owner policies, and narrow grants on every new table in migration 173", () => {
    const sql = readFileSync(resolve(API_ROOT, "migrations/173_school_operations_fig1883.sql"), "utf8");
    expect(sql).toMatch(/Forward-only/i);
    for (const table of NEW_TABLES) {
      expect(sql).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`CREATE POLICY ${table}_tenant ON ${table}`);
      expect(sql).toContain(`CREATE POLICY ${table}_owner ON ${table}`);
      expect(sql).toContain(`REVOKE ALL ON ${table} FROM PUBLIC, figbloom_app, figbloom_worker;`);
      expect(sql).not.toMatch(new RegExp(`GRANT[^;]*\\bUPDATE\\s+ON\\s+${table}\\b`, "i"));
      expect(sql).not.toMatch(new RegExp(`GRANT[^;]*\\bDELETE\\b[^;]*ON\\s+${table}\\b`, "i"));
    }
    const rlsDoc = readFileSync(resolve(API_ROOT, "docs/RLS-CATALOGUE.md"), "utf8");
    for (const table of NEW_TABLES) {
      expect(rlsDoc).toContain(`\`${table}\``);
    }
  });

  it("registers all 11 audit events in audit.ts and schoolAuditClassification.json and throws only AppError", () => {
    const auditSrc = readFileSync(resolve(API_ROOT, "src/modules/audit/audit.ts"), "utf8");
    const fixture = JSON.parse(
      readFileSync(resolve(API_ROOT, "test/fixtures/schoolAuditClassification.json"), "utf8"),
    ) as Record<string, string>;
    for (const ev of NEW_EVENTS) {
      expect(auditSrc).toContain(`"${ev}"`);
      expect(fixture[ev]).toBeDefined();
    }
    const routeSrc = readFileSync(resolve(API_ROOT, "src/http/routes/schoolOperations.ts"), "utf8");
    expect(routeSrc).not.toContain("throw new Error(");
  });

  it("publishes all 16 FIG-1883 operations in openapi.yaml", () => {
    const doc = parse(readFileSync(resolve(API_ROOT, "openapi/openapi.yaml"), "utf8")) as {
      paths?: Record<string, Record<string, { operationId?: string }>>;
    };
    const opIds = new Set<string>();
    for (const pathObj of Object.values(doc.paths ?? {})) {
      for (const op of Object.values(pathObj ?? {})) {
        if (op && typeof op === "object" && op.operationId) opIds.add(op.operationId);
      }
    }
    for (const id of EXPECTED_OPERATION_IDS) {
      expect(opIds.has(id)).toBe(true);
    }
  });
});
