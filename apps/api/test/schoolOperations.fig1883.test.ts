import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { DEFAULT_RETENTION_POLICY, canTransitionExeat, wholeShillingArrearsMinor } from "../src/http/routes/schoolOperations.js";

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
  "school.retention_policy.updated",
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
  "getRetentionPolicy",
  "putRetentionPolicy",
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
  it("provides sensible static defaults for retention policy", () => {
    expect(DEFAULT_RETENTION_POLICY).toEqual({
      audit_retention_days: 2555,
      attendance_retention_days: 2555,
      finance_retention_days: 2555,
      learner_records_retention_days: 3650,
      visitor_log_retention_days: 365,
      auto_archive_enabled: false,
    });
  });
});

describe("FIG-1883 migrations 173 & 174, RLS catalogue, audit fixture & OpenAPI contracts", () => {
  it("defines forced RLS, tenant + owner policies, and narrow grants on every new table in migrations 173 and 174", () => {
    const sql173 = readFileSync(resolve(API_ROOT, "migrations/173_school_operations_fig1883.sql"), "utf8");
    const sql174 = readFileSync(resolve(API_ROOT, "migrations/174_school_retention_policy_fig1883.sql"), "utf8");
    expect(sql173).toMatch(/Forward-only/i);
    expect(sql174).toMatch(/Forward-only/i);
    for (const table of NEW_TABLES) {
      expect(sql173).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql173).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
      expect(sql173).toContain(`CREATE POLICY ${table}_tenant ON ${table}`);
      expect(sql173).toContain(`CREATE POLICY ${table}_owner ON ${table}`);
      expect(sql173).toContain(`REVOKE ALL ON ${table} FROM PUBLIC, figbloom_app, figbloom_worker;`);
      expect(sql173).not.toMatch(new RegExp(`GRANT[^;]*\\bUPDATE\\s+ON\\s+${table}\\b`, "i"));
      expect(sql173).not.toMatch(new RegExp(`GRANT[^;]*\\bDELETE\\b[^;]*ON\\s+${table}\\b`, "i"));
    }
    expect(sql174).toContain("ALTER TABLE school_retention_policies ENABLE ROW LEVEL SECURITY;");
    expect(sql174).toContain("ALTER TABLE school_retention_policies FORCE ROW LEVEL SECURITY;");
    expect(sql174).toContain("CREATE POLICY school_retention_policies_tenant ON school_retention_policies");
    expect(sql174).toContain("CREATE POLICY school_retention_policies_owner ON school_retention_policies");
    expect(sql174).toContain("REVOKE ALL ON school_retention_policies FROM PUBLIC, figbloom_app, figbloom_worker;");
    expect(sql174).not.toMatch(/GRANT[^;]*\bUPDATE\s+ON\s+school_retention_policies\b/i);
    expect(sql174).not.toMatch(/GRANT[^;]*\bDELETE\b[^;]*ON\s+school_retention_policies\b/i);
    const rlsDoc = readFileSync(resolve(API_ROOT, "docs/RLS-CATALOGUE.md"), "utf8");
    for (const table of [...NEW_TABLES, "school_retention_policies"]) {
      expect(rlsDoc).toContain(`\`${table}\``);
    }
  });

  it("registers all 12 audit events in audit.ts and schoolAuditClassification.json and throws only AppError", () => {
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

  it("publishes all 18 FIG-1883 operations in openapi.yaml", () => {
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
